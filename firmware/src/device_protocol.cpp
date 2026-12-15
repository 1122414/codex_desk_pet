#include "device_protocol.hpp"
#include "protocol_crypto.hpp"
#include "loop_health.hpp"
#include "transports/ble_transport.hpp"

#include "codex_core/gcm_chunks.hpp"

#include <esp_heap_caps.h>
#include <esp_system.h>
#include <esp_app_desc.h>
#include <esp_ota_ops.h>
#include <mbedtls/base64.h>
#include <mbedtls/gcm.h>
#include <mbedtls/sha256.h>
#include <tinycrypt/constants.h>
#include <tinycrypt/hmac.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <memory>
#include <string>
#include <utility>

namespace codex::firmware {
namespace {

constexpr std::uint8_t kProtocolVersion = 5;
constexpr std::uint8_t kDeviceInfoVersion = 3;
constexpr std::size_t kAeadKeyBytes = 32;
constexpr std::size_t kAeadNonceBytes = 12;
constexpr std::size_t kAeadTagBytes = 16;
constexpr const char* kAeadAlgorithm = "A256GCM";
constexpr std::size_t kDesktopAuthenticatedHeaderBytes = 28;
constexpr std::size_t kDesktopFrameNonceOffset = 28;
constexpr std::size_t kDesktopFrameTagOffset = 40;
constexpr std::size_t kDesktopFrameHeaderBytes = 56;
constexpr std::size_t kMaximumDesktopJpegBytes = 512U * 1024U;
// Protocol clients are polled serially on the firmware loop. Share one bounded
// internal-RAM workspace between control messages and desktop decryption.
GcmChunkBuffers gcm_chunk_buffers;

class ExternalRamJsonAllocator final : public ArduinoJson::Allocator {
 public:
  void* allocate(const std::size_t size) override {
    return heap_caps_malloc(size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  }

  void deallocate(void* pointer) override {
    heap_caps_free(pointer);
  }

  void* reallocate(void* pointer, const std::size_t size) override {
    return heap_caps_realloc(
        pointer,
        size,
        MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  }
};

ArduinoJson::Allocator* externalRamJsonAllocator() {
  static ExternalRamJsonAllocator allocator;
  return &allocator;
}

struct ExternalRamDeleter {
  void operator()(std::uint8_t* pointer) const {
    heap_caps_free(pointer);
  }
};

using ExternalRamBuffer =
    std::unique_ptr<std::uint8_t, ExternalRamDeleter>;

ExternalRamBuffer allocateExternalRam(const std::size_t size) {
  return ExternalRamBuffer(static_cast<std::uint8_t*>(heap_caps_malloc(
      size,
      MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)));
}

std::uint16_t readBigEndian16(const std::uint8_t* value) {
  return static_cast<std::uint16_t>(
      (static_cast<std::uint16_t>(value[0]) << 8U) | value[1]);
}

std::uint32_t readBigEndian32(const std::uint8_t* value) {
  return
      (static_cast<std::uint32_t>(value[0]) << 24U) |
      (static_cast<std::uint32_t>(value[1]) << 16U) |
      (static_cast<std::uint32_t>(value[2]) << 8U) |
      static_cast<std::uint32_t>(value[3]);
}

std::uint64_t readBigEndian64(const std::uint8_t* value) {
  std::uint64_t result = 0;
  for (std::size_t index = 0; index < 8; ++index) {
    result = (result << 8U) | value[index];
  }
  return result;
}

std::string boundedString(const char* value, const std::size_t maximum) {
  if (value == nullptr) {
    return {};
  }
  std::string result(value);
  if (result.size() > maximum) {
    result.resize(maximum);
  }
  return result;
}

bool decodeHexSecret(
    const String& secret,
    std::array<std::uint8_t, 32>& result) {
  if (secret.length() != result.size() * 2U) {
    return false;
  }
  for (std::size_t index = 0; index < result.size(); ++index) {
    const auto high = secret[index * 2];
    const auto low = secret[index * 2 + 1];
    const auto decode = [](const char value) -> int {
      if (value >= '0' && value <= '9') {
        return value - '0';
      }
      if (value >= 'a' && value <= 'f') {
        return value - 'a' + 10;
      }
      return -1;
    };
    const auto high_value = decode(high);
    const auto low_value = decode(low);
    if (high_value < 0 || low_value < 0) {
      return false;
    }
    result[index] = static_cast<std::uint8_t>(
        (high_value << 4) | low_value);
  }
  return true;
}

bool hmacSha256Raw(
    const std::uint8_t* key,
    const std::size_t key_length,
    const std::uint8_t* material,
    const std::size_t material_length,
    std::uint8_t* digest) {
  if (key == nullptr || material == nullptr || digest == nullptr) {
    return false;
  }
  tc_hmac_state_struct context{};
  return
      tc_hmac_set_key(
          &context,
          key,
          static_cast<unsigned int>(key_length)) == TC_CRYPTO_SUCCESS &&
      tc_hmac_init(&context) == TC_CRYPTO_SUCCESS &&
      tc_hmac_update(
          &context,
          material,
          static_cast<unsigned int>(material_length)) == TC_CRYPTO_SUCCESS &&
      tc_hmac_final(
          digest,
          TC_SHA256_DIGEST_SIZE,
          &context) == TC_CRYPTO_SUCCESS;
}

bool hmacSha256Bytes(
    const String& secret,
    const String& material,
    std::array<std::uint8_t, kAeadKeyBytes>& digest) {
  std::array<std::uint8_t, 32> key{};
  if (!decodeHexSecret(secret, key)) {
    return false;
  }
  return hmacSha256Raw(
          key.data(),
          key.size(),
          reinterpret_cast<const std::uint8_t*>(material.c_str()),
          material.length(),
          digest.data());
}

String hmacSha256(const String& secret, const String& material) {
  std::array<std::uint8_t, kAeadKeyBytes> digest{};
  if (!hmacSha256Bytes(secret, material, digest)) {
    return {};
  }
  static constexpr char kHex[] = "0123456789abcdef";
  String result;
  if (!result.reserve(digest.size() * 2U)) {
    return {};
  }
  for (const auto value : digest) {
    result += kHex[value >> 4U];
    result += kHex[value & 0x0fU];
  }
  return result;
}

String sha256Hex(const String& material) {
  std::array<std::uint8_t, 32> digest{};
  if (mbedtls_sha256(
          reinterpret_cast<const std::uint8_t*>(material.c_str()),
          material.length(),
          digest.data(),
          0) != 0) {
    return {};
  }
  static constexpr char kHex[] = "0123456789abcdef";
  String result;
  if (!result.reserve(digest.size() * 2U)) return {};
  for (const auto value : digest) {
    result += kHex[value >> 4U];
    result += kHex[value & 0x0fU];
  }
  return result;
}

String sha256Prefix(
    const std::uint8_t* data,
    const std::size_t length) {
  if (data == nullptr || length == 0) return {};
  std::array<std::uint8_t, 32> digest{};
  if (mbedtls_sha256(data, length, digest.data(), 0) != 0) return {};
  static constexpr char kHex[] = "0123456789abcdef";
  String result;
  if (!result.reserve(16)) return {};
  for (std::size_t index = 0; index < 8; ++index) {
    result += kHex[digest[index] >> 4U];
    result += kHex[digest[index] & 0x0fU];
  }
  return result;
}

String encodeBase64(
    const std::uint8_t* data,
    const std::size_t length,
    const bool url_safe) {
  if (data == nullptr || length == 0) return {};
  const auto capacity = 4U * ((length + 2U) / 3U) + 1U;
  std::vector<std::uint8_t> encoded(capacity);
  std::size_t output_length = 0;
  if (mbedtls_base64_encode(
          encoded.data(),
          encoded.size(),
          &output_length,
          data,
          length) != 0) {
    return {};
  }
  String result;
  if (!result.reserve(output_length)) return {};
  for (std::size_t index = 0; index < output_length; ++index) {
    auto value = static_cast<char>(encoded[index]);
    if (url_safe && value == '=') break;
    if (url_safe && value == '+') value = '-';
    if (url_safe && value == '/') value = '_';
    result += value;
  }
  return result;
}

bool decodeBase64(
    const String& encoded,
    const bool url_safe,
    std::vector<std::uint8_t>& decoded) {
  if (encoded.isEmpty()) return false;
  String normalized = encoded;
  if (url_safe) {
    normalized.replace("-", "+");
    normalized.replace("_", "/");
    while (normalized.length() % 4U != 0) normalized += '=';
  }
  decoded.assign((normalized.length() * 3U) / 4U + 3U, 0);
  std::size_t output_length = 0;
  if (mbedtls_base64_decode(
          decoded.data(),
          decoded.size(),
          &output_length,
          reinterpret_cast<const std::uint8_t*>(normalized.c_str()),
          normalized.length()) != 0 ||
      output_length == 0) {
    decoded.clear();
    return false;
  }
  decoded.resize(output_length);
  return true;
}

bool decodeBase64ToExternalRam(
    const char* encoded,
    const std::size_t encoded_length,
    ExternalRamBuffer& decoded,
    std::size_t& decoded_length) {
  decoded.reset();
  decoded_length = 0;
  if (encoded == nullptr || encoded_length == 0) return false;
  const auto capacity = (encoded_length * 3U) / 4U + 3U;
  decoded = allocateExternalRam(capacity);
  if (!decoded) return false;
  if (mbedtls_base64_decode(
          decoded.get(),
          capacity,
          &decoded_length,
          reinterpret_cast<const std::uint8_t*>(encoded),
          encoded_length) != 0 ||
      decoded_length == 0) {
    decoded.reset();
    decoded_length = 0;
    return false;
  }
  return true;
}

bool constantTimeEquals(
    const std::uint8_t* left,
    const std::uint8_t* right,
    const std::size_t length) {
  if (left == nullptr || right == nullptr) return false;
  std::uint8_t difference = 0;
  for (std::size_t index = 0; index < length; ++index) {
    difference |= left[index] ^ right[index];
  }
  return difference == 0;
}

bool decryptDesktopCiphertext(
    const std::array<std::uint8_t, kAeadKeyBytes>& key,
    const std::uint8_t* nonce,
    const std::uint8_t* aad,
    const std::size_t aad_bytes,
    const std::uint8_t* expected_tag,
    const std::uint8_t* ciphertext,
    const std::size_t ciphertext_bytes,
    std::uint8_t* plaintext,
    int& result) {
  if (
      nonce == nullptr || aad == nullptr || expected_tag == nullptr ||
      ciphertext == nullptr || plaintext == nullptr || ciphertext_bytes == 0) {
    result = MBEDTLS_ERR_GCM_BAD_INPUT;
    return false;
  }
  std::array<std::uint8_t, kAeadTagBytes> calculated_tag{};
  mbedtls_gcm_context context;
  mbedtls_gcm_init(&context);
  result = mbedtls_gcm_setkey(
      &context, MBEDTLS_CIPHER_ID_AES, key.data(), key.size() * 8U);
  if (result == 0) {
    result = mbedtls_gcm_starts(
        &context, MBEDTLS_GCM_DECRYPT, nonce, kAeadNonceBytes);
  }
  if (result == 0) {
    result = mbedtls_gcm_update_ad(&context, aad, aad_bytes);
  }
  bool transformed = false;
  if (result == 0) {
    transformed = transformGcmChunks(
        ciphertext, ciphertext_bytes, plaintext, gcm_chunk_buffers,
        [&context](const std::uint8_t* input, std::size_t size,
            std::uint8_t* output, std::size_t capacity, std::size_t& written) {
          return mbedtls_gcm_update(&context, input, size, output, capacity, &written);
        },
        [&context, &calculated_tag](std::uint8_t* output,
            std::size_t capacity, std::size_t& written) {
          return mbedtls_gcm_finish(&context, output, capacity, &written,
              calculated_tag.data(), calculated_tag.size());
        }, result);
  }
  mbedtls_gcm_free(&context);
  if (!transformed) {
    if (result == 0) result = MBEDTLS_ERR_GCM_BAD_INPUT;
    return false;
  }
  if (!constantTimeEquals(
          calculated_tag.data(), expected_tag, calculated_tag.size())) {
    result = MBEDTLS_ERR_GCM_AUTH_FAILED;
    return false;
  }
  return true;
}

bool deriveNonce(
    const std::array<std::uint8_t, kAeadKeyBytes>& key,
    const String& id,
    const std::uint64_t sequence,
    std::array<std::uint8_t, kAeadNonceBytes>& nonce) {
  String material = "codex-desk-envelope-nonce-v2\n";
  material += id;
  material += '\n';
  material += String(static_cast<unsigned long long>(sequence));
  std::array<std::uint8_t, kAeadKeyBytes> digest{};
  if (!hmacSha256Raw(
          key.data(),
          key.size(),
          reinterpret_cast<const std::uint8_t*>(material.c_str()),
          material.length(),
          digest.data())) {
    return false;
  }
  std::copy_n(digest.begin(), nonce.size(), nonce.begin());
  return true;
}

TransportKind parseTransport(const char* value) {
  if (value != nullptr && strcmp(value, "usb") == 0) {
    return TransportKind::Usb;
  }
  if (value != nullptr && strcmp(value, "wifi") == 0) {
    return TransportKind::Wifi;
  }
  if (value != nullptr && strcmp(value, "ble") == 0) {
    return TransportKind::Ble;
  }
  return TransportKind::Offline;
}

}  // namespace

void DeviceProtocolClient::begin(
    TextTransport& transport,
    const String& device_id,
    const String& pairing_secret) {
  transport_ = &transport;
  device_id_ = device_id;
  secret_ = pairing_secret;
  clearSession(true);
}

void DeviceProtocolClient::poll(const std::uint64_t now_ms) {
  if (transport_ == nullptr) {
    return;
  }
  transport_->poll(
      [this](const String& message) { onTransportMessage(message); });
  const auto wake_requested = transport_->consumeWakeRequest();
  const auto connected = transport_->connected();
  if (
      wake_requested &&
      connected &&
      strcmp(transport_->kind(), "usb") == 0) {
    startHandshake(now_ms, true);
  } else if (connected && !transport_was_connected_) {
    startHandshake(now_ms, true);
  } else if (!connected && transport_was_connected_) {
    clearSession(true);
    notifyState(false, String(transport_->kind()) + " disconnected");
  }
  transport_was_connected_ = connected;
  if (!connected) {
    return;
  }

  retryPending(now_ms);
  if (
      state_ == State::Handshaking &&
      now_ms >= connected_at_ &&
      now_ms - connected_at_ >= kHandshakeTimeoutMs) {
    notifyState(false, "handshake timeout");
    startHandshake(now_ms, false);
    return;
  }
  if (
      state_ == State::Ready &&
      now_ms >= last_received_at_ &&
      now_ms - last_received_at_ >= kConnectionTimeoutMs) {
    notifyState(false, "connection timeout");
    startHandshake(now_ms, false);
    return;
  }
  if (
      state_ == State::Ready &&
      heartbeat_attempts_.due(now_ms, last_sent_at_, kHeartbeatIntervalMs)) {
    sendEnvelope(
        "heartbeat",
        [this](JsonObject payload) {
          payload["lastReceivedSequence"] = receive_window_.lastAccepted();
          writeDiagnostics(payload["diagnostics"].to<JsonObject>());
          if (last_desktop_frame_id_ != 0) {
            payload["desktopFrameId"] = last_desktop_frame_id_;
          }
        },
        false);
  }
}

void DeviceProtocolClient::setPairingCode(const String& pairing_code) {
  if (pairing_code.length() != 6) {
    return;
  }
  for (std::size_t index = 0; index < pairing_code.length(); ++index) {
    if (!isDigit(pairing_code[index])) {
      return;
    }
  }
  pairing_code_ = pairing_code;
  if (transport_ != nullptr && transport_->connected() && secret_.isEmpty()) {
    startHandshake(millis(), false);
  }
}

void DeviceProtocolClient::setPairingSecret(const String& pairing_secret) {
  if (pairing_secret.length() != 64) return;
  secret_ = pairing_secret;
  pairing_code_ = "";
  if (transport_ != nullptr && transport_->connected()) {
    startHandshake(millis(), false);
  }
}

void DeviceProtocolClient::setDeviceInfo(
    const String& firmware_version,
    const String& board_id,
    const DeviceCapabilities& capabilities,
    const bool voice_data_ready,
    const bool storage_ready) {
  firmware_version_ = firmware_version;
  board_id_ = board_id;
  capabilities_ = capabilities;
  voice_data_ready_ = voice_data_ready;
  storage_ready_ = storage_ready;
  device_info_hash_ = deviceInfoHash();
}

void DeviceProtocolClient::setSnapshotHandler(SnapshotHandler handler) {
  snapshot_handler_ = std::move(handler);
}

void DeviceProtocolClient::setSecretHandler(SecretHandler handler) {
  secret_handler_ = std::move(handler);
}

void DeviceProtocolClient::setEventHandler(EventHandler handler) {
  event_handler_ = std::move(handler);
}

void DeviceProtocolClient::setStateHandler(StateHandler handler) {
  state_handler_ = std::move(handler);
}

void DeviceProtocolClient::setCommandHandler(CommandHandler handler) {
  command_handler_ = std::move(handler);
}

bool DeviceProtocolClient::ready() const {
  return state_ == State::Ready;
}

const char* DeviceProtocolClient::transportKind() const {
  return transport_ == nullptr ? "offline" : transport_->kind();
}

const String& DeviceProtocolClient::sessionId() const {
  return session_id_;
}

const String& DeviceProtocolClient::lastSendError() const {
  return last_send_error_;
}

bool DeviceProtocolClient::sendPetSelection(const String& pet_id) {
  if (pet_id.isEmpty() || pet_id.length() > 64) {
    return false;
  }
  return sendCommand(
      "pet.select",
      [&pet_id](JsonObject payload) { payload["petId"] = pet_id; });
}

bool DeviceProtocolClient::sendApprovalDecision(
    const String& request_id,
    const bool accept) {
  if (request_id.isEmpty() || request_id.length() > 128) {
    return false;
  }
  return sendCommand(
      "approval.decide",
      [&request_id, accept](JsonObject payload) {
        payload["requestId"] = request_id;
        payload["decision"] = accept ? "accept" : "decline";
      });
}

bool DeviceProtocolClient::sendCompanionDecision(
    const String& request_id,
    const bool accept) {
  if (request_id.isEmpty() || request_id.length() > 128) return false;
  return sendCommand(
      "companion.command.decide",
      [&request_id, accept](JsonObject payload) {
        payload["requestId"] = request_id;
        payload["decision"] = accept ? "accept" : "decline";
      });
}

void writeLifeContext(JsonObject home, const life::World& resident) {
  const auto& mem = resident.memory();
  home["activity"] = life::activityName(resident.action());
  home["paintings"] = mem.completed;
  if (const auto* art = mem.latest()) home["latest"] = life::title(*art);
  if (mem.journal.selections) {
    home["project"] = "三天的海";
    home["selections"] = mem.journal.selections;
    home["panels"] = mem.journal.panels();
    const auto color = mem.journal.favoritePalette();
    constexpr const char* palettes[] = {"晴蓝", "晚霞", "星夜", "青绿"};
    if (color >= 0) home["palette"] = palettes[color];
  }
  if (resident.action() == life::Activity::Read) home["verse"] = life::pageText(mem.page);
  if (const auto* boat = mem.past.boat()) {
    home["boats"] = mem.past.boats;
    home["boatArt"] = life::title(boat->source);
    home["boatStar"] = boat->signed_star != 0;
    home["boatVerse"] = life::pageText(boat->verse);
  }
  if (const auto* day = mem.notes(); day && day->games) {
    home["games"] = day->games;
    home["together"] = day->together;
  }
  auto recent = home["recent"].to<JsonArray>();
  for (unsigned i = 0; i < 4; ++i)
    if (const auto* e = mem.recent(i)) recent.add(life::eventName(*e));
}

bool DeviceProtocolClient::sendVoiceStart(const String& mode, const life::World* resident) {
  if (
      mode != "chat" && mode != "command" && mode != "care" &&
      mode != "phone") return false;
  return sendCommand(
      "voice.start",
      [&mode, resident](JsonObject payload) {
        payload["mode"] = mode;
        if (mode != "phone" || !resident) return;
        writeLifeContext(payload["home"].to<JsonObject>(), *resident);
      });
}

bool DeviceProtocolClient::sendAssistantVoiceStart() {
  return sendCommand("assistant.voice.start", [](JsonObject) {});
}

bool DeviceProtocolClient::sendVoiceAudio(
    const std::uint8_t* pcm,
    const std::size_t byte_count,
    const std::uint16_t samples_per_channel) {
  if (
      state_ != State::Ready || pcm == nullptr || byte_count == 0 ||
      byte_count > 2'048 || samples_per_channel == 0 ||
      samples_per_channel > 1'024) {
    return false;
  }
  const auto encoded_capacity = 4U * ((byte_count + 2U) / 3U) + 1U;
  std::vector<std::uint8_t> encoded(encoded_capacity);
  std::size_t encoded_length = 0;
  if (mbedtls_base64_encode(
          encoded.data(),
          encoded.size(),
          &encoded_length,
          pcm,
          byte_count) != 0) {
    return false;
  }
  String data;
  if (!data.reserve(encoded_length)) return false;
  for (std::size_t index = 0; index < encoded_length; ++index) {
    data += static_cast<char>(encoded[index]);
  }
  return sendEnvelope(
      "event",
      [&data, samples_per_channel](JsonObject payload) {
        payload["event"] = "voice.audio";
        payload["data"] = data;
        payload["sampleRate"] = 16'000;
        payload["numChannels"] = 1;
        payload["samplesPerChannel"] = samples_per_channel;
      });
}

bool DeviceProtocolClient::sendVoiceStop(
    const bool cancel,
    const bool assistant) {
  return sendCommand(
      assistant ? "assistant.voice.stop" : "voice.stop",
      [cancel](JsonObject payload) {
        if (cancel) payload["cancel"] = true;
      });
}

bool DeviceProtocolClient::sendFocusAction(
    const String& action,
    const String& preset_id) {
  if (
      action != "start" && action != "pause" && action != "resume" &&
      action != "stop" && action != "skip") return false;
  if (action == "start" && (preset_id.isEmpty() || preset_id.length() > 64)) {
    return false;
  }
  return sendCommand(
      "focus." + action,
      [&action, &preset_id](JsonObject payload) {
        if (action == "start") payload["presetId"] = preset_id;
      });
}

bool DeviceProtocolClient::sendReminderAction(
    const String& action,
    const String& reminder_id,
    const String& option) {
  if (
      (action != "complete" && action != "snooze" && action != "dismiss") ||
      reminder_id.isEmpty() || reminder_id.length() > 128) {
    return false;
  }
  if (
      action == "snooze" && option != "10m" && option != "1h" &&
      option != "tomorrow") return false;
  return sendCommand(
      "reminder." + action,
      [&action, &reminder_id, &option](JsonObject payload) {
        payload["reminderId"] = reminder_id;
        if (action == "snooze") payload["option"] = option;
      });
}

bool DeviceProtocolClient::sendSceneRun(const String& scene_id) {
  if (scene_id.isEmpty() || scene_id.length() > 64) return false;
  return sendCommand(
      "scene.run",
      [&scene_id](JsonObject payload) { payload["sceneId"] = scene_id; });
}

bool DeviceProtocolClient::sendMediaControl(const String& action) {
  if (
      action != "play" && action != "pause" && action != "play-pause" &&
      action != "next" && action != "previous") {
    return false;
  }
  return sendCommand(
      "media.control",
      [&action](JsonObject payload) { payload["action"] = action; });
}

bool DeviceProtocolClient::sendClipboardCopy(const String& clipboard_id) {
  if (clipboard_id.length() != 16) return false;
  for (std::size_t index = 0; index < clipboard_id.length(); ++index) {
    const auto value = clipboard_id[index];
    if (!isDigit(value) && (value < 'a' || value > 'f')) return false;
  }
  return sendCommand(
      "clipboard.copy",
      [&clipboard_id](JsonObject payload) {
        payload["clipboardId"] = clipboard_id;
      });
}

bool DeviceProtocolClient::sendEventDismiss(const String& event_id) {
  if (event_id.isEmpty() || event_id.length() > 128) return false;
  return sendCommand(
      "event.dismiss",
      [&event_id](JsonObject payload) { payload["eventId"] = event_id; });
}

bool DeviceProtocolClient::sendVisionBegin(
    const String& capture_id,
    const std::size_t total_bytes,
    const std::uint16_t width,
    const std::uint16_t height,
    const String& sha256) {
  if (
      state_ != State::Ready || capture_id.length() != 16 ||
      total_bytes == 0 || total_bytes > 512U * 1'024U ||
      width < 160 || height < 90 || sha256.length() != 64) {
    last_send_error_ = state_ != State::Ready
        ? "协议会话未就绪"
        : "照片元数据无效";
    return false;
  }
  return sendEnvelope(
      "event",
      [&capture_id, total_bytes, width, height, &sha256](JsonObject payload) {
        payload["event"] = "vision.capture.begin";
        payload["captureId"] = capture_id;
        payload["mimeType"] = "image/jpeg";
        payload["totalBytes"] = total_bytes;
        payload["width"] = width;
        payload["height"] = height;
        payload["sha256"] = sha256;
      });
}

bool DeviceProtocolClient::sendVisionChunk(
    const String& capture_id,
    const std::size_t offset,
    const std::uint8_t* data,
    const std::size_t byte_count) {
  if (
      state_ != State::Ready || capture_id.length() != 16 ||
      data == nullptr || byte_count == 0 || byte_count > 2'048) {
    return false;
  }
  const auto encoded_capacity = 4U * ((byte_count + 2U) / 3U) + 1U;
  std::vector<std::uint8_t> encoded(encoded_capacity);
  std::size_t encoded_length = 0;
  if (mbedtls_base64_encode(
          encoded.data(),
          encoded.size(),
          &encoded_length,
          data,
          byte_count) != 0) {
    return false;
  }
  String payload_data;
  if (!payload_data.reserve(encoded_length)) return false;
  for (std::size_t index = 0; index < encoded_length; ++index) {
    payload_data += static_cast<char>(encoded[index]);
  }
  return sendEnvelope(
      "event",
      [&capture_id, offset, &payload_data](JsonObject payload) {
        payload["event"] = "vision.capture.chunk";
        payload["captureId"] = capture_id;
        payload["offset"] = offset;
        payload["data"] = payload_data;
      });
}

bool DeviceProtocolClient::sendVisionEnd(const String& capture_id) {
  if (state_ != State::Ready || capture_id.length() != 16) return false;
  return sendEnvelope(
      "event",
      [&capture_id](JsonObject payload) {
        payload["event"] = "vision.capture.end";
        payload["captureId"] = capture_id;
      });
}

bool DeviceProtocolClient::sendTelemetry(
    const std::uint8_t battery_percent,
    const bool charging,
    const std::int16_t wifi_rssi,
    const float temperature_c) {
  return sendCommand(
      "telemetry.update",
      [battery_percent, charging, wifi_rssi, temperature_c](JsonObject payload) {
        payload["batteryPercent"] = std::min<std::uint8_t>(battery_percent, 100);
        payload["charging"] = charging;
        if (wifi_rssi < 0 && wifi_rssi >= -127) {
          payload["wifiRssi"] = wifi_rssi;
        } else {
          payload["wifiRssi"] = nullptr;
        }
        if (std::isfinite(temperature_c) &&
            temperature_c >= -40.0F &&
            temperature_c <= 125.0F) {
          payload["temperatureC"] = temperature_c;
        } else {
          payload["temperatureC"] = nullptr;
        }
      });
}

bool DeviceProtocolClient::requestResource(
    const String& pet_id,
    const String& installed_sha256,
    const String& resume_sha256,
    const std::vector<ByteRange>& missing_ranges) {
  if (state_ != State::Ready || pet_id.isEmpty() || pet_id.length() > 64) {
    return false;
  }
  return sendEnvelope(
      "resource.request",
      [&pet_id, &installed_sha256, &resume_sha256, &missing_ranges](JsonObject payload) {
        payload["petId"] = pet_id;
        if (installed_sha256.length() == 64) {
          payload["sha256"] = installed_sha256;
        } else {
          payload["sha256"] = nullptr;
        }
        if (resume_sha256.length() == 64 && !missing_ranges.empty()) {
          payload["resumeSha256"] = resume_sha256;
          auto ranges = payload["missingRanges"].to<JsonArray>();
          const auto count = std::min<std::size_t>(missing_ranges.size(), 1'024);
          for (std::size_t index = 0; index < count; ++index) {
            auto range = ranges.add<JsonObject>();
            range["offset"] = missing_ranges[index].offset;
            range["length"] = missing_ranges[index].length;
          }
        }
      });
}

void DeviceProtocolClient::onTransportMessage(const String& message) {
  // A valid USB snapshot can approach 12 KiB once TieZ contains ten entries.
  // Keep the encrypted envelope and decrypted payload documents in PSRAM so
  // they do not compete with the display stack for scarce internal RAM.
  JsonDocument document(externalRamJsonAllocator());
  const auto error = deserializeJson(document, message);
  if (error || !document.is<JsonObject>()) {
    return;
  }
  const auto root = document.as<JsonObjectConst>();
  if (
      (root["version"] | 0) != kProtocolVersion ||
      !root["id"].is<const char*>() ||
      !root["sequence"].is<std::uint64_t>() ||
      !root["type"].is<const char*>() ||
      !root["sentAt"].is<std::uint64_t>() ||
      !root["payload"].is<JsonObjectConst>()) {
    return;
  }
  const String id = root["id"].as<const char*>();
  const auto sequence = root["sequence"].as<std::uint64_t>();
  const String type = root["type"].as<const char*>();
  const auto sent_at = root["sentAt"].as<std::uint64_t>();
  const String message_session =
      root["sessionId"].is<const char*>()
          ? String(root["sessionId"].as<const char*>())
          : String();
  auto payload = root["payload"].as<JsonObjectConst>();
  const auto encrypted = payload["encrypted"] | false;
  const auto handshake = isHandshakeType(type);
  last_received_at_ = millis();

  if (state_ == State::Ready && !handshake && message_session != session_id_) {
    sendError("INVALID_SESSION");
    return;
  }
  JsonDocument plaintext_document(externalRamJsonAllocator());
  if (state_ == State::Ready && !handshake) {
    if (!encrypted) {
      sendError("ENCRYPTION_REQUIRED");
      notifyState(false, "plaintext message rejected");
      startHandshake(millis(), true);
      return;
    }
    String decryption_error;
    if (!decryptPayload(
            payload,
            id,
            sequence,
            type,
            sent_at,
            message_session,
            plaintext_document,
            decryption_error)) {
      sendError("DECRYPTION_FAILED", decryption_error);
      notifyState(false, "encrypted message rejected");
      startHandshake(millis(), true);
      return;
    }
    payload = plaintext_document.as<JsonObjectConst>();
  } else if (encrypted) {
    return;
  } else if (
      state_ != State::Ready &&
      !handshake &&
      type != "ack" &&
      type != "error") {
    sendError("AUTHENTICATION_REQUIRED");
    return;
  }
  if (type == "ack") {
    if (
        payload["acknowledgedId"].is<const char*>() &&
        payload["acknowledgedSequence"].is<std::uint64_t>()) {
      acknowledge(
          payload["acknowledgedId"].as<const char*>(),
          payload["acknowledgedSequence"].as<std::uint64_t>());
    }
    return;
  }
  const auto reliable = isReliableType(type);
  if (reliable) {
    const auto observation =
        receive_window_.observe(sequence, type == "snapshot");
    if (observation.status == SequenceStatus::Duplicate) {
      sendAck(id, sequence);
      return;
    }
    if (observation.status == SequenceStatus::Gap) {
      sendError("RESYNC_REQUIRED");
      return;
    }
  }
  if (handshake) {
    if (type != "ready" && reliable) {
      sendAck(id, sequence);
    }
    handleHandshake(type, payload);
    if (type == "ready" && reliable) {
      sendAck(id, sequence);
    }
    return;
  }
  if (reliable) {
    sendAck(id, sequence);
  }
  handleReadyMessage(type, payload);
}

void DeviceProtocolClient::startHandshake(
    const std::uint64_t now_ms,
    const bool reset_sequences) {
  clearSession(reset_sequences);
  connected_at_ = now_ms;
  last_received_at_ = now_ms;
  last_sent_at_ = now_ms;
  device_nonce_ = randomNonce();
  if (secret_.length() == 64) {
    if (device_info_hash_.length() != 64) {
      state_ = State::Rejected;
      notifyState(false, "device info unavailable");
      return;
    }
    state_ = State::Handshaking;
    sendEnvelope(
        "hello",
        [this](JsonObject payload) {
          payload["deviceId"] = device_id_;
          payload["deviceNonce"] = device_nonce_;
          payload["transport"] = transport_->kind();
          writeDeviceInfo(payload["deviceInfo"].to<JsonObject>());
          payload["deviceInfoHash"] = device_info_hash_;
          writeDiagnostics(payload["diagnostics"].to<JsonObject>());
        });
    notifyState(false, "authenticating");
    return;
  }
  if (
      pairing_code_.length() == 6 &&
      strcmp(transport_->kind(), "usb") == 0) {
    state_ = State::Handshaking;
    sendEnvelope(
        "pair.request",
        [this](JsonObject payload) {
          payload["deviceId"] = device_id_;
          payload["deviceNonce"] = device_nonce_;
          payload["pairingCode"] = pairing_code_;
        });
    notifyState(false, "pairing");
    return;
  }
  state_ = State::WaitingForPairingCode;
  notifyState(false, "pairing code required");
}

void DeviceProtocolClient::handleHandshake(
    const String& type,
    const JsonObjectConst payload) {
  if (type == "pair.accepted" && secret_.isEmpty()) {
    const auto paired_device = payload["deviceId"] | "";
    const auto secret = payload["secret"] | "";
    if (device_id_ != paired_device || strlen(secret) != 64) {
      state_ = State::Rejected;
      notifyState(false, "pairing response rejected");
      return;
    }
    secret_ = secret;
    pairing_code_ = "";
    if (secret_handler_) {
      secret_handler_(secret_);
    }
    startHandshake(millis(), false);
    return;
  }
  if (type == "pair.rejected") {
    state_ = State::Rejected;
    notifyState(false, payload["reason"] | "pairing rejected");
    return;
  }
  if (type == "challenge" && state_ == State::Handshaking) {
    const String challenge_device = payload["deviceId"] | "";
    const String challenge_nonce = payload["deviceNonce"] | "";
    bridge_nonce_ = payload["bridgeNonce"] | "";
    const String challenge_device_info = payload["deviceInfoHash"] | "";
    const String proof = payload["proof"] | "";
    if (
        challenge_device != device_id_ ||
        challenge_nonce != device_nonce_ ||
        challenge_device_info != device_info_hash_ ||
        bridge_nonce_.length() < 16 ||
        !verifyProof(proof, "bridge")) {
      state_ = State::Rejected;
      notifyState(false, "bridge authentication failed");
      return;
    }
    sendEnvelope(
        "authenticate",
        [this](JsonObject response) {
          response["deviceId"] = device_id_;
          response["deviceNonce"] = device_nonce_;
          response["bridgeNonce"] = bridge_nonce_;
          response["deviceInfoHash"] = device_info_hash_;
          response["proof"] = handshakeProof("device");
        });
    return;
  }
  if (type == "ready" && state_ == State::Handshaking) {
    const String expected = derivedSessionId();
    const String ready_session = payload["sessionId"] | "";
    if (expected.isEmpty() || ready_session != expected) {
      state_ = State::Rejected;
      notifyState(false, "session authentication failed");
      return;
    }
    session_id_ = expected;
    state_ = State::Ready;
    notifyState(true, String(transport_->kind()) + " ready");
  }
}

void DeviceProtocolClient::handleReadyMessage(
    const String& type,
    const JsonObjectConst payload) {
  if (type == "heartbeat") {
    if (payload["pointer"].is<JsonObjectConst>() && event_handler_) {
      event_handler_("pointer.input", payload["pointer"].as<JsonObjectConst>());
    }
    return;
  }
  if (type == "snapshot") {
    handleSnapshot(payload);
    return;
  }
  if (type == "event" && event_handler_) {
    event_handler_(payload["event"] | "", payload);
    return;
  }
  if (type == "command") {
    const String command = payload["command"] | "";
    const String command_id = payload["commandId"] | "";
    if (
        command.isEmpty() || command.length() > 64 ||
        command_id.length() < 8 || command_id.length() > 128) {
      sendError("INVALID_COMMAND");
      return;
    }
    String error;
    JsonDocument result_document;
    auto result = result_document.to<JsonObject>();
    const bool accepted =
        command_handler_ &&
        command_handler_(command, payload, result, error);
    sendEnvelope(
        "event",
        [&command_id, accepted, &error, &result_document](JsonObject response) {
          response["event"] = "command.result";
          response["commandId"] = command_id;
          response["ok"] = accepted;
          if (accepted && result_document.size() > 0) {
            response["result"].set(result_document.as<JsonObjectConst>());
          } else {
            response["result"] = nullptr;
          }
          if (!accepted) {
            response["error"] = error.isEmpty() ? "COMMAND_REJECTED" : error;
          }
        });
    return;
  }
  if (type.startsWith("resource.") && event_handler_) {
    event_handler_(type, payload);
    return;
  }
  if (type == "error") {
    const String code = payload["code"] | "";
    if (code == "RESYNC_REQUIRED" || code == "INVALID_SESSION") {
      startHandshake(millis(), true);
    }
  }
}

void DeviceProtocolClient::handleSnapshot(const JsonObjectConst payload) {
  Snapshot snapshot;
  snapshot.revision = payload["revision"] | 0;
  const char* connection_status = payload["connection"]["status"] | "";
  snapshot.bridge_connected = strcmp(connection_status, "connected") == 0;
  parsePresentationState(
      boundedString(payload["presentation"]["state"] | "ready", 32),
      snapshot.state);
  parseAnimation(
      boundedString(payload["presentation"]["animation"] | "idle", 32),
      snapshot.animation);
  if (payload["task"].is<JsonObjectConst>()) {
    snapshot.task_id =
        boundedString(payload["task"]["id"] | "", 128);
    snapshot.task_title =
        boundedString(payload["task"]["title"] | "", 120);
  }
  if (payload["tasks"].is<JsonArrayConst>()) {
    const auto tasks = payload["tasks"].as<JsonArrayConst>();
    const auto count = std::min<std::size_t>(tasks.size(), 12);
    snapshot.tasks.reserve(count);
    for (std::size_t index = 0; index < count; ++index) {
      const auto value = tasks[index].as<JsonObjectConst>();
      TaskSummary task;
      task.id = boundedString(value["id"] | "", 128);
      task.title = boundedString(value["title"] | "", 72);
      parsePresentationState(
          boundedString(value["state"] | "ready", 32),
          task.state);
      task.updated_at = value["updatedAt"].as<std::uint64_t>();
      task.tokens = value["tokens"].as<std::uint64_t>();
      if (value["progress"].is<JsonObjectConst>()) {
        const auto progress = value["progress"].as<JsonObjectConst>();
        task.progress.known = progress["known"] | false;
        task.progress.completed = progress["completed"] | 0;
        task.progress.total = progress["total"] | 0;
        task.progress.percent = std::min<int>(progress["percent"] | 0, 100);
      }
      if (!task.id.empty()) snapshot.tasks.push_back(std::move(task));
    }
  }
  snapshot.task_counts.total = payload["taskCounts"]["total"] | 0;
  snapshot.task_counts.active = payload["taskCounts"]["active"] | 0;
  snapshot.task_counts.visible = payload["taskCounts"]["visible"] | 0;
  snapshot.selected_pet_id =
      boundedString(payload["pet"]["selectedId"] | "codex-core", 64);
  snapshot.pets.clear();
  if (payload["pet"]["available"].is<JsonArrayConst>()) {
    const auto available = payload["pet"]["available"].as<JsonArrayConst>();
    const auto count = std::min<std::size_t>(available.size(), 64);
    for (std::size_t index = 0; index < count; ++index) {
      const auto value = available[index].as<JsonObjectConst>();
      PetSummary pet;
      pet.id = boundedString(value["id"] | "", 64);
      pet.display_name = boundedString(value["displayName"] | "", 80);
      pet.sprite_version = value["spriteVersionNumber"] | 1;
      pet.builtin = strcmp(value["kind"] | "", "builtin") == 0;
      if (!pet.id.empty() && (pet.sprite_version == 1 || pet.sprite_version == 2)) {
        snapshot.pets.push_back(std::move(pet));
      }
    }
  }
  if (snapshot.pets.empty()) {
    snapshot.pets.push_back({"codex-core", "Codex Core", 2, true});
  }
  snapshot.tokens.total = payload["tokens"]["total"] | 0;
  snapshot.tokens.level = payload["tokens"]["level"]["level"] | 1;
  snapshot.tokens.current = payload["tokens"]["level"]["current"] | 0;
  snapshot.tokens.target = payload["tokens"]["level"]["target"] | 50'000;
  snapshot.account_tokens.lifetime =
      payload["accountTokens"]["lifetime"].as<std::uint64_t>();
  snapshot.account_tokens.today =
      payload["accountTokens"]["today"].as<std::uint64_t>();
  snapshot.account_tokens.today_available =
      payload["accountTokens"]["todayAvailable"] | false;
  snapshot.quota.available = payload["quota"]["available"] | false;
  snapshot.quota.used_percent =
      std::min<int>(payload["quota"]["usedPercent"] | 0, 100);
  snapshot.quota.resets_at =
      payload["quota"]["resetsAt"].as<std::uint64_t>();
  snapshot.quota.window_minutes =
      payload["quota"]["windowMinutes"] | 0;
  snapshot.quota.name =
      boundedString(payload["quota"]["name"] | "Codex", 32);
  snapshot.clock.unix_ms =
      payload["clock"]["unixMs"].as<std::uint64_t>();
  snapshot.clock.utc_offset_minutes =
      std::clamp<int>(payload["clock"]["utcOffsetMinutes"] | 0, -720, 840);
  if (payload["approval"].is<JsonObjectConst>()) {
    const auto approval = payload["approval"].as<JsonObjectConst>();
    snapshot.approval.present = true;
    snapshot.approval.request_id =
        boundedString(approval["id"] | "", 128);
    snapshot.approval.title =
        boundedString(approval["title"] | "需要确认", 80);
    const char* detail = approval["detail"] | "";
    if (strlen(detail) == 0) {
      detail = approval["command"] | "";
    }
    if (strlen(detail) == 0) {
      detail = approval["grantRoot"] | "";
    }
    if (
        strlen(detail) == 0 &&
        approval["filePaths"].is<JsonArrayConst>() &&
        !approval["filePaths"].as<JsonArrayConst>().isNull()) {
      const auto files = approval["filePaths"].as<JsonArrayConst>();
      if (files.size() > 0) {
        detail = files[0] | "";
      }
    }
    snapshot.approval.detail = boundedString(detail, 240);
    snapshot.approval.reason =
        boundedString(approval["reason"] | "", 160);
    auto accept_offered = false;
    if (approval["availableDecisions"].is<JsonArrayConst>()) {
      for (const auto decision :
           approval["availableDecisions"].as<JsonArrayConst>()) {
        const auto* decision_text = decision.as<const char*>();
        if (decision_text != nullptr &&
            strcmp(decision_text, "accept") == 0) {
          accept_offered = true;
          break;
        }
      }
    }
    snapshot.approval.safe_to_approve =
        (approval["safeToApprove"] | false) &&
        accept_offered &&
        !snapshot.approval.request_id.empty() &&
        !snapshot.approval.detail.empty() &&
        snapshot.approval.detail.size() <= 96 &&
        std::count(
            snapshot.approval.detail.begin(),
            snapshot.approval.detail.end(),
            '\n') <= 2;
  }
  if (payload["companion"].is<JsonObjectConst>()) {
    const auto companion = payload["companion"].as<JsonObjectConst>();
    snapshot.companion.status =
        boundedString(companion["status"] | "idle", 32);
    snapshot.companion.mode =
        boundedString(companion["mode"] | "", 16);
    snapshot.companion.request_id =
        boundedString(companion["requestId"] | "", 128);
    snapshot.companion.prompt =
        boundedString(companion["prompt"] | "", 240);
    snapshot.companion.reply =
        boundedString(companion["reply"] | "", 240);
    snapshot.companion.error =
        boundedString(companion["error"] | "", 160);
  }
  if (payload["assistant"].is<JsonObjectConst>()) {
    const auto assistant = payload["assistant"].as<JsonObjectConst>();
    snapshot.assistant.event_speech_enabled =
        assistant["eventSpeechEnabled"] | true;
    snapshot.assistant.voice_reminder_enabled =
        assistant["voiceReminderEnabled"] | true;
    if (assistant["focusPresets"].is<JsonArrayConst>()) {
      const auto presets = assistant["focusPresets"].as<JsonArrayConst>();
      const auto count = std::min<std::size_t>(presets.size(), 8);
      snapshot.assistant.focus_presets.reserve(count);
      for (std::size_t index = 0; index < count; ++index) {
        const auto value = presets[index].as<JsonObjectConst>();
        FocusPreset preset;
        preset.id = boundedString(value["id"] | "", 64);
        preset.label = boundedString(value["label"] | "", 80);
        preset.focus_minutes = static_cast<std::uint16_t>(
            std::clamp<int>(value["focusMinutes"] | 25, 5, 180));
        preset.rest_minutes = static_cast<std::uint8_t>(
            std::clamp<int>(value["restMinutes"] | 5, 1, 60));
        if (!preset.id.empty() && !preset.label.empty()) {
          snapshot.assistant.focus_presets.push_back(std::move(preset));
        }
      }
    }
    if (assistant["scenes"].is<JsonArrayConst>()) {
      const auto scenes = assistant["scenes"].as<JsonArrayConst>();
      const auto count = std::min<std::size_t>(scenes.size(), 8);
      snapshot.assistant.scenes.reserve(count);
      for (std::size_t index = 0; index < count; ++index) {
        const auto value = scenes[index].as<JsonObjectConst>();
        SceneSummary scene;
        scene.id = boundedString(value["id"] | "", 64);
        scene.label = boundedString(value["label"] | "", 80);
        scene.icon = boundedString(value["icon"] | "", 32);
        if (!scene.id.empty() && !scene.label.empty()) {
          snapshot.assistant.scenes.push_back(std::move(scene));
        }
      }
    }
    if (assistant["focus"].is<JsonObjectConst>()) {
      const auto focus = assistant["focus"].as<JsonObjectConst>();
      const auto status = boundedString(focus["status"] | "idle", 16);
      snapshot.assistant.focus.status =
          status == "focusing" || status == "resting" || status == "paused"
          ? status
          : "idle";
      snapshot.assistant.focus.preset_id =
          boundedString(focus["presetId"] | "", 64);
      snapshot.assistant.focus.focus_minutes = static_cast<std::uint16_t>(
          std::clamp<int>(focus["focusMinutes"] | 0, 0, 180));
      snapshot.assistant.focus.rest_minutes = static_cast<std::uint8_t>(
          std::clamp<int>(focus["restMinutes"] | 0, 0, 60));
      snapshot.assistant.focus.started_at =
          focus["startedAt"].as<std::uint64_t>();
      snapshot.assistant.focus.ends_at =
          focus["endsAt"].as<std::uint64_t>();
      snapshot.assistant.focus.remaining_ms =
          focus["remainingMs"].as<std::uint64_t>();
      snapshot.assistant.focus.paused_phase =
          boundedString(focus["pausedPhase"] | "", 16);
      snapshot.assistant.focus.completed_rounds =
          focus["completedRounds"] | 0;
      snapshot.assistant.focus.minutes_today = static_cast<std::uint32_t>(
          std::clamp<int>(focus["statistics"]["minutesToday"] | 0, 0, 1'440));
      snapshot.assistant.focus.rounds_today = static_cast<std::uint16_t>(
          std::clamp<int>(focus["statistics"]["roundsToday"] | 0, 0, 288));
    }
    if (assistant["reminders"].is<JsonObjectConst>()) {
      const auto reminders = assistant["reminders"].as<JsonObjectConst>();
      snapshot.assistant.pending_reminder_count = static_cast<std::uint16_t>(
          std::clamp<int>(reminders["pendingCount"] | 0, 0, 200));
      if (reminders["next"].is<JsonObjectConst>()) {
        const auto next = reminders["next"].as<JsonObjectConst>();
        snapshot.assistant.next_reminder.id =
            boundedString(next["id"] | "", 128);
        snapshot.assistant.next_reminder.text =
            boundedString(next["text"] | "", 240);
        snapshot.assistant.next_reminder.due_at =
            next["dueAt"].as<std::uint64_t>();
        snapshot.assistant.next_reminder.present =
            !snapshot.assistant.next_reminder.id.empty() &&
            !snapshot.assistant.next_reminder.text.empty() &&
            snapshot.assistant.next_reminder.due_at > 0;
      }
    }
    if (assistant["calendar"].is<JsonObjectConst>()) {
      const auto calendar = assistant["calendar"].as<JsonObjectConst>();
      snapshot.assistant.calendar.enabled = calendar["enabled"] | false;
      snapshot.assistant.calendar.status =
          boundedString(calendar["status"] | "disabled", 16);
      snapshot.assistant.calendar.all_day_count = static_cast<std::uint8_t>(
          std::clamp<int>(calendar["allDayCount"] | 0, 0, 20));
      snapshot.assistant.calendar.error =
          boundedString(calendar["error"] | "", 240);
      if (calendar["nextEvent"].is<JsonObjectConst>()) {
        const auto next = calendar["nextEvent"].as<JsonObjectConst>();
        snapshot.assistant.calendar.next_event.id =
            boundedString(next["id"] | "", 128);
        snapshot.assistant.calendar.next_event.title =
            boundedString(next["title"] | "", 120);
        snapshot.assistant.calendar.next_event.starts_at =
            next["startsAt"].as<std::uint64_t>();
        snapshot.assistant.calendar.next_event.ends_at =
            next["endsAt"].as<std::uint64_t>();
        snapshot.assistant.calendar.next_event.present =
            !snapshot.assistant.calendar.next_event.id.empty() &&
            !snapshot.assistant.calendar.next_event.title.empty() &&
            snapshot.assistant.calendar.next_event.starts_at > 0;
      }
    }
    if (assistant["weather"].is<JsonObjectConst>()) {
      const auto weather = assistant["weather"].as<JsonObjectConst>();
      snapshot.assistant.weather.enabled = weather["enabled"] | false;
      snapshot.assistant.weather.status =
          boundedString(weather["status"] | "disabled", 16);
      snapshot.assistant.weather.location_label =
          boundedString(weather["locationLabel"] | "", 64);
      snapshot.assistant.weather.temperature_c = static_cast<std::int16_t>(
          std::clamp<int>(weather["temperatureC"] | 0, -100, 100));
      snapshot.assistant.weather.weather_code = static_cast<std::uint16_t>(
          std::clamp<int>(weather["weatherCode"] | 0, 0, 999));
      snapshot.assistant.weather.condition =
          boundedString(weather["condition"] | "", 32);
      snapshot.assistant.weather.minimum_c = static_cast<std::int16_t>(
          std::clamp<int>(weather["minimumC"] | 0, -100, 100));
      snapshot.assistant.weather.maximum_c = static_cast<std::int16_t>(
          std::clamp<int>(weather["maximumC"] | 0, -100, 100));
      snapshot.assistant.weather.precipitation_available =
          !weather["precipitationProbability"].isNull();
      snapshot.assistant.weather.precipitation_probability =
          static_cast<std::uint8_t>(std::clamp<int>(
              weather["precipitationProbability"] | 0, 0, 100));
      snapshot.assistant.weather.air_quality =
          boundedString(weather["airQuality"] | "", 32);
      snapshot.assistant.weather.updated_at =
          weather["updatedAt"].as<std::uint64_t>();
      snapshot.assistant.weather.error =
          boundedString(weather["error"] | "", 240);
      if (weather["hourly"].is<JsonArrayConst>()) {
        const auto hourly = weather["hourly"].as<JsonArrayConst>();
        const auto count = std::min<std::size_t>(hourly.size(), 4);
        snapshot.assistant.weather.hourly.reserve(count);
        for (std::size_t index = 0; index < count; ++index) {
          const auto value = hourly[index].as<JsonObjectConst>();
          WeatherHourSummary hour;
          hour.time = boundedString(value["time"] | "", 5);
          hour.temperature_c = static_cast<std::int16_t>(
              std::clamp<int>(value["temperatureC"] | 0, -100, 100));
          hour.weather_code = static_cast<std::uint16_t>(
              std::clamp<int>(value["weatherCode"] | 0, 0, 999));
          if (!hour.time.empty()) {
            snapshot.assistant.weather.hourly.push_back(std::move(hour));
          }
        }
      }
    }
    if (assistant["quote"].is<JsonObjectConst>()) {
      const auto quote = assistant["quote"].as<JsonObjectConst>();
      snapshot.assistant.quote.enabled = quote["enabled"] | false;
      snapshot.assistant.quote.status =
          boundedString(quote["status"] | "disabled", 16);
      snapshot.assistant.quote.text =
          boundedString(quote["text"] | "", 120);
      snapshot.assistant.quote.attribution =
          boundedString(quote["attribution"] | "", 80);
      snapshot.assistant.quote.tone =
          boundedString(quote["tone"] | "", 16);
      snapshot.assistant.quote.updated_at =
          quote["updatedAt"].as<std::uint64_t>();
      snapshot.assistant.quote.error =
          boundedString(quote["error"] | "", 240);
    }
    if (assistant["media"].is<JsonObjectConst>()) {
      const auto media = assistant["media"].as<JsonObjectConst>();
      const auto status = boundedString(media["status"] | "unavailable", 16);
      snapshot.assistant.media.status =
          status == "idle" || status == "paused" || status == "playing" ||
              status == "failed"
          ? status
          : "unavailable";
      snapshot.assistant.media.title =
          boundedString(media["title"] | "", 360);
      snapshot.assistant.media.artist =
          boundedString(media["artist"] | "", 360);
      snapshot.assistant.media.album =
          boundedString(media["album"] | "", 360);
      snapshot.assistant.media.duration_ms = std::min<std::uint64_t>(
          media["durationMs"].as<std::uint64_t>(), 24ULL * 60ULL * 60ULL * 1'000ULL);
      snapshot.assistant.media.position_ms = std::min<std::uint64_t>(
          media["positionMs"].as<std::uint64_t>(),
          snapshot.assistant.media.duration_ms == 0
              ? 24ULL * 60ULL * 60ULL * 1'000ULL
              : snapshot.assistant.media.duration_ms);
      snapshot.assistant.media.playback_rate = std::clamp<float>(
          media["playbackRate"] | 0.0F, 0.0F, 4.0F);
      const auto lyrics_status = boundedString(
          media["lyricsStatus"] | "idle", 16);
      snapshot.assistant.media.lyrics_status =
          lyrics_status == "synced" || lyrics_status == "plain" ||
              lyrics_status == "instrumental" || lyrics_status == "not-found" ||
              lyrics_status == "failed"
          ? lyrics_status
          : "idle";
      snapshot.assistant.media.updated_at =
          media["updatedAt"].as<std::uint64_t>();
      snapshot.assistant.media.error =
          boundedString(media["error"] | "", 240);
      if (media["lyricLines"].is<JsonArrayConst>()) {
        const auto lines = media["lyricLines"].as<JsonArrayConst>();
        const auto count = std::min<std::size_t>(lines.size(), 5);
        snapshot.assistant.media.lyric_lines.reserve(count);
        for (std::size_t index = 0; index < count; ++index) {
          const auto value = lines[index].as<JsonObjectConst>();
          LyricLineSummary line;
          line.start_ms = static_cast<std::uint32_t>(std::min<std::uint64_t>(
              value["startMs"].as<std::uint64_t>(),
              24ULL * 60ULL * 60ULL * 1'000ULL));
          line.text = boundedString(value["text"] | "", 360);
          line.active = value["active"] | false;
          if (!line.text.empty()) {
            snapshot.assistant.media.lyric_lines.push_back(std::move(line));
          }
        }
      }
    }
    if (assistant["clipboard"].is<JsonObjectConst>()) {
      const auto clipboard = assistant["clipboard"].as<JsonObjectConst>();
      const auto status = boundedString(
          clipboard["status"] | "unavailable", 16);
      snapshot.assistant.clipboard.status =
          status == "ready" || status == "failed" ? status : "unavailable";
      const auto source = boundedString(clipboard["source"] | "system", 8);
      snapshot.assistant.clipboard.source = source == "tiez" ? source : "system";
      snapshot.assistant.clipboard.sensitive_hidden =
          clipboard["sensitiveHidden"] | false;
      snapshot.assistant.clipboard.updated_at =
          clipboard["updatedAt"].as<std::uint64_t>();
      snapshot.assistant.clipboard.error =
          boundedString(clipboard["error"] | "", 240);
      if (clipboard["items"].is<JsonArrayConst>()) {
        const auto items = clipboard["items"].as<JsonArrayConst>();
        const auto count = std::min<std::size_t>(items.size(), 10);
        snapshot.assistant.clipboard.items.reserve(count);
        for (std::size_t index = 0; index < count; ++index) {
          const auto value = items[index].as<JsonObjectConst>();
          ClipboardItemSummary item;
          item.id = boundedString(value["id"] | "", 16);
          item.preview = boundedString(value["preview"] | "", 540);
          const auto kind = boundedString(value["kind"] | "text", 8);
          item.kind = kind == "link" || kind == "code" || kind == "image"
              ? kind
              : "text";
          item.captured_at = value["capturedAt"].as<std::uint64_t>();
          auto valid_id = item.id.size() == 16;
          for (const auto byte : item.id) {
            valid_id = valid_id &&
                ((byte >= '0' && byte <= '9') || (byte >= 'a' && byte <= 'f'));
          }
          if (valid_id && !item.preview.empty()) {
            snapshot.assistant.clipboard.items.push_back(std::move(item));
          }
        }
      }
    }
    if (assistant["macStatus"].is<JsonObjectConst>()) {
      const auto status = assistant["macStatus"].as<JsonObjectConst>();
      const auto optional_percent = [](const JsonVariantConst value) {
        return value.isNull()
            ? static_cast<std::int16_t>(-1)
            : static_cast<std::int16_t>(
                  std::clamp<int>(value.as<int>(), 0, 100));
      };
      snapshot.assistant.mac_status.status =
          strcmp(status["status"] | "failed", "ready") == 0
          ? "ready"
          : "failed";
      snapshot.assistant.mac_status.cpu_percent =
          optional_percent(status["cpuPercent"]);
      snapshot.assistant.mac_status.memory_percent =
          optional_percent(status["memoryPercent"]);
      snapshot.assistant.mac_status.memory_used_bytes =
          status["memoryUsedBytes"].as<std::uint64_t>();
      snapshot.assistant.mac_status.memory_total_bytes =
          status["memoryTotalBytes"].as<std::uint64_t>();
      snapshot.assistant.mac_status.disk_percent =
          optional_percent(status["diskPercent"]);
      snapshot.assistant.mac_status.disk_free_bytes =
          status["diskFreeBytes"].as<std::uint64_t>();
      snapshot.assistant.mac_status.battery_percent =
          optional_percent(status["batteryPercent"]);
      snapshot.assistant.mac_status.charging_available =
          !status["charging"].isNull();
      snapshot.assistant.mac_status.charging = status["charging"] | false;
      snapshot.assistant.mac_status.ip_address =
          boundedString(status["ipAddress"] | "", 45);
      snapshot.assistant.mac_status.uptime_seconds =
          status["uptimeSeconds"].as<std::uint64_t>();
      snapshot.assistant.mac_status.updated_at =
          status["updatedAt"].as<std::uint64_t>();
      snapshot.assistant.mac_status.error =
          boundedString(status["error"] | "", 240);
    }
    if (assistant["notifications"].is<JsonArrayConst>()) {
      const auto notifications = assistant["notifications"].as<JsonArrayConst>();
      const auto count = std::min<std::size_t>(notifications.size(), 6);
      snapshot.assistant.notifications.reserve(count);
      for (std::size_t index = 0; index < count; ++index) {
        const auto value = notifications[index].as<JsonObjectConst>();
        NotificationSummary notification;
        notification.id = boundedString(value["id"] | "", 128);
        notification.type = boundedString(value["type"] | "", 64);
        notification.title = boundedString(value["title"] | "", 360);
        notification.detail = boundedString(value["detail"] | "", 960);
        notification.occurred_at = value["occurredAt"].as<std::uint64_t>();
        if (!notification.id.empty() && !notification.type.empty() &&
            !notification.title.empty()) {
          snapshot.assistant.notifications.push_back(std::move(notification));
        }
      }
    }
    if (assistant["event"].is<JsonObjectConst>()) {
      const auto event = assistant["event"].as<JsonObjectConst>();
      snapshot.assistant.event.id =
          boundedString(event["id"] | "", 128);
      snapshot.assistant.event.type =
          boundedString(event["type"] | "", 64);
      snapshot.assistant.event.subject_id =
          boundedString(event["subjectId"] | "", 128);
      snapshot.assistant.event.title =
          boundedString(event["title"] | "", 120);
      snapshot.assistant.event.detail =
          boundedString(event["detail"] | "", 320);
      snapshot.assistant.event.occurred_at =
          event["occurredAt"].as<std::uint64_t>();
      if (event["actions"].is<JsonArrayConst>()) {
        for (const auto action : event["actions"].as<JsonArrayConst>()) {
          const auto* text = action.as<const char*>();
          if (text == nullptr || snapshot.assistant.event.actions.size() >= 4) continue;
          const auto value = boundedString(text, 16);
          if (
              value == "dismiss" || value == "complete" ||
              value == "snooze-10" || value == "snooze-60" ||
              value == "start-focus" || value == "open-mac") {
            snapshot.assistant.event.actions.push_back(value);
          }
        }
      }
      snapshot.assistant.event.present =
          !snapshot.assistant.event.id.empty() &&
          !snapshot.assistant.event.type.empty() &&
          !snapshot.assistant.event.title.empty();
    }
  }
  if (payload["capabilities"].is<JsonObjectConst>()) {
    const auto capabilities = payload["capabilities"].as<JsonObjectConst>();
    snapshot.capabilities.voice = capabilities["voice"] | false;
    snapshot.capabilities.vision = capabilities["vision"] | false;
    snapshot.capabilities.sound = capabilities["sound"] | false;
    snapshot.capabilities.desk_assistant =
        capabilities["deskAssistant"] | false;
  }
  snapshot.telemetry.battery_percent =
      std::min<int>(payload["telemetry"]["batteryPercent"] | 100, 100);
  snapshot.telemetry.charging =
      payload["telemetry"]["charging"] | false;
  snapshot.telemetry.wifi_rssi =
      payload["telemetry"]["wifiRssi"] | 0;
  snapshot.telemetry.transport =
      parseTransport(payload["telemetry"]["transport"] | "");
  if (snapshot_handler_) {
    snapshot_handler_(snapshot);
  }
}

void DeviceProtocolClient::sendAck(
    const String& id,
    const std::uint64_t sequence) {
  sendEnvelope(
      "ack",
      [&id, sequence](JsonObject payload) {
        payload["acknowledgedId"] = id;
        payload["acknowledgedSequence"] = sequence;
      },
      false);
}

void DeviceProtocolClient::sendError(
    const String& code,
    const String& message) {
  sendEnvelope(
      "error",
      [&code, &message](JsonObject payload) {
        payload["code"] = code;
        if (!message.isEmpty()) payload["message"] = message;
      },
      false);
}

void DeviceProtocolClient::writeDiagnostics(JsonObject diagnostics) const {
  diagnostics["uptimeMs"] = millis();
  diagnostics["resetReason"] = loopResetReason();
  diagnostics["rawResetReason"] = loopRawResetReason();
  diagnostics["previousLoopStage"] = previousLoopStage();
  diagnostics["loopWatchdogState"] = loopWatchdogState();
  diagnostics["loopWatchdogTimeoutMs"] = kLoopWatchdogTimeoutMs;
  diagnostics["freeInternalBytes"] = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  diagnostics["largestInternalBlockBytes"] = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  diagnostics["freePsramBytes"] = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  diagnostics["freeDmaBytes"] = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT);
  diagnostics["largestDmaBlockBytes"] = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT);
  diagnostics["controlCryptoBackend"] = 2;
  diagnostics["controlCryptoSelfTest"] = protocolCryptoSelfTest() ? 1 : 2;
  diagnostics["pollingAesBlocks"] = protocolPollingAesBlocks();
  const auto* running = esp_ota_get_running_partition();
  diagnostics["runningAppOffset"] = running == nullptr ? 0 : running->address;
  const auto* description = esp_app_get_description();
  const auto* hash = description->app_elf_sha256;
  diagnostics["firmwareElfId"] = (static_cast<std::uint32_t>(hash[0]) << 24U) |
      (static_cast<std::uint32_t>(hash[1]) << 16U) |
      (static_cast<std::uint32_t>(hash[2]) << 8U) | hash[3];
  diagnostics["failedSends"] = failed_sends_;
  diagnostics["lastSendFailure"] = last_send_failure_;
  diagnostics["lastCryptoStage"] = last_crypto_stage_;
  diagnostics["lastCryptoResult"] = last_crypto_result_;
  if (transport_ != nullptr && std::strcmp(transport_->kind(), "ble") == 0) {
    const auto* ble = static_cast<const BleTransport*>(transport_);
    diagnostics["bleNotifyFailures"] = ble->notifyFailures();
    diagnostics["bleLastNotifyStatus"] = ble->lastNotifyStatus();
    diagnostics["bleLastNotifyCode"] = ble->lastNotifyCode();
  }
}

bool DeviceProtocolClient::failSend(const char* message, const std::uint8_t stage) {
  last_send_error_ = message;
  last_send_failure_ = stage;
  if (failed_sends_ < UINT32_MAX) ++failed_sends_;
  return false;
}

bool DeviceProtocolClient::sendEnvelope(
    const String& type,
    const std::function<void(JsonObject)>& payload_writer,
    const bool reliable) {
  last_send_error_ = "";
  if (transport_ == nullptr || !transport_->connected()) {
    return failSend("传输链路未连接", 1);
  }
  if (reliable && pending_.size() >= kMaximumPending) {
    return failSend("待确认消息队列已满", 2);
  }
  JsonDocument plaintext_document(externalRamJsonAllocator());
  auto plaintext_payload = plaintext_document.to<JsonObject>();
  payload_writer(plaintext_payload);
  if (plaintext_document.overflowed()) return failSend("载荷内存分配失败", 3);
  String plaintext;
  if (serializeJson(plaintext_document, plaintext) == 0) {
    return failSend("载荷序列化失败", 3);
  }

  const auto id = randomId();
  const auto sequence = reliable ? next_sequence_++ : next_sequence_;
  const auto sent_at = std::max<std::uint64_t>(millis(), 1);
  JsonDocument document(externalRamJsonAllocator());
  document["version"] = kProtocolVersion;
  document["id"] = id;
  document["sequence"] = sequence;
  document["type"] = type;
  document["sentAt"] = sent_at;
  if (!session_id_.isEmpty()) {
    document["sessionId"] = session_id_;
  }
  auto payload = document["payload"].to<JsonObject>();
  if (state_ == State::Ready && !isHandshakeType(type)) {
    if (!encryptPayload(
            payload,
            id,
            sequence,
            type,
            sent_at,
            session_id_,
            plaintext)) {
      return failSend("载荷加密失败", 4);
    }
  } else {
    payload.set(plaintext_document.as<JsonObjectConst>());
  }
  String serialized;
  if (document.overflowed()) return failSend("协议帧内存分配失败", 5);
  if (serializeJson(document, serialized) == 0) {
    return failSend("协议帧序列化失败", 5);
  }
  if (!transport_->sendText(serialized)) {
    return failSend("协议帧写入失败", 6);
  }
  last_sent_at_ = millis();
  if (reliable) {
    pending_.push_back({
        id,
        sequence,
        serialized,
        1,
        last_sent_at_ + 250,
    });
  }
  return true;
}

bool DeviceProtocolClient::sendCommand(
    const String& command,
    const std::function<void(JsonObject)>& args_writer) {
  if (state_ != State::Ready) {
    return false;
  }
  return sendEnvelope(
      "command",
      [&command, &args_writer, this](JsonObject payload) {
        payload["command"] = command;
        payload["commandId"] = randomId();
        args_writer(payload);
      });
}

bool DeviceProtocolClient::isReliableType(const String& type) const {
  return type != "ack" && type != "heartbeat" && type != "error";
}

bool DeviceProtocolClient::isHandshakeType(const String& type) const {
  return
      type == "hello" ||
      type == "pair.request" ||
      type == "pair.accepted" ||
      type == "pair.rejected" ||
      type == "challenge" ||
      type == "authenticate" ||
      type == "ready";
}

bool DeviceProtocolClient::encryptPayload(
    const JsonObject output,
    const String& id,
    const std::uint64_t sequence,
    const String& type,
    const std::uint64_t sent_at,
    const String& session_id,
    const String& plaintext) const {
  last_crypto_result_ = 0;
  last_crypto_stage_ = 1;
  std::array<std::uint8_t, kAeadKeyBytes> key{};
  if (!hmacSha256Bytes(secret_, encryptionMaterial(true), key)) {
    return false;
  }
  std::array<std::uint8_t, kAeadNonceBytes> nonce{};
  last_crypto_stage_ = 2;
  if (!deriveNonce(key, id, sequence, nonce)) return false;
  const auto aad = envelopeAdditionalData(
      id, sequence, type, sent_at, session_id);
  auto ciphertext = allocateExternalRam(plaintext.length());
  if (!ciphertext) {
    last_crypto_stage_ = 4;
    last_crypto_result_ = MBEDTLS_ERR_GCM_BAD_INPUT;
    return false;
  }
  std::array<std::uint8_t, kAeadTagBytes> tag{};
  last_crypto_stage_ = 4;
  if (!protocolCryptoSelfTest()) {
    last_crypto_result_ = MBEDTLS_ERR_GCM_BAD_INPUT;
    return false;
  }
  const auto result = controlGcmEncrypt(key.data(), nonce.data(),
      reinterpret_cast<const std::uint8_t*>(aad.c_str()), aad.length(),
      reinterpret_cast<const std::uint8_t*>(plaintext.c_str()), plaintext.length(),
      ciphertext.get(), tag.data());
  last_crypto_result_ = result;
  if (result != 0) return false;
  last_crypto_stage_ = 5;
  const auto nonce_text = encodeBase64(nonce.data(), nonce.size(), true);
  const auto data_text =
      encodeBase64(ciphertext.get(), plaintext.length(), false);
  const auto tag_text = encodeBase64(tag.data(), tag.size(), true);
  if (nonce_text.length() != 16 || data_text.isEmpty() ||
      tag_text.length() != 22) {
    return false;
  }
  output["encrypted"] = true;
  output["algorithm"] = kAeadAlgorithm;
  output["nonce"] = nonce_text;
  output["data"] = data_text;
  output["tag"] = tag_text;
  last_crypto_stage_ = 0;
  return true;
}

bool DeviceProtocolClient::decryptPayload(
    const JsonObjectConst input,
    const String& id,
    const std::uint64_t sequence,
    const String& type,
    const std::uint64_t sent_at,
    const String& session_id,
    JsonDocument& plaintext,
    String& error) const {
  error = "";
  const String algorithm = input["algorithm"] | "";
  const String nonce_text = input["nonce"] | "";
  const char* data_text = input["data"].is<const char*>()
      ? input["data"].as<const char*>()
      : nullptr;
  const auto data_text_length = data_text == nullptr ? 0U : strlen(data_text);
  const String tag_text = input["tag"] | "";
  if (!(input["encrypted"] | false) || algorithm != kAeadAlgorithm ||
      nonce_text.length() != 16 || data_text_length == 0 ||
      tag_text.length() != 22) {
    error = "envelope-fields-e";
    error += (input["encrypted"] | false) ? '1' : '0';
    error += "-a";
    error += String(algorithm.length());
    error += "-n";
    error += String(nonce_text.length());
    error += "-d";
    error += String(static_cast<unsigned long>(data_text_length));
    error += "-t";
    error += String(tag_text.length());
    return false;
  }
  std::vector<std::uint8_t> nonce_bytes;
  std::vector<std::uint8_t> tag;
  ExternalRamBuffer ciphertext;
  std::size_t ciphertext_size = 0;
  if (!decodeBase64(nonce_text, true, nonce_bytes)) {
    error = "nonce-base64";
    return false;
  }
  if (!decodeBase64ToExternalRam(
          data_text,
          data_text_length,
          ciphertext,
          ciphertext_size)) {
    error = "data-base64-or-psram";
    return false;
  }
  if (!decodeBase64(tag_text, true, tag)) {
    error = "tag-base64";
    return false;
  }
  if (nonce_bytes.size() != kAeadNonceBytes ||
      tag.size() != kAeadTagBytes) {
    error = "decoded-length";
    return false;
  }
  std::array<std::uint8_t, kAeadKeyBytes> key{};
  if (!hmacSha256Bytes(secret_, encryptionMaterial(false), key)) {
    error = "key-derivation";
    return false;
  }
  std::array<std::uint8_t, kAeadNonceBytes> expected_nonce{};
  if (!deriveNonce(key, id, sequence, expected_nonce) ||
      !constantTimeEquals(
          nonce_bytes.data(), expected_nonce.data(), expected_nonce.size())) {
    error = "nonce-mismatch";
    return false;
  }
  const auto aad = envelopeAdditionalData(
      id, sequence, type, sent_at, session_id);
  auto decrypted = allocateExternalRam(ciphertext_size + 1U);
  if (!decrypted) {
    error = "plaintext-psram";
    return false;
  }
  decrypted.get()[ciphertext_size] = 0;
  const auto decrypt_result = controlGcmDecrypt(key.data(), nonce_bytes.data(),
      reinterpret_cast<const std::uint8_t*>(aad.c_str()), aad.length(),
      ciphertext.get(), ciphertext_size, decrypted.get(), tag.data());
  if (decrypt_result != 0) {
    error = "gcm-" + String(decrypt_result);
    return false;
  }
  const auto json_error =
      deserializeJson(plaintext, decrypted.get(), ciphertext_size);
  if (json_error || !plaintext.is<JsonObject>()) {
    error = "json-";
    error += json_error.c_str();
    return false;
  }
  return true;
}

bool DeviceProtocolClient::decryptDesktopFrame(
    const std::uint8_t* frame,
    const std::size_t frame_bytes,
    std::uint8_t* jpeg,
    const std::size_t jpeg_capacity,
    DesktopFrameMetadata& metadata,
    std::size_t& jpeg_bytes,
    String& error) const {
  metadata = {};
  jpeg_bytes = 0;
  error = "";
  if (
      state_ != State::Ready ||
      frame == nullptr ||
      jpeg == nullptr ||
      frame_bytes < kDesktopFrameHeaderBytes + 4U ||
      std::memcmp(frame, "CDSF", 4) != 0 ||
      frame[4] != 2 ||
      frame[5] != 1) {
    error = "INVALID_DISPLAY_FRAME_HEADER";
    return false;
  }
  DesktopFrameMetadata candidate{
      readBigEndian64(frame + 8),
      readBigEndian32(frame + 16),
      readBigEndian16(frame + 20),
      readBigEndian16(frame + 22),
      readBigEndian16(frame + 6),
  };
  const auto payload_bytes = readBigEndian32(frame + 24);
  if (
      candidate.stream_id == 0 ||
      candidate.frame_id == 0 ||
      candidate.width != 1'280 ||
      candidate.height != 720 ||
      candidate.flags != 0 ||
      payload_bytes < 4 ||
      payload_bytes > kMaximumDesktopJpegBytes ||
      payload_bytes > jpeg_capacity ||
      frame_bytes != kDesktopFrameHeaderBytes + payload_bytes) {
    error = "INVALID_DISPLAY_FRAME_METADATA";
    return false;
  }
  std::array<std::uint8_t, kAeadKeyBytes> key{};
  if (!hmacSha256Bytes(secret_, encryptionMaterial(false), key)) {
    error = "DISPLAY_FRAME_KEY_DERIVATION_FAILED";
    return false;
  }
  std::vector<std::uint8_t> aad(
      kDesktopAuthenticatedHeaderBytes + session_id_.length());
  std::memcpy(aad.data(), frame, kDesktopAuthenticatedHeaderBytes);
  std::memcpy(
      aad.data() + kDesktopAuthenticatedHeaderBytes,
      session_id_.c_str(),
      session_id_.length());
  int decrypt_result = 0;
  const auto decrypted = decryptDesktopCiphertext(
      key,
      frame + kDesktopFrameNonceOffset,
      aad.data(),
      aad.size(),
      frame + kDesktopFrameTagOffset,
      frame + kDesktopFrameHeaderBytes,
      payload_bytes,
      jpeg,
      decrypt_result);
  if (!decrypted && decrypt_result == MBEDTLS_ERR_GCM_AUTH_FAILED) {
    error = "DISPLAY_FRAME_TAG_MISMATCH_F";
    error += String(static_cast<unsigned long>(candidate.frame_id));
    error += "_";
    error += sha256Prefix(frame, frame_bytes);
    return false;
  }
  if (!decrypted) {
    error = "DISPLAY_FRAME_DECRYPT_ENGINE_FAILED_" + String(decrypt_result);
    return false;
  }
  if (
      jpeg[0] != 0xff ||
      jpeg[1] != 0xd8 ||
      jpeg[payload_bytes - 2] != 0xff ||
      jpeg[payload_bytes - 1] != 0xd9) {
    error = "INVALID_DISPLAY_JPEG_BOUNDARY";
    return false;
  }
  metadata = candidate;
  jpeg_bytes = payload_bytes;
  return true;
}

void DeviceProtocolClient::noteDesktopFrameAccepted(
    const std::uint64_t now_ms,
    const std::uint32_t frame_id) {
  if (state_ != State::Ready || frame_id == 0) return;
  // A successfully authenticated binary frame proves that the Bridge is
  // alive. Its authenticated frame id also releases the Bridge's single-frame
  // USB window only after JPEG decode and display have completed.
  last_received_at_ = now_ms;
  last_desktop_frame_id_ = frame_id;
  sendEnvelope(
      "heartbeat",
      [this, frame_id](JsonObject payload) {
        payload["lastReceivedSequence"] = receive_window_.lastAccepted();
        payload["desktopFrameId"] = frame_id;
      },
      false);
}

void DeviceProtocolClient::reportDesktopFrameRejected(
    const String& reason,
    const std::uint64_t now_ms) {
  if (
      state_ != State::Ready ||
      (last_desktop_frame_error_at_ != 0 &&
       now_ms >= last_desktop_frame_error_at_ &&
       now_ms - last_desktop_frame_error_at_ <
           kDesktopFrameHeartbeatIntervalMs)) {
    return;
  }
  last_desktop_frame_error_at_ = now_ms;
  sendEnvelope(
      "error",
      [&reason](JsonObject payload) {
        payload["code"] = "DISPLAY_FRAME_REJECTED";
        payload["message"] = reason;
      },
      false);
}

String DeviceProtocolClient::encryptionMaterial(const bool outgoing) const {
  String material;
  const auto direction =
      outgoing ? "device-to-bridge" : "bridge-to-device";
  material.reserve(
      device_id_.length() + device_nonce_.length() +
      bridge_nonce_.length() + strlen(direction) + 48U);
  material = "[\"codex-desk-aead-v1\",";
  material += String(static_cast<unsigned int>(kProtocolVersion));
  material += ",\"";
  material += device_id_;
  material += "\",\"";
  material += device_nonce_;
  material += "\",\"";
  material += bridge_nonce_;
  material += "\",\"";
  material += direction;
  material += "\"]";
  return material;
}

String DeviceProtocolClient::envelopeAdditionalData(
    const String& id,
    const std::uint64_t sequence,
    const String& type,
    const std::uint64_t sent_at,
    const String& session_id) const {
  String aad;
  aad.reserve(
      id.length() + type.length() + session_id.length() + 64U);
  aad = "[";
  aad += String(static_cast<unsigned int>(kProtocolVersion));
  aad += ",\"";
  aad += id;
  aad += "\",";
  aad += String(static_cast<unsigned long long>(sequence));
  aad += ",\"";
  aad += type;
  aad += "\",";
  aad += String(static_cast<unsigned long long>(sent_at));
  if (session_id.isEmpty()) {
    aad += ",null]";
  } else {
    aad += ",\"";
    aad += session_id;
    aad += "\"]";
  }
  return aad;
}

void DeviceProtocolClient::acknowledge(
    const String& id,
    const std::uint64_t sequence) {
  pending_.erase(
      std::remove_if(
          pending_.begin(),
          pending_.end(),
          [&id, sequence](const Pending& pending) {
            return pending.id == id && pending.sequence == sequence;
          }),
      pending_.end());
}

void DeviceProtocolClient::retryPending(const std::uint64_t now_ms) {
  for (auto& pending : pending_) {
    if (now_ms < pending.next_retry_at) {
      continue;
    }
    if (pending.attempts >= 6) {
      notifyState(false, "reliable delivery failed");
      startHandshake(now_ms, false);
      return;
    }
    if (transport_->sendText(pending.serialized)) {
      ++pending.attempts;
      const auto delay = std::min<std::uint32_t>(
          4'000,
          250U << std::min<std::uint8_t>(pending.attempts - 1, 4));
      pending.next_retry_at = now_ms + delay;
      last_sent_at_ = now_ms;
    } else if (strcmp(transport_->kind(), "usb") == 0) {
      pending.next_retry_at = now_ms + 250;
      return;
    }
  }
}

void DeviceProtocolClient::clearSession(const bool reset_sequences) {
  state_ = State::Disconnected;
  session_id_ = "";
  device_nonce_ = "";
  bridge_nonce_ = "";
  pending_.clear();
  heartbeat_attempts_.reset();
  last_desktop_frame_id_ = 0;
  last_desktop_frame_error_at_ = 0;
  if (reset_sequences) {
    next_sequence_ = 1;
    receive_window_.reset();
  }
}

String DeviceProtocolClient::randomId(const std::size_t bytes) const {
  static constexpr char kHex[] = "0123456789abcdef";
  String result;
  if (!result.reserve(bytes * 2U)) {
    return {};
  }
  for (std::size_t index = 0; index < bytes; ++index) {
    const auto value = static_cast<std::uint8_t>(esp_random() & 0xffU);
    result += kHex[value >> 4U];
    result += kHex[value & 0x0fU];
  }
  return result;
}

String DeviceProtocolClient::randomNonce() const {
  std::array<std::uint8_t, 24> source{};
  esp_fill_random(source.data(), source.size());
  std::array<std::uint8_t, 48> encoded{};
  std::size_t output_length = 0;
  if (mbedtls_base64_encode(
          encoded.data(),
          encoded.size(),
          &output_length,
          source.data(),
          source.size()) != 0) {
    return {};
  }
  String result;
  result.reserve(output_length);
  for (std::size_t index = 0; index < output_length; ++index) {
    const auto value = static_cast<char>(encoded[index]);
    if (value == '=') {
      break;
    }
    result += value == '+' ? '-' : value == '/' ? '_' : value;
  }
  return result;
}

String DeviceProtocolClient::deviceInfoMaterial() const {
  if (
      firmware_version_.isEmpty() ||
      board_id_.isEmpty() ||
      firmware_version_.length() > 32 ||
      board_id_.length() > 64) {
    return {};
  }
  String material;
  if (!material.reserve(firmware_version_.length() + board_id_.length() + 128U)) {
    return {};
  }
  material = "[3,\"";
  material += firmware_version_;
  material += "\",\"";
  material += board_id_;
  material += "\",";
  material += capabilities_.touch ? "true," : "false,";
  material += capabilities_.speaker ? "true," : "false,";
  material += capabilities_.offline_chinese_voice ? "true," : "false,";
  material += capabilities_.usb ? "true," : "false,";
  material += capabilities_.wifi ? "true," : "false,";
  material += capabilities_.ble ? "true," : "false,";
  material += capabilities_.micro_sd ? "true," : "false,";
  material += capabilities_.rtc ? "true," : "false,";
  material += capabilities_.camera ? "true," : "false,";
  material += capabilities_.desktop_display ? "true," : "false,";
  material += voice_data_ready_ ? "true," : "false,";
  material += storage_ready_ ? "true]" : "false]";
  return material;
}

String DeviceProtocolClient::deviceInfoHash() const {
  const auto material = deviceInfoMaterial();
  return material.isEmpty() ? String{} : sha256Hex(material);
}

void DeviceProtocolClient::writeDeviceInfo(JsonObject payload) const {
  payload["version"] = kDeviceInfoVersion;
  payload["firmwareVersion"] = firmware_version_;
  payload["boardId"] = board_id_;
  auto capabilities = payload["capabilities"].to<JsonObject>();
  capabilities["touch"] = capabilities_.touch;
  capabilities["speaker"] = capabilities_.speaker;
  capabilities["offlineChineseVoice"] = capabilities_.offline_chinese_voice;
  capabilities["usb"] = capabilities_.usb;
  capabilities["wifi"] = capabilities_.wifi;
  capabilities["ble"] = capabilities_.ble;
  capabilities["microSd"] = capabilities_.micro_sd;
  capabilities["rtc"] = capabilities_.rtc;
  capabilities["camera"] = capabilities_.camera;
  capabilities["desktopDisplay"] = capabilities_.desktop_display;
  auto health = payload["health"].to<JsonObject>();
  health["voiceDataReady"] = voice_data_ready_;
  health["storageReady"] = storage_ready_;
}

String DeviceProtocolClient::handshakeProof(const String& role) const {
  String material;
  material.reserve(
      device_id_.length() + device_nonce_.length() +
      bridge_nonce_.length() + device_info_hash_.length() + role.length() + 24);
  material = "[";
  material += String(static_cast<unsigned int>(kProtocolVersion));
  material += ",\"";
  material += device_id_;
  material += "\",\"";
  material += device_nonce_;
  material += "\",\"";
  material += bridge_nonce_;
  material += "\",\"";
  material += device_info_hash_;
  material += "\",\"";
  material += role;
  material += "\"]";
  return hmacSha256(secret_, material);
}

bool DeviceProtocolClient::verifyProof(
    const String& proof,
    const String& role) const {
  const auto expected = handshakeProof(role);
  if (expected.length() != 64 || proof.length() != expected.length()) {
    return false;
  }
  std::uint8_t difference = 0;
  for (std::size_t index = 0; index < expected.length(); ++index) {
    difference |= static_cast<std::uint8_t>(expected[index] ^ proof[index]);
  }
  return difference == 0;
}

String DeviceProtocolClient::derivedSessionId() const {
  return handshakeProof("session").substring(0, 32);
}

void DeviceProtocolClient::notifyState(
    const bool connected,
    const String& detail) {
  if (state_handler_) {
    state_handler_(connected, detail);
  }
}

}  // namespace codex::firmware
