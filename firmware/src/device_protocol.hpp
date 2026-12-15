#pragma once

#include <Arduino.h>
#include <ArduinoJson.h>

#include <functional>
#include <vector>

#include "codex_core/sequence.hpp"
#include "codex_core/life.hpp"
#include "codex_core/reconnect.hpp"
#include "codex_core/resource.hpp"
#include "codex_core/types.hpp"
#include "transports/text_transport.hpp"

namespace codex::firmware {

void writeLifeContext(JsonObject home, const life::World& resident);

struct DeviceCapabilities {
  bool touch = true;
  bool speaker = true;
  bool offline_chinese_voice = true;
  bool usb = true;
  bool wifi = true;
  bool ble = false;
  bool micro_sd = true;
  bool rtc = true;
  bool camera = true;
  bool desktop_display = true;
};

struct DesktopFrameMetadata {
  std::uint64_t stream_id = 0;
  std::uint32_t frame_id = 0;
  std::uint16_t width = 0;
  std::uint16_t height = 0;
  std::uint16_t flags = 0;
};

class DeviceProtocolClient {
 public:
  using SnapshotHandler = std::function<void(const Snapshot&)>;
  using SecretHandler = std::function<void(const String&)>;
  using EventHandler = std::function<void(const String&, JsonObjectConst)>;
  using StateHandler = std::function<void(bool, const String&)>;
  using CommandHandler = std::function<bool(
      const String& command,
      JsonObjectConst payload,
      JsonObject result,
      String& error)>;

  void begin(
      TextTransport& transport,
      const String& device_id,
      const String& pairing_secret);
  void poll(std::uint64_t now_ms);
  void setPairingCode(const String& pairing_code);
  void setPairingSecret(const String& pairing_secret);
  void setDeviceInfo(
      const String& firmware_version,
      const String& board_id,
      const DeviceCapabilities& capabilities,
      bool voice_data_ready,
      bool storage_ready);
  void setSnapshotHandler(SnapshotHandler handler);
  void setSecretHandler(SecretHandler handler);
  void setEventHandler(EventHandler handler);
  void setStateHandler(StateHandler handler);
  void setCommandHandler(CommandHandler handler);

  bool ready() const;
  const char* transportKind() const;
  const String& sessionId() const;
  const String& lastSendError() const;
  bool sendPetSelection(const String& pet_id);
  bool sendApprovalDecision(const String& request_id, bool accept);
  bool sendCompanionDecision(const String& request_id, bool accept);
  bool sendVoiceStart(const String& mode, const life::World* resident);
  bool sendAssistantVoiceStart();
  bool sendVoiceAudio(
      const std::uint8_t* pcm,
      std::size_t byte_count,
      std::uint16_t samples_per_channel);
  bool sendVoiceStop(bool cancel = false, bool assistant = false);
  bool sendFocusAction(const String& action, const String& preset_id = "");
  bool sendReminderAction(
      const String& action,
      const String& reminder_id,
      const String& option = "");
  bool sendSceneRun(const String& scene_id);
  bool sendMediaControl(const String& action);
  bool sendClipboardCopy(const String& clipboard_id);
  bool sendEventDismiss(const String& event_id);
  bool sendVisionBegin(
      const String& capture_id,
      std::size_t total_bytes,
      std::uint16_t width,
      std::uint16_t height,
      const String& sha256);
  bool sendVisionChunk(
      const String& capture_id,
      std::size_t offset,
      const std::uint8_t* data,
      std::size_t byte_count);
  bool sendVisionEnd(const String& capture_id);
  bool sendTelemetry(
      std::uint8_t battery_percent,
      bool charging,
      std::int16_t wifi_rssi,
      float temperature_c);
  bool requestResource(
      const String& pet_id,
      const String& installed_sha256 = "",
      const String& resume_sha256 = "",
      const std::vector<ByteRange>& missing_ranges = {});
  bool decryptDesktopFrame(
      const std::uint8_t* frame,
      std::size_t frame_bytes,
      std::uint8_t* jpeg,
      std::size_t jpeg_capacity,
      DesktopFrameMetadata& metadata,
      std::size_t& jpeg_bytes,
      String& error) const;
  void noteDesktopFrameAccepted(
      std::uint64_t now_ms,
      std::uint32_t frame_id);
  void reportDesktopFrameRejected(
      const String& reason,
      std::uint64_t now_ms);

