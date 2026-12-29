#include "firmware_app.hpp"
#include "loop_health.hpp"

#include <M5Unified.h>
#include <esp32-hal-ledc.h>
#include <esp_log.h>
#include <mbedtls/base64.h>

#include <algorithm>
#include <array>
#include <cstdarg>
#include <cstring>
#include <ctime>

namespace codex::firmware {
namespace {

constexpr std::uint64_t kTelemetryIntervalMs = 30'000;
constexpr std::uint64_t kResourceRetryMs = 30'000;
constexpr std::uint64_t kPetRequestSettlingMs = 500;
constexpr std::uint64_t kWifiProvisioningRestartDelayMs = 750;
constexpr std::uint32_t kUsbCdcBaudRate = 921'600;
constexpr DeviceCapabilities kTab5Capabilities{
    true, true, true, true, true, false, true, true, true, true};

int discardEspLog(const char*, va_list) {
  return 0;
}

void restartWirelessCoprocessor() {
#if defined(CONFIG_IDF_TARGET_ESP32P4)
  if (M5.getBoard() != m5::board_t::board_M5Tab5) return;

  auto& antenna = M5.getIOExpander(0);
  antenna.setDirection(0, true);
  antenna.setHighImpedance(0, false);
  antenna.digitalWrite(0, false);

  auto& power = M5.getIOExpander(1);
  power.setDirection(0, true);
  power.setHighImpedance(0, false);
  power.digitalWrite(0, false);
  delay(250);
  power.digitalWrite(0, true);
  delay(1'000);
#endif
}

bool decodeRemoteSpeechChunk(
    const JsonObjectConst payload,
    std::uint32_t& audio_id,
    std::array<std::int16_t, DeviceAudio::kRemoteChunkSamples>& samples,
    std::size_t& sample_count) {
  if (
      !payload["audioId"].is<std::uint32_t>() ||
      payload["sampleRate"] != DeviceAudio::kRemoteSampleRate ||
      !payload["samplesPerChannel"].is<int>() ||
      !payload["data"].is<const char*>()) {
    return false;
  }
  const auto requested_samples = payload["samplesPerChannel"].as<int>();
  if (
      requested_samples < 1 ||
      requested_samples > static_cast<int>(DeviceAudio::kRemoteChunkSamples)) {
    return false;
  }
  const String encoded = payload["data"].as<const char*>();
  const auto maximum_encoded_length =
      4U * ((DeviceAudio::kRemoteChunkSamples * sizeof(std::int16_t) + 2U) / 3U);
  if (encoded.isEmpty() || encoded.length() > maximum_encoded_length) return false;
  std::size_t decoded_bytes = 0;
  if (
      mbedtls_base64_decode(
          reinterpret_cast<std::uint8_t*>(samples.data()),
          samples.size() * sizeof(samples[0]),
          &decoded_bytes,
          reinterpret_cast<const std::uint8_t*>(encoded.c_str()),
          encoded.length()) != 0 ||
      decoded_bytes != static_cast<std::size_t>(requested_samples) * sizeof(samples[0])) {
    return false;
  }
  audio_id = payload["audioId"].as<std::uint32_t>();
  sample_count = static_cast<std::size_t>(requested_samples);
  return audio_id != 0;
}

bool parseDesktopStreamId(
    const String& value,
    std::uint64_t& stream_id) {
  if (value.length() != 16) return false;
  std::uint64_t result = 0;
  for (std::size_t index = 0; index < value.length(); ++index) {
    const auto character = value[index];
    const int digit = character >= '0' && character <= '9'
        ? character - '0'
        : character >= 'a' && character <= 'f'
          ? character - 'a' + 10
          : -1;
    if (digit < 0) return false;
    result = (result << 4U) | static_cast<std::uint64_t>(digit);
  }
  if (result == 0) return false;
  stream_id = result;
  return true;
}

}  // namespace

void FirmwareApp::setup() {
  ledcSetClockSource(LEDC_USE_PLL_DIV_CLK);
  esp_log_set_vprintf(discardEspLog);
  esp_log_level_set("*", ESP_LOG_NONE);
  UsbTransport::prepareSerialBuffers();
  auto config = M5.config();
  config.serial_baudrate = kUsbCdcBaudRate;
  config.internal_spk = true;
  config.internal_mic = true;
  config.internal_rtc = true;
  M5.begin(config);
  restartWirelessCoprocessor();
  M5.Display.setRotation(1);
  setenv("TZ", "CST-8", 1);
  tzset();
  if (M5.Rtc.isEnabled()) M5.Rtc.setSystemTimeFromRtc();
  Serial.begin(kUsbCdcBaudRate);

  if (!config_store_.begin()) connection_detail_ = "配置存储初始化失败";
  pairing_secret_ = config_store_.config().pairing_secret;
  pet_store_.begin();
  if (!audio_.begin()) {
    log_e("设备中文语音不可用，将使用非阻塞提示音");
  }
  if (!ui_.begin(
          pet_store_,
          config_store_.config().device_id,
          config_store_.config().setup_code)) {
    M5.Display.fillScreen(TFT_RED);
    M5.Display.drawString("UI memory failure", 10, 10);
  }

  usb_transport_.begin();
  const auto& stored = config_store_.config();
  if (!standalone_agent_.begin(stored.standalone_agent)) connection_detail_ = "独立助手初始化失败";
  const auto ble_ready = ble_transport_.begin(stored.device_id);
  if (!stored.wifi_ssid.isEmpty()) {
    wifi_transport_.begin(
        stored.wifi_ssid, stored.wifi_password,
        standalone_agent_.enabled() ? String("") : stored.bridge_host, stored.bridge_port);
  }
  usb_transport_.setBinaryHandler(
      [this](const std::uint8_t* frame, const std::size_t frame_bytes) {
        handleDesktopFrame(usb_client_, frame, frame_bytes);
      });
  wifi_transport_.setBinaryHandler(
      [this](const std::uint8_t* frame, const std::size_t frame_bytes) {
        handleDesktopFrame(wifi_client_, frame, frame_bytes);
      });
  usb_client_.begin(usb_transport_, stored.device_id, pairing_secret_);
  wifi_client_.begin(wifi_transport_, stored.device_id, pairing_secret_);
  ble_client_.begin(ble_transport_, stored.device_id, pairing_secret_);
  const auto voice_ready = audio_.voiceAvailable();
  const auto storage_ready = pet_store_.available();
  auto capabilities = kTab5Capabilities;
  capabilities.ble = ble_ready;
  usb_client_.setDeviceInfo(
      CODEX_DESK_FIRMWARE_VERSION,
      "m5stack-tab5-k145",
      capabilities,
      voice_ready,
      storage_ready);
  wifi_client_.setDeviceInfo(
      CODEX_DESK_FIRMWARE_VERSION,
      "m5stack-tab5-k145",
      capabilities,
      voice_ready,
      storage_ready);
  ble_client_.setDeviceInfo(
      CODEX_DESK_FIRMWARE_VERSION,
      "m5stack-tab5-k145",
      capabilities,
      voice_ready,
      storage_ready);
  configureProtocol(usb_client_);
  configureProtocol(wifi_client_);
  configureProtocol(ble_client_);
  connection_detail_ = paired() ? "大肥鱼在这里" : "请通过 USB 连接电脑并输入配对码";
}

bool FirmwareApp::captureWithReleasedStorage(
    DeviceProtocolClient& client,
    String& error) {
  ui_.suspendBundledStorageForCamera();
  if (!pet_store_.suspendForCamera(error)) {
    ui_.resumeBundledStorageAfterCamera();
    return false;
  }
  delay(25);

  const auto captured = camera_.captureAndQueue(client, error);
  String storage_error;
  const auto pet_store_restored =
      pet_store_.resumeAfterCamera(storage_error);
  const auto bundled_storage_restored =
      ui_.resumeBundledStorageAfterCamera();
  if (!pet_store_restored || !bundled_storage_restored) {
    if (!storage_error.isEmpty()) {
      if (!error.isEmpty()) error += "；";
      error += storage_error;
    }
    if (!bundled_storage_restored) {
      if (!error.isEmpty()) error += "；";
      error += "内置主题存储恢复失败";
    }
    log_e("%s", error.c_str());
  }
  return captured;
}

void FirmwareApp::loop() {
  const auto now_ms = static_cast<std::uint64_t>(millis());
  setLoopStage(LoopStage::Input);
  M5.update();
  setLoopStage(LoopStage::Usb);
  usb_client_.poll(now_ms);
  setLoopStage(LoopStage::Wifi);
  wifi_client_.poll(now_ms);
  setLoopStage(LoopStage::Ble);
  ble_client_.poll(now_ms);
  setLoopStage(LoopStage::Agent);
  pollStandaloneAgent();
  setLoopStage(LoopStage::Voice);
  const auto voice_was_recording = voice_.recording();
  const auto voice_was_care = voice_.mode() == "care";
  const auto voice_was_phone = voice_.mode() == "phone";
  const auto voice_was_assistant = voice_.mode() == "assistant";
  voice_.poll();
  if (voice_was_recording && !voice_.recording()) {
    audio_.setPaused(false);
    ui_.setVoiceRecording(false);
    if (standalone_agent_.enabled() && !voice_was_care && !voice_was_assistant) {
      finishStandaloneListening();
    } else {
      switch (voice_.lastStopReason()) {
      case VoiceStopReason::SpeechComplete:
      case VoiceStopReason::Manual:
        connection_detail_ = voice_was_phone
            ? "……"
            : (voice_was_assistant ? "正在整理速记" : "正在识别");
        break;
      case VoiceStopReason::NoSpeechTimeout:
        connection_detail_ = voice_was_phone ? "没有听清，再说一次。" : "已结束聆听";
        break;
      case VoiceStopReason::LinkError:
        connection_detail_ = "语音链路中断";
        break;
      case VoiceStopReason::None:
        break;
      }
      if (voice_was_care) {
        care_animation_override_ = true;
        care_animation_ = Animation::Review;
      }
    }
  }
  if (!desktop_display_.active()) {
    startPendingCareListening();
    startPendingPhoneListening();
    ui_.setSpeechPlaybackActive(
        phone_call_active_ && !voice_.recording() && audio_.busy());
  }
  if (
      care_animation_override_ &&
      care_animation_ == Animation::Waving &&
      !audio_.busy()) {
    if (pending_care_listen_) {
      care_animation_ = Animation::Waiting;
    } else {
      care_animation_override_ = false;
    }
  }
  setLoopStage(LoopStage::Camera);
  const auto camera_was_uploading = camera_.uploading();
  camera_.poll();
  if (camera_was_uploading && !camera_.uploading()) {
    ui_.setCameraBusy(false);
    connection_detail_ = camera_.lastError().isEmpty()
        ? "照片已发送，正在观察"
        : camera_.lastError();
  }
  setLoopStage(LoopStage::State);
  updateConnectionState();
  const auto standalone_wifi = WiFi.status() == WL_CONNECTED;
  ui_.setStandaloneStatus(standalone_agent_.enabled(), standalone_wifi,
      standalone_agent_.statusText(standalone_wifi, voice_.recording(), audio_.busy()));
  syncClock(now_ms);
  updateTelemetry(now_ms);
  setLoopStage(LoopStage::Desktop);
  if (
      desktop_display_.active() &&
      (desktop_client_ == nullptr || !desktop_client_->ready())) {
    String transport = desktop_client_ == nullptr
        ? "设备"
        : String(desktop_client_->transportKind());
    transport.toUpperCase();
    desktop_display_.stop();
    desktop_client_ = nullptr;
    ui_.invalidate();
    connection_detail_ = "副屏 " + transport + " 已断开";
  }
  if (pointer_client_ != nullptr && !pointer_client_->ready()) {
    pointer_client_ = nullptr;
    pointer_stream_id_ = 0;
    ui_.clearRemotePointer();
    connection_detail_ = "Mac 鼠标已断开";
  }
  if (!desktop_display_.active()) requestSelectedPet(now_ms);
  if (desktop_display_.active()) {
    if (wifi_reboot_at_ != 0 && now_ms >= wifi_reboot_at_) ESP.restart();
    delay(2);
    return;
  }
  setLoopStage(LoopStage::Ui);
  const auto action = ui_.poll(model_.snapshot(), now_ms, paired());
  handleUiAction(action);
  if (action.type == UiActionType::VoiceStart && action.value == "phone" && !phone_call_active_)
    ui_.callFailed(connection_detail_);

  const auto& snapshot = model_.snapshot();
  const auto& selected_pet_id = snapshot.selected_pet_id;
  const auto transfer_progress =
      selected_pet_id == "chibi-skadi" ? 0 : pet_store_.transferProgress();
  if (care_animation_override_) {
    auto display_snapshot = snapshot;
    display_snapshot.animation = care_animation_;
    ui_.render(
        display_snapshot, now_ms, paired(), connection_detail_, transfer_progress);
  } else {
    ui_.render(snapshot, now_ms, paired(), connection_detail_, transfer_progress);
  }
  ui_.renderRemotePointer(now_ms);
  if (wifi_reboot_at_ != 0 && now_ms >= wifi_reboot_at_) {
    ESP.restart();
  }
  delay(2);
}

void FirmwareApp::configureProtocol(DeviceProtocolClient& client) {
  client.setSnapshotHandler([this, &client](const Snapshot& snapshot) {
    if (primaryClient() == &client) handleSnapshot(snapshot);
  });
  client.setSecretHandler(
      [this, &client](const String& secret) {
        applyPairingSecret(secret, &client);
      });
  client.setEventHandler(
      [this, &client](const String& type, const JsonObjectConst payload) {
        handleProtocolEvent(client, type, payload);
      });
  client.setStateHandler(
      [this, &client](const bool connected, const String&) {
        if (connected && primaryClient() == &client) model_.beginSnapshotSession();
        if (connected || primaryClient() == nullptr) {
          connection_detail_ = connected ? "大肥鱼在这里" : "正在尝试连接。";
        }
      });
  client.setCommandHandler(
      [this, &client](
          const String& command,
          const JsonObjectConst payload,
          JsonObject result,
          String& error) {
        return handleDeviceCommand(client, command, payload, result, error);
      });
}

bool FirmwareApp::handleDeviceCommand(
    DeviceProtocolClient& client,
    const String& command,
    const JsonObjectConst payload,
    JsonObject result,
    String& error) {
  if (command == "life.inspire") {
    if (strcmp(client.transportKind(), "usb") != 0) { error = "USB_REQUIRED"; return false; }
    const String idea = payload["idea"] | "";
    using I = life::Inspiration;
    const I chosen = idea == "star" ? I::Star : idea == "whale" ? I::Whale :
                     idea == "sail" ? I::Sail : idea == "light" ? I::Beacon : I::None;
    if (!payload["after"].is<std::uint32_t>() || chosen == I::None || payload.size() != 4) {
      error = "INVALID_INSPIRATION"; return false;
    }
    result["accepted"] = ui_.inspire(payload["after"].as<std::uint32_t>(), chosen);
    return true;
  }
  if (command.startsWith("life.")) {
    if (strcmp(client.transportKind(), "usb") != 0) { error = "USB_REQUIRED"; return false; }
    if (!ui_.lifeRequest(command, payload, result)) { error = "LIFE_UNAVAILABLE"; return false; }
    return true;
  }
  if (command.startsWith("agent.")) {
    if (strcmp(client.transportKind(), "usb") != 0) { error = "USB_REQUIRED"; return false; }
    if (command == "agent.configure") {
      const auto configuration = payload["configuration"].as<JsonObjectConst>();
      if (!validStandaloneConfiguration(configuration)) { error = "INVALID_AGENT_CONFIGURATION"; return false; }
      if (standalone_agent_.busy()) { error = "AGENT_BUSY"; return false; }
      String encoded;
      serializeJson(configuration, encoded);
      if (!config_store_.saveStandaloneAgent(encoded)) { error = "CONFIGURATION_SAVE_FAILED"; return false; }
      standalone_agent_.configure(encoded);
      standalone_agent_.describe(result);
      wifi_reboot_at_ = millis() + kWifiProvisioningRestartDelayMs;
      return true;
    }
    if (command == "agent.status") {
      standalone_agent_.describe(result);
      ui_.describeIdlePreview(result);
      return true;
    }
    if (command == "agent.cancel") { standalone_agent_.cancel(); result["accepted"] = true; return true; }
    if (command == "agent.message") {
      if (!payload["text"].is<const char*>()) { error = "INVALID_AGENT_MESSAGE"; return false; }
      const String text = payload["text"].as<const char*>();
      if (!standalone_agent_.submitText(text, standaloneDeviceContext())) { error = "AGENT_UNAVAILABLE_OR_BUSY"; return false; }
      standalone_companion_ = Companion{};
      standalone_companion_.mode = "chat";
      standalone_companion_.status = "thinking";
      standalone_companion_.prompt = text.c_str();
      model_.updateCompanionLocally(standalone_companion_);
      result["accepted"] = true;
      return true;
    }
    error = "UNSUPPORTED_COMMAND";
    return false;
  }
  if (command == "pointer.input.start") {
    const String stream_text = payload["streamId"] | "";
    std::uint64_t stream_id = 0;
    const auto* transport_kind = client.transportKind();
    const auto pointer_fps = payload["fps"] | 0;
    if (
        (strcmp(transport_kind, "usb") != 0 &&
         strcmp(transport_kind, "wifi") != 0 &&
         strcmp(transport_kind, "ble") != 0) ||
        !parseDesktopStreamId(stream_text, stream_id) ||
        !payload["width"].is<int>() || payload["width"].as<int>() != 1280 ||
        !payload["height"].is<int>() || payload["height"].as<int>() != 720 ||
        !payload["fps"].is<int>() || pointer_fps < 15 || pointer_fps > 60 ||
        (strcmp(transport_kind, "ble") == 0 && pointer_fps != 15)) {
      error = "INVALID_POINTER_INPUT";
      return false;
    }
    if (desktop_display_.active()) {
      error = "DISPLAY_ALREADY_ACTIVE";
      return false;
    }
    if (
        pointer_client_ != nullptr &&
        (pointer_client_ != &client || pointer_stream_id_ != stream_id)) {
      error = "POINTER_ALREADY_ACTIVE";
      return false;
    }
    pointer_client_ = &client;
    pointer_stream_id_ = stream_id;
    ui_.clearRemotePointer();
    result["streamId"] = stream_text;
    result["width"] = 1280;
    result["height"] = 720;
    result["fps"] = pointer_fps;
    connection_detail_ = "Mac 鼠标已连接";
    return true;
  }
  if (command == "pointer.input.stop") {
    const String stream_text = payload["streamId"] | "";
    std::uint64_t stream_id = 0;
    if (!parseDesktopStreamId(stream_text, stream_id)) {
      error = "INVALID_POINTER_INPUT";
      return false;
    }
    if (
        pointer_client_ != nullptr &&
        (pointer_client_ != &client || pointer_stream_id_ != stream_id)) {
      error = "POINTER_STREAM_MISMATCH";
      return false;
    }
    const auto was_active = pointer_client_ != nullptr;
    pointer_client_ = nullptr;
    pointer_stream_id_ = 0;
    ui_.clearRemotePointer();
    result["streamId"] = stream_text;
    result["stopped"] = was_active;
    connection_detail_ = "大肥鱼在这里";
    return true;
  }
  if (command == "display.stream.start") {
    const String stream_text = payload["streamId"] | "";
    std::uint64_t stream_id = 0;
    if (
        (strcmp(client.transportKind(), "usb") != 0 &&
         strcmp(client.transportKind(), "wifi") != 0) ||
        (strcmp(client.transportKind(), "usb") == 0 &&
         !usb_transport_.binaryReady()) ||
        !parseDesktopStreamId(stream_text, stream_id) ||
        String(payload["codec"] | "") != "jpeg" ||
        !payload["width"].is<int>() ||
        payload["width"].as<int>() != DeviceDesktopDisplay::kWidth ||
        !payload["height"].is<int>() ||
        payload["height"].as<int>() != DeviceDesktopDisplay::kHeight ||
        !payload["fps"].is<int>() ||
        payload["fps"].as<int>() < 5 ||
        payload["fps"].as<int>() > 30) {
      error = "INVALID_DISPLAY_STREAM";
      return false;
    }
    if (pointer_client_ != nullptr) {
      error = "POINTER_ALREADY_ACTIVE";
      return false;
    }
    if (desktop_display_.active()) {
      if (
          desktop_display_.streamId() != stream_id ||
          desktop_client_ != &client) {
        error = "DISPLAY_ALREADY_ACTIVE";
        return false;
      }
    } else {
      if (
          voice_.recording() ||
          audio_.busy() ||
          camera_.uploading() ||
          pet_store_.transferActive() ||
          phone_call_active_ ||
          pending_care_listen_ ||
          pending_phone_listen_) {
        error = "DEVICE_MEDIA_BUSY";
        return false;
      }
      if (!desktop_display_.begin(stream_id, error)) return false;
      desktop_client_ = &client;
    }
    result["streamId"] = stream_text;
    result["width"] = DeviceDesktopDisplay::kWidth;
    result["height"] = DeviceDesktopDisplay::kHeight;
    result["fps"] = payload["fps"].as<int>();
    connection_detail_ = "Mac 副屏已连接";
    return true;
  }
  if (command == "display.stream.stop") {
    const String stream_text = payload["streamId"] | "";
    std::uint64_t stream_id = 0;
    if (!parseDesktopStreamId(stream_text, stream_id)) {
      error = "INVALID_DISPLAY_STREAM";
      return false;
    }
    if (
        desktop_display_.active() &&
        (desktop_display_.streamId() != stream_id || desktop_client_ != &client)) {
      error = "DISPLAY_STREAM_MISMATCH";
      return false;
    }
    const auto was_active = desktop_display_.active();
    desktop_display_.stop();
    desktop_client_ = nullptr;
    ui_.invalidate();
    connection_detail_ = "已返回桌面伙伴";
    result["streamId"] = stream_text;
    result["stopped"] = was_active;
    return true;
  }
  if (
      command == "device.brightness.set" ||
      command == "device.volume.set") {
    if (!payload["value"].is<int>()) {
      error = "INVALID_DEVICE_VALUE";
      return false;
    }
    const auto value = payload["value"].as<int>();
    if (value < 0 || value > 100) {
      error = "INVALID_DEVICE_VALUE";
      return false;
    }
    const auto to_percent = [](const std::uint8_t raw) {
      return static_cast<int>(
          (static_cast<std::uint16_t>(raw) * 100U + 127U) / 255U);
    };
    const auto to_raw = [](const int percent) {
      return static_cast<std::uint8_t>(
          (static_cast<std::uint16_t>(percent) * 255U + 50U) / 100U);
    };
    if (command == "device.brightness.set") {
      result["previousValue"] = to_percent(M5.Display.getBrightness());
      M5.Display.setBrightness(to_raw(value));
      connection_detail_ = "屏幕亮度已调整";
    } else {
      result["previousValue"] = to_percent(M5.Speaker.getVolume());
      M5.Speaker.setVolume(to_raw(value));
      connection_detail_ = "设备音量已调整";
    }
    result["value"] = value;
    return true;
  }
  if (command == "camera.capture") {
    const String reason = payload["reason"] | "";
    if (
        reason != "scheduled" &&
        reason != "follow-up" &&
        reason != "manual") {
      error = "INVALID_CAPTURE_REASON";
      return false;
    }
    if (
        strcmp(client.transportKind(), "usb") != 0 &&
        strcmp(client.transportKind(), "wifi") != 0) {
      error = "HIGH_BANDWIDTH_TRANSPORT_REQUIRED";
      return false;
    }
    if (voice_.recording()) {
      error = "VOICE_BUSY";
      return false;
    }
    if (desktop_display_.active()) {
      error = "DISPLAY_ACTIVE";
      return false;
    }
    if (camera_.uploading()) {
      error = "CAMERA_BUSY";
      return false;
    }
    if (pet_store_.transferActive()) {
      error = "RESOURCE_TRANSFER_BUSY";
      return false;
    }
    connection_detail_ = "正在主动观察";
    if (!captureWithReleasedStorage(client, error)) {
      ui_.setCameraBusy(false);
      return false;
    }
    care_animation_override_ = true;
    care_animation_ = Animation::Review;
    ui_.setCameraBusy(true);
    connection_detail_ = "照片正在加密发送";
    result["captureId"] = camera_.captureId();
    return true;
  }
  if (command != "wifi.provision") {
    error = "UNSUPPORTED_COMMAND";
    return false;
  }
  if (strcmp(client.transportKind(), "usb") != 0) {
    error = "USB_REQUIRED";
    return false;
  }
  if (
      !payload["ssid"].is<const char*>() ||
      !payload["password"].is<const char*>() ||
      !payload["bridgeHost"].is<const char*>() ||
      !payload["bridgePort"].is<std::uint16_t>()) {
    error = "INVALID_WIFI_CONFIGURATION";
    return false;
  }
  const String ssid = payload["ssid"].as<const char*>();
  const String password = payload["password"].as<const char*>();
  const String bridge_host = payload["bridgeHost"].as<const char*>();
  const auto bridge_port = payload["bridgePort"].as<std::uint16_t>();
  const auto has_control_character = [](const String& value) {
    for (std::size_t index = 0; index < value.length(); ++index) {
      const auto character = static_cast<std::uint8_t>(value[index]);
      if (character < 0x20U || character == 0x7fU) return true;
    }
    return false;
  };
  if (
      ssid.isEmpty() || ssid.length() > 32 || password.length() > 64 ||
      bridge_host.isEmpty() || bridge_host.length() > 253 || bridge_port == 0 ||
      has_control_character(ssid) || has_control_character(password) ||
      bridge_host[0] == '.' || bridge_host[0] == '-' ||
      bridge_host[bridge_host.length() - 1] == '.' ||
      bridge_host[bridge_host.length() - 1] == '-') {
    error = "INVALID_WIFI_CONFIGURATION";
    return false;
  }
  for (std::size_t index = 0; index < bridge_host.length(); ++index) {
    const auto character = bridge_host[index];
    if (!(
            isAlphaNumeric(character) || character == '.' ||
            character == '-')) {
      error = "INVALID_WIFI_CONFIGURATION";
      return false;
    }
  }
  if (!config_store_.saveNetwork(ssid, password, bridge_host, bridge_port)) {
    error = "CONFIGURATION_SAVE_FAILED";
    return false;
  }
  connection_detail_ = "Wi-Fi配置已保存，正在重启";
  wifi_reboot_at_ = static_cast<std::uint64_t>(millis()) +
      kWifiProvisioningRestartDelayMs;
  return true;
}

void FirmwareApp::handleDesktopFrame(
    DeviceProtocolClient& client,
    const std::uint8_t* frame,
    const std::size_t frame_bytes) {
  if (
      !desktop_display_.active() ||
      desktop_client_ != &client ||
      !client.ready()) return;
  String error;
  if (!desktop_display_.acceptFrame(
          client, frame, frame_bytes, error)) {
    log_e("desktop frame rejected: %s", error.c_str());
    client.reportDesktopFrameRejected(error, millis());
    return;
  }
  client.noteDesktopFrameAccepted(
      millis(), desktop_display_.lastFrameId());
}

void FirmwareApp::handleSnapshot(const Snapshot& snapshot) {
  auto display_snapshot = snapshot;
  if (standalone_agent_.enabled()) {
    display_snapshot.companion = standalone_companion_;
    display_snapshot.approval = {};
    display_snapshot.assistant.event = {};
  }
  if (have_local_telemetry_) {
    display_snapshot.telemetry = local_telemetry_;
  }
  if (!model_.applySnapshot(display_snapshot)) return;
  // A paired Bridge can seed a cold RTC even on a board without Wi-Fi.
  const auto seconds = snapshot.clock.unix_ms / 1000;
  if (!rtc_synced_ && seconds > 1'700'000'000 && seconds < 4'102'444'800ULL) {
    const auto utc = static_cast<std::time_t>(seconds);
    timeval tv{utc, 0};
    settimeofday(&tv, nullptr);
    std::tm date{};
    gmtime_r(&utc, &date);
    if (M5.Rtc.isEnabled()) M5.Rtc.setDateTime(&date);
    rtc_synced_ = true;
  }
  requested_pet_ = "";
  pet_request_not_before_ = millis() + kPetRequestSettlingMs;
}

void FirmwareApp::handleProtocolEvent(
    DeviceProtocolClient& client,
    const String& type,
    const JsonObjectConst payload) {
  if (type == "pointer.input") {
    const String stream_text = payload["streamId"] | "";
    std::uint64_t stream_id = 0;
    if (
        pointer_client_ != &client ||
        pointer_stream_id_ == 0 ||
        !client.ready() ||
        !parseDesktopStreamId(stream_text, stream_id) ||
        stream_id != pointer_stream_id_ ||
        !payload["x"].is<int>() || payload["x"].as<int>() < 0 ||
        payload["x"].as<int>() >= 1280 ||
        !payload["y"].is<int>() || payload["y"].as<int>() < 0 ||
        payload["y"].as<int>() >= 720 ||
        !payload["buttons"].is<int>() || payload["buttons"].as<int>() < 0 ||
        payload["buttons"].as<int>() > 1 ||
        (payload["scroll"].is<int>() &&
         (payload["scroll"].as<int>() < -32 || payload["scroll"].as<int>() > 32)) ||
        !payload["inside"].is<bool>() ||
        (!payload["inside"].as<bool>() &&
         (payload["buttons"].as<int>() != 0 || (payload["scroll"] | 0) != 0))) {
      return;
    }
    ui_.acceptRemotePointer(
        {static_cast<std::int16_t>(payload["x"].as<int>()),
         static_cast<std::int16_t>(payload["y"].as<int>())},
        payload["buttons"].as<int>() == 1,
        payload["inside"].as<bool>(),
        static_cast<std::int8_t>(payload["scroll"] | 0),
        millis());
    return;
  }
  const String event = payload["event"] | "";
  if (event == "clipboard.thumbnail.begin") {
    String error;
    if (!ui_.beginClipboardThumbnail(
            payload["clipboardId"] | "",
            payload["sha256"] | "",
            payload["totalBytes"].as<std::size_t>(),
            payload["width"].as<std::uint16_t>(),
            payload["height"].as<std::uint16_t>(),
            error)) {
      connection_detail_ = "TieZ 图片同步失败";
    }
    return;
  }
  if (event == "clipboard.thumbnail.chunk") {
    static std::array<std::uint8_t, 2'048> decoded{};
    const String encoded = payload["data"] | "";
    std::size_t decoded_bytes = 0;
    String error;
    if (
        encoded.isEmpty() || encoded.length() > 2'736 ||
        mbedtls_base64_decode(
            decoded.data(),
            decoded.size(),
            &decoded_bytes,
            reinterpret_cast<const std::uint8_t*>(encoded.c_str()),
            encoded.length()) != 0 ||
        !ui_.acceptClipboardThumbnailChunk(
            payload["clipboardId"] | "",
            payload["sha256"] | "",
            payload["offset"].as<std::size_t>(),
            decoded.data(),
            decoded_bytes,
            error)) {
      connection_detail_ = "TieZ 图片分块无效";
    }
    return;
  }
  if (event == "clipboard.thumbnail.end") {
    String error;
    if (!ui_.commitClipboardThumbnail(
            payload["clipboardId"] | "",
            payload["sha256"] | "",
            error)) {
      connection_detail_ = "TieZ 图片校验失败";
    }
    return;
  }
  if (type.startsWith("resource.")) {
    if (type == "resource.current") {
      requested_pet_ = "";
      return;
    }
    if (type == "resource.requires-high-bandwidth") {
      connection_detail_ = "Pet同步需要USB或Wi-Fi";
      return;
    }
    String error;
    if (!pet_store_.handleMessage(type, payload, error)) {
      connection_detail_ = "Pet同步失败: " + error;
      return;
    }
    if (type == "resource.commit") {
      requested_pet_ = "";
      connection_detail_ = "Pet已安装";
      audio_.enqueue(AudioCue::PetInstalled);
    }
    return;
  }
  if (event == "resource.error") {
    connection_detail_ = String("Pet同步失败: ") + (payload["error"] | "unknown");
  } else if (event == "voice.reply") {
    const String reply = payload["text"] | "没有听清，请再说一次";
    const auto ok = payload["ok"] | false;
    const auto continue_listening = payload["continueListening"] | false;
    const auto requested_seconds = payload["autoListenSeconds"] | 20;
    connection_detail_ = reply;
    const auto remote_audio = payload["remoteAudio"] | false;
    const auto audio_id = payload["audioId"] | 0;
    const auto speaking = ok && remote_audio && audio_id > 0
        ? audio_.beginRemoteSpeech(static_cast<std::uint32_t>(audio_id))
        : ok && !reply.isEmpty() && audio_.enqueuePhrase(reply);
    if (ok && remote_audio && !speaking && !reply.isEmpty()) {
      audio_.enqueuePhrase(reply);
    }
    if (phone_call_active_ && continue_listening && ok) {
      pending_phone_listen_ = true;
      pending_phone_client_ = &client;
      pending_phone_listen_seconds_ = static_cast<std::uint8_t>(
          std::clamp(requested_seconds, 5, 60));
    } else if (phone_call_active_ && (!ok || !continue_listening)) {
      pending_phone_listen_ = false;
      pending_phone_client_ = nullptr;
      phone_call_active_ = false;
      ui_.setPhoneCallActive(false);
    }
  } else if (event == "voice.audio.chunk") {
    std::uint32_t audio_id = 0;
    std::size_t sample_count = 0;
    if (
        !decodeRemoteSpeechChunk(
            payload,
            audio_id,
            remote_speech_samples_,
            sample_count) ||
        !audio_.enqueueRemoteSpeech(
            audio_id,
            remote_speech_samples_.data(),
            sample_count)) {
      connection_detail_ = "语音数据暂时不完整。";
    }
  } else if (event == "voice.audio.end") {
    if (!payload["audioId"].is<std::uint32_t>() ||
        !audio_.finishRemoteSpeech(payload["audioId"].as<std::uint32_t>())) {
      connection_detail_ = "语音播放已结束。";
    }
  } else if (event == "voice.command.queued") {
    connection_detail_ = "收到一条需要确认的请求。";
  } else if (event == "care.reply") {
    pending_care_listen_ = false;
    pending_care_client_ = nullptr;
    const String reply = payload["text"] | "";
    const String source = payload["source"] | "voice";
    if (!(payload["ok"] | false)) {
      connection_detail_ = reply.isEmpty() ? "关怀对话失败" : reply;
      care_animation_override_ = false;
      return;
    }
    const auto speaking = !reply.isEmpty() && audio_.enqueuePhrase(reply);
    const auto continue_listening = payload["continueListening"] | false;
    const auto requested_seconds = payload["autoListenSeconds"] | 20;
    if (continue_listening) {
      pending_care_listen_ = true;
      pending_care_client_ = &client;
      pending_care_listen_seconds_ = static_cast<std::uint8_t>(
          std::clamp(requested_seconds, 5, 60));
    }
    if (speaking) {
      connection_detail_ = reply;
      care_animation_override_ = true;
      care_animation_ = Animation::Waving;
    } else if (continue_listening) {
      connection_detail_ = "准备聆听";
      care_animation_override_ = true;
      care_animation_ = Animation::Waiting;
    } else {
      connection_detail_ =
          source == "observation" ? "观察完成" : "对话结束";
      care_animation_override_ = false;
    }
  } else if (event == "care.stop") {
    pending_care_listen_ = false;
    pending_care_client_ = nullptr;
    audio_.cancel();
    if (voice_.recording() && voice_.mode() == "care") voice_.stop();
    audio_.setPaused(false);
    ui_.setVoiceRecording(false);
    care_animation_override_ = false;
    connection_detail_ = "关怀对话已停止";
  } else if (event == "vision.reply") {
    const String reply = payload["text"] | "照片分析失败";
    const auto silent = payload["silent"] | false;
    connection_detail_ = silent ? "观察完成" : reply;
    if ((payload["ok"] | false) && !silent && !reply.isEmpty()) {
      audio_.enqueuePhrase(reply);
    }
  }
}

void FirmwareApp::startPendingCareListening() {
  if (
      !pending_care_listen_ ||
      phone_call_active_ ||
      audio_.busy() ||
      voice_.recording() ||
      camera_.uploading() ||
      pet_store_.transferActive()) {
    return;
  }
  auto* client = pending_care_client_;
  pending_care_listen_ = false;
  pending_care_client_ = nullptr;
  if (
      client == nullptr ||
      !client->ready() ||
      (strcmp(client->transportKind(), "usb") != 0 &&
       strcmp(client->transportKind(), "wifi") != 0)) {
    connection_detail_ = "自动聆听需要 USB 或 Wi-Fi";
    return;
  }
  audio_.setPaused(true);
  if (voice_.start(
          *client,
          "care",
          true,
          pending_care_listen_seconds_)) {
    ui_.setVoiceRecording(true, "care");
    care_animation_override_ = true;
    care_animation_ = Animation::Waiting;
    connection_detail_ = "正在听";
    return;
  }
  audio_.setPaused(false);
  connection_detail_ = "麦克风启动失败";
}

void FirmwareApp::startPendingPhoneListening() {
  if (
      !phone_call_active_ ||
      !pending_phone_listen_ ||
      audio_.busy() ||
      voice_.recording() ||
      camera_.uploading() ||
      pet_store_.transferActive()) {
    return;
  }
  auto* client = pending_phone_client_;
  pending_phone_listen_ = false;
  pending_phone_client_ = nullptr;
  if (
      client == nullptr ||
      !client->ready() ||
      (strcmp(client->transportKind(), "usb") != 0 &&
       strcmp(client->transportKind(), "wifi") != 0)) {
    phone_call_active_ = false;
    ui_.setPhoneCallActive(false);
    connection_detail_ = "通话连接已断开。";
    return;
  }
  audio_.setPaused(true);
  if (voice_.start(
          *client,
          "phone",
          true,
          pending_phone_listen_seconds_, ui_.resident())) {
    ui_.setVoiceRecording(true, "phone");
    connection_detail_ = "我在听，你慢慢说。";
    return;
  }
  audio_.setPaused(false);
  phone_call_active_ = false;
  ui_.setPhoneCallActive(false);
  connection_detail_ = "麦克风启动失败。";
}

void FirmwareApp::endPhoneCall() {
  if (standalone_agent_.enabled()) standalone_agent_.cancel();
  standalone_listen_pending_ = false;
  pending_phone_listen_ = false;
  pending_phone_client_ = nullptr;
  if (voice_.recording() && voice_.mode() == "phone") {
    voice_.cancel();
  } else {
    auto* client = primaryClient();
    if (client != nullptr) client->sendVoiceStop(true);
  }
  audio_.cancel();
  audio_.setPaused(false);
  ui_.setSpeechPlaybackActive(false);
  ui_.setVoiceRecording(false);
  phone_call_active_ = false;
  ui_.setPhoneCallActive(false);
  care_animation_override_ = false;
  connection_detail_ = "通话已结束。";
}

void FirmwareApp::handleUiAction(const UiAction& action) {
  auto* client = primaryClient();
  switch (action.type) {
    case UiActionType::PreviousPet:
      selectPetOffset(-1);
      break;
    case UiActionType::NextPet:
      selectPetOffset(1);
      break;
    case UiActionType::AcceptApproval:
      if (client != nullptr &&
          model_.snapshot().companion.awaitingConfirmation()) {
        client->sendCompanionDecision(
            model_.snapshot().companion.request_id.c_str(),
            true);
      } else if (client != nullptr &&
          model_.snapshot().approval.present &&
          model_.snapshot().approval.safe_to_approve) {
        client->sendApprovalDecision(model_.snapshot().approval.request_id.c_str(), true);
      }
      break;
    case UiActionType::DeclineApproval:
      if (client != nullptr &&
          model_.snapshot().companion.awaitingConfirmation()) {
        client->sendCompanionDecision(
            model_.snapshot().companion.request_id.c_str(),
            false);
      } else if (client != nullptr && model_.snapshot().approval.present) {
        client->sendApprovalDecision(model_.snapshot().approval.request_id.c_str(), false);
      }
      break;
    case UiActionType::VoiceStart:
      pending_care_listen_ = false;
      pending_care_client_ = nullptr;
      pending_phone_listen_ = false;
      pending_phone_client_ = nullptr;
      if (standalone_agent_.enabled() && (action.value == "phone" || action.value == "chat")) {
        startStandaloneListening(action.value == "phone");
        break;
      }
      if (client == nullptr) {
        connection_detail_ = "语音需要连接电脑";
      } else if (camera_.uploading()) {
        connection_detail_ = "请等待照片发送完成";
      } else if (
          primaryTransport() == TransportKind::Ble) {
        connection_detail_ = "语音需要 USB 或 Wi-Fi";
      } else {
        audio_.setPaused(true);
        const auto phone_mode = action.value == "phone";
        if (voice_.start(
                *client,
                action.value,
                phone_mode,
                phone_mode ? 20 : 60, phone_mode ? ui_.resident() : nullptr)) {
          ui_.setVoiceRecording(true, action.value);
          phone_call_active_ = phone_mode;
          ui_.setPhoneCallActive(phone_call_active_);
          connection_detail_ = phone_mode ? "我在听，你慢慢说。" : "正在听";
        } else {
          audio_.setPaused(false);
          phone_call_active_ = false;
          ui_.setPhoneCallActive(false);
          connection_detail_ = "麦克风启动失败";
        }
      }
      break;
    case UiActionType::VoiceStop:
      if (voice_.mode() == "phone") {
        endPhoneCall();
        break;
      }
      if (standalone_agent_.enabled() && voice_.recording() && voice_.mode() == "chat") {
        voice_.stop();
        finishStandaloneListening();
        break;
      }
      if (voice_.stop()) {
        connection_detail_ = action.value == "assistant"
            ? "正在整理速记"
            : "正在识别";
      }
      audio_.setPaused(false);
      ui_.setVoiceRecording(false);
      break;
    case UiActionType::VoiceEndCall:
      endPhoneCall();
      break;
    case UiActionType::CameraCapture:
      if (client == nullptr) {
        connection_detail_ = "拍照需要连接电脑";
      } else if (voice_.recording() || phone_call_active_) {
        connection_detail_ = "请先挂断通话。";
      } else if (camera_.uploading()) {
        connection_detail_ = "照片仍在发送";
      } else {
        String error;
        connection_detail_ = "正在拍照";
        if (captureWithReleasedStorage(*client, error)) {
          ui_.setCameraBusy(true);
          connection_detail_ = "照片正在加密发送";
        } else {
          ui_.setCameraBusy(false);
          connection_detail_ = error;
        }
      }
      break;
    case UiActionType::FocusStart:
      if (client != nullptr && client->sendFocusAction("start", action.value)) {
        if (!action.option.isEmpty()) client->sendEventDismiss(action.option);
        connection_detail_ = "专注已开始";
      } else {
        connection_detail_ = "无法开始专注";
      }
      break;
    case UiActionType::FocusPause:
      connection_detail_ = client != nullptr && client->sendFocusAction("pause")
          ? "专注已暂停"
          : "无法暂停专注";
      break;
    case UiActionType::FocusResume:
      connection_detail_ = client != nullptr && client->sendFocusAction("resume")
          ? "继续专注"
          : "无法继续专注";
      break;
    case UiActionType::FocusStop:
      connection_detail_ = client != nullptr && client->sendFocusAction("stop")
          ? "专注已结束"
          : "无法结束专注";
      break;
    case UiActionType::FocusSkip:
      connection_detail_ = client != nullptr && client->sendFocusAction("skip")
          ? "已切换专注阶段"
          : "无法切换专注阶段";
      break;
    case UiActionType::ReminderComplete:
      connection_detail_ = client != nullptr &&
              client->sendReminderAction("complete", action.value)
          ? "提醒已完成"
          : "无法完成提醒";
      break;
    case UiActionType::ReminderSnooze:
      connection_detail_ = client != nullptr &&
              client->sendReminderAction("snooze", action.value, action.option)
          ? "提醒已稍后"
          : "无法推迟提醒";
      break;
    case UiActionType::ReminderDismiss:
      connection_detail_ = client != nullptr &&
              client->sendReminderAction("dismiss", action.value)
          ? "提醒已忽略"
          : "无法忽略提醒";
      break;
    case UiActionType::SceneRun:
      connection_detail_ = client != nullptr && client->sendSceneRun(action.value)
          ? "场景正在执行"
          : "无法执行场景";
      break;
    case UiActionType::MediaControl:
      connection_detail_ = client != nullptr && client->sendMediaControl(action.value)
          ? "已发送媒体控制"
          : "无法控制 Mac 播放";
      break;
    case UiActionType::ClipboardCopy:
      connection_detail_ = client != nullptr && client->sendClipboardCopy(action.value)
          ? "已复制回 Mac"
          : "剪贴板内容已过期";
      break;
    case UiActionType::EventDismiss:
      connection_detail_ = client != nullptr && client->sendEventDismiss(action.value)
          ? "消息已关闭"
          : "无法关闭消息";
      break;
    case UiActionType::Navigate:
      break;
    case UiActionType::SubmitPairingCode:
      usb_client_.setPairingCode(action.value);
      wifi_client_.setPairingCode(action.value);
      ble_client_.setPairingCode(action.value);
      connection_detail_ = "正在验证配对码";
      break;
    case UiActionType::None:
      break;
  }
}

void FirmwareApp::updateTelemetry(const std::uint64_t now_ms) {
  if (last_telemetry_at_ != 0 && now_ms - last_telemetry_at_ < kTelemetryIntervalMs) return;
  last_telemetry_at_ = now_ms;
  const auto raw_level = M5.Power.getBatteryLevel();
  Telemetry telemetry;
  telemetry.battery_percent = static_cast<std::uint8_t>(std::clamp(raw_level, 0L, 100L));
  telemetry.charging = M5.Power.isCharging();
  telemetry.wifi_rssi = wifi_transport_.rssi();
  telemetry.transport = primaryTransport();
  local_telemetry_ = telemetry;
  have_local_telemetry_ = true;
  model_.updateTelemetryLocally(telemetry);
  if (auto* client = primaryClient(); client != nullptr) {
    client->sendTelemetry(
        telemetry.battery_percent,
        telemetry.charging,
        telemetry.wifi_rssi,
        temperatureRead());
  }
}

void FirmwareApp::syncClock(const std::uint64_t now_ms) {
  if (WiFi.status() != WL_CONNECTED || rtc_synced_) return;
  if (!ntp_started_) {
    configTzTime("CST-8", "ntp.aliyun.com", "pool.ntp.org", "time.cloudflare.com");
    ntp_started_ = true;
  }
  if (last_clock_check_at_ != 0 && now_ms - last_clock_check_at_ < 5'000) return;
  last_clock_check_at_ = now_ms;
  const auto now = std::time(nullptr);
  if (now < 1'700'000'000) return;
  if (M5.Rtc.isEnabled()) M5.Rtc.setDateTime(gmtime(&now));
  rtc_synced_ = true;
}

void FirmwareApp::requestSelectedPet(const std::uint64_t now_ms) {
  const String pet_id(model_.snapshot().selected_pet_id.c_str());
  if (
      pet_id.isEmpty() ||
      pet_id == "codex-core" ||
      pet_id == "chibi-skadi" ||
      !pet_store_.available()) {
    return;
  }
  auto* client = primaryClient();
  if (client == nullptr) return;
  if (now_ms < pet_request_not_before_) return;
  if (requested_pet_ == pet_id && now_ms - requested_at_ < kResourceRetryMs) return;
  const auto installed = pet_store_.installedSha(pet_id);
  const auto resume = pet_store_.resumeFor(pet_id);
  if (client->requestResource(pet_id, installed, resume.sha256, resume.missing_ranges)) {
    requested_pet_ = pet_id;
    requested_at_ = now_ms;
    connection_detail_ = "正在同步Pet";
  }
}

void FirmwareApp::selectPetOffset(const int offset) {
  const auto& snapshot = model_.snapshot();
  if (snapshot.pets.size() < 2) return;
  const auto iterator = std::find_if(
      snapshot.pets.begin(), snapshot.pets.end(),
      [&snapshot](const PetSummary& pet) { return pet.id == snapshot.selected_pet_id; });
  auto index = iterator == snapshot.pets.end()
      ? 0
      : static_cast<int>(std::distance(snapshot.pets.begin(), iterator));
  index = (index + offset + static_cast<int>(snapshot.pets.size())) %
      static_cast<int>(snapshot.pets.size());
  const auto& next = snapshot.pets[index];
  model_.selectPetLocally(next.id);
  requested_pet_ = "";
  if (auto* client = primaryClient(); client != nullptr) {
    client->sendPetSelection(next.id.c_str());
  }
  audio_.enqueue(AudioCue::PetSwitched);
}

void FirmwareApp::applyPairingSecret(
    const String& secret,
    DeviceProtocolClient* source_client) {
  if (pairing_secret_ == secret) return;
  if (!config_store_.savePairingSecret(secret)) {
    connection_detail_ = "配对凭据保存失败";
    return;
  }
  pairing_secret_ = secret;
  if (source_client != &usb_client_) usb_client_.setPairingSecret(secret);
  if (source_client != &wifi_client_) wifi_client_.setPairingSecret(secret);
  if (source_client != &ble_client_) ble_client_.setPairingSecret(secret);
  connection_detail_ = "配对成功";
}

void FirmwareApp::updateConnectionState() {
  if (primaryClient() == nullptr) {
    model_.markOffline();
    if (phone_call_active_ && !standalone_agent_.enabled()) endPhoneCall();
  }
}

DeviceProtocolClient* FirmwareApp::primaryClient() {
  if (usb_client_.ready()) return &usb_client_;
  if (wifi_client_.ready()) return &wifi_client_;
  if (ble_client_.ready()) return &ble_client_;
  return nullptr;
}

String FirmwareApp::standaloneDeviceContext() const {
  JsonDocument context(&agentJsonAllocator());
  context["board"] = "M5Stack Tab5 ESP32-P4";
  context["batteryPercent"] = M5.Power.getBatteryLevel();
  context["wifiConnected"] = WiFi.status() == WL_CONNECTED;
  context["brightness"] = (M5.Display.getBrightness() * 100U + 127U) / 255U;
  context["volume"] = (M5.Speaker.getVolume() * 100U + 127U) / 255U;
  if (const auto* resident = ui_.resident()) {
    context["pet"] = "大肥鱼";
    writeLifeContext(context.as<JsonObject>(), *resident);
  } else context["pet"] = model_.snapshot().selected_pet_id;
  context["unixTime"] = time(nullptr);
  String encoded;
  serializeJson(context, encoded);
  return encoded;
}

std::string FirmwareApp::executeStandaloneTool(const AgentTool& tool) {
  JsonDocument result(&agentJsonAllocator());
  result["ok"] = true;
  if (tool.name == "get_device_state") return standaloneDeviceContext().c_str();
  if (tool.name == "set_brightness" || tool.name == "set_volume") {
    if (tool.value < 0 || tool.value > 100) return R"({"ok":false,"error":"INVALID_VALUE"})";
    const auto raw = static_cast<std::uint8_t>((tool.value * 255U + 50U) / 100U);
    if (tool.name == "set_brightness") M5.Display.setBrightness(raw);
    else M5.Speaker.setVolume(raw);
    result["value"] = ((tool.name == "set_brightness" ? M5.Display.getBrightness() : M5.Speaker.getVolume()) * 100U + 127U) / 255U;
  } else if (tool.name == "next_pet" && (tool.value == -1 || tool.value == 1)) {
    const auto before = model_.snapshot().selected_pet_id;
    selectPetOffset(tool.value);
    result["ok"] = before != model_.snapshot().selected_pet_id;
    result["pet"] = model_.snapshot().selected_pet_id;
  } else { result["ok"] = false; result["error"] = "UNSUPPORTED_TOOL"; }
  return agentJson(result.as<JsonVariantConst>());
}

void FirmwareApp::pollStandaloneAgent() {
  standalone_agent_.poll([this](const AgentTool& tool) { return executeStandaloneTool(tool); });
  if (standalone_listen_pending_ && phone_call_active_ && !standalone_agent_.busy() && !audio_.busy()) {
    standalone_listen_pending_ = false;
    if (!startStandaloneListening(true)) {
      phone_call_active_ = false;
      ui_.setPhoneCallActive(false);
    }
  }
  StandaloneAgentOutcome outcome;
  if (!standalone_agent_.takeOutcome(outcome)) return;
  standalone_companion_.mode = "chat";
  standalone_companion_.status = outcome.ok ? "completed" : "failed";
  standalone_companion_.prompt = outcome.text.c_str();
  standalone_companion_.reply = outcome.reply.c_str();
  standalone_companion_.error = outcome.error.c_str();
  model_.updateCompanionLocally(standalone_companion_);
  connection_detail_ = outcome.ok ? outcome.reply : String(agentErrorText(outcome.error.c_str()));
  if (outcome.ok && audio_.enqueuePhrase(outcome.reply)) {
    standalone_listen_pending_ = phone_call_active_;
  } else if (phone_call_active_) {
    phone_call_active_ = false;
    ui_.setPhoneCallActive(false);
  }
  ui_.invalidate();
}

bool FirmwareApp::startStandaloneListening(bool phone) {
  if (voice_.recording() || camera_.uploading() || desktop_display_.active() ||
      pet_store_.transferActive() || audio_.busy()) {
    connection_detail_ = "请等待当前声画操作结束";
    return false;
  }
  if (WiFi.status() != WL_CONNECTED) { connection_detail_ = "请先连接 Wi-Fi"; return false; }
  if (!audio_.voiceAvailable()) { connection_detail_ = "中文语音数据未就绪"; return false; }
  if (!standalone_agent_.beginRecording(standaloneDeviceContext())) {
    connection_detail_ = "助手忙碌或语音密钥未配置";
    phone_call_active_ = false;
    ui_.setPhoneCallActive(false);
    return false;
  }
  audio_.setPaused(true);
  const auto mode = phone ? String("phone") : String("chat");
  if (!voice_.startLocal(mode, [this](const std::int16_t* samples, std::size_t count) {
        return standalone_agent_.appendRecording(samples, count);
      })) {
    standalone_agent_.cancel();
    audio_.setPaused(false);
    connection_detail_ = "麦克风启动失败";
    phone_call_active_ = false;
    ui_.setPhoneCallActive(false);
    return false;
  }
  phone_call_active_ = phone;
  ui_.setPhoneCallActive(phone);
  ui_.setVoiceRecording(true, mode);
  standalone_companion_ = Companion{};
  standalone_companion_.mode = "chat";
  standalone_companion_.status = "listening";
  model_.updateCompanionLocally(standalone_companion_);
  connection_detail_ = "我在听，你慢慢说。";
  return true;
}

void FirmwareApp::finishStandaloneListening() {
  audio_.setPaused(false);
  ui_.setVoiceRecording(false);
  const auto heard = voice_.heardSpeech() && voice_.lastStopReason() != VoiceStopReason::LinkError;
  if (standalone_agent_.finishRecording(heard)) {
    standalone_companion_.status = "thinking";
    model_.updateCompanionLocally(standalone_companion_);
    connection_detail_ = "正在识别并思考";
  } else {
    phone_call_active_ = false;
    ui_.setPhoneCallActive(false);
    connection_detail_ = heard ? "语音提交失败，请再试一次" : "没有听到说话，已结束聆听";
  }
}

TransportKind FirmwareApp::primaryTransport() const {
  if (usb_client_.ready()) return TransportKind::Usb;
  if (wifi_client_.ready()) return TransportKind::Wifi;
  if (ble_client_.ready()) return TransportKind::Ble;
  return TransportKind::Offline;
}

bool FirmwareApp::paired() const {
  return pairing_secret_.length() == 64;
}

}  // namespace codex::firmware