 private:
  struct Pending {
    String id;
    std::uint64_t sequence = 0;
    String serialized;
    std::uint8_t attempts = 1;
    std::uint64_t next_retry_at = 0;
  };

  enum class State : std::uint8_t {
    Disconnected,
    WaitingForPairingCode,
    Handshaking,
    Ready,
    Rejected,
  };

  static constexpr std::uint64_t kHeartbeatIntervalMs = 5'000;
  static constexpr std::uint64_t kConnectionTimeoutMs = 15'000;
  static constexpr std::uint64_t kHandshakeTimeoutMs = 10'000;
  static constexpr std::uint64_t kDesktopFrameHeartbeatIntervalMs = 1'000;
  static constexpr std::size_t kMaximumPending = 32;

  void onTransportMessage(const String& message);
  void startHandshake(std::uint64_t now_ms, bool reset_sequences);
  void handleHandshake(const String& type, JsonObjectConst payload);
  void handleReadyMessage(const String& type, JsonObjectConst payload);
  void handleSnapshot(JsonObjectConst payload);
  void sendAck(const String& id, std::uint64_t sequence);
  bool failSend(const char* message, std::uint8_t stage);
  void writeDiagnostics(JsonObject diagnostics) const;
  void sendError(const String& code, const String& message = "");
  bool sendEnvelope(
      const String& type,
      const std::function<void(JsonObject)>& payload_writer,
      bool reliable = true);
  bool sendCommand(
      const String& command,
      const std::function<void(JsonObject)>& args_writer);
  bool isReliableType(const String& type) const;
  bool isHandshakeType(const String& type) const;
  bool encryptPayload(
      JsonObject output,
      const String& id,
      std::uint64_t sequence,
      const String& type,
      std::uint64_t sent_at,
      const String& session_id,
      const String& plaintext) const;
  bool decryptPayload(
      JsonObjectConst input,
      const String& id,
      std::uint64_t sequence,
      const String& type,
      std::uint64_t sent_at,
      const String& session_id,
      JsonDocument& plaintext,
      String& error) const;
  String encryptionMaterial(bool outgoing) const;
  String envelopeAdditionalData(
      const String& id,
      std::uint64_t sequence,
      const String& type,
      std::uint64_t sent_at,
      const String& session_id) const;
  void acknowledge(const String& id, std::uint64_t sequence);
  void retryPending(std::uint64_t now_ms);
  void clearSession(bool reset_sequences);
  String randomId(std::size_t bytes = 16) const;
  String randomNonce() const;
  String deviceInfoMaterial() const;
  String deviceInfoHash() const;
  void writeDeviceInfo(JsonObject payload) const;
  String handshakeProof(const String& role) const;
  bool verifyProof(const String& proof, const String& role) const;
  String derivedSessionId() const;
  void notifyState(bool connected, const String& detail);

  TextTransport* transport_ = nullptr;
  String device_id_;
  String secret_;
  String pairing_code_;
  String device_nonce_;
  String bridge_nonce_;
  String session_id_;
  String firmware_version_;
  String board_id_;
  String device_info_hash_;
  String last_send_error_;
  std::uint32_t failed_sends_ = 0;
  std::uint8_t last_send_failure_ = 0;
  mutable std::int32_t last_crypto_result_ = 0;
  mutable std::uint8_t last_crypto_stage_ = 0;
  DeviceCapabilities capabilities_;
  bool voice_data_ready_ = false;
  bool storage_ready_ = false;
  State state_ = State::Disconnected;
  SequenceWindow receive_window_;
  std::uint64_t next_sequence_ = 1;
  std::uint64_t connected_at_ = 0;
  std::uint64_t last_received_at_ = 0;
  std::uint64_t last_sent_at_ = 0;
  HeartbeatAttemptGate heartbeat_attempts_;
  std::uint32_t last_desktop_frame_id_ = 0;
  std::uint64_t last_desktop_frame_error_at_ = 0;
  bool transport_was_connected_ = false;
  std::vector<Pending> pending_;
  SnapshotHandler snapshot_handler_;
  SecretHandler secret_handler_;
  EventHandler event_handler_;
  StateHandler state_handler_;
  CommandHandler command_handler_;
};

}  // namespace codex::firmware
