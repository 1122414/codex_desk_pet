#pragma once

#include <Arduino.h>
#include <atomic>
#include <functional>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>

#include "device_config.hpp"
#include "standalone_agent_core.hpp"
#include "codex_core/agent_status.hpp"

namespace codex::firmware {

struct StandaloneAgentOutcome {
  std::uint32_t generation = 0;
  bool ok = false;
  String text;
  String reply;
  String error;
};

class DeviceStandaloneAgent {
 public:
  using ToolHandler = std::function<std::string(const AgentTool&)>;
  bool begin(const String& configuration);
  bool configure(const String& configuration);
  bool enabled() const { return enabled_; }
  bool configured() const { return configured_; }
  bool busy() const { return busy_.load(); }
  AgentReadiness readiness(bool wifi_connected) const {
    return agentReadiness(enabled_, task_ != nullptr, configured_, !speech_api_key_.isEmpty(), wifi_connected);
  }
  String statusText(bool wifi_connected, bool recording, bool speaking) const {
    return agentStatusText(readiness(wifi_connected), recording, speaking, busy(), last_error_.c_str());
  }
  bool submitText(const String& text, const String& context);
  bool beginRecording(const String& context);
  bool appendRecording(const std::int16_t* samples, std::size_t count);
  bool finishRecording(bool heard_speech);
  void cancel();
  void poll(const ToolHandler& handler);
  bool takeOutcome(StandaloneAgentOutcome& outcome);
  void describe(JsonObject status) const;

 private:
  struct Job {
    std::uint32_t generation;
    String text;
    String context;
    std::uint8_t* wave = nullptr;
    std::size_t wave_bytes = 0;
    ~Job() { std::free(wave); }
  };
  struct ToolCommand {
    std::uint32_t generation = 0;
    std::uint32_t serial = 0;
    int value = 0;
    char name[65]{};
  };
  struct ToolResult { std::uint32_t serial = 0; char json[2'049]{}; };
  static void taskEntry(void* context);
  void run();
  bool post(const std::string& body, std::string& response, std::string& error,
            std::uint32_t generation);
  std::string execute(const AgentTool& tool, std::uint32_t generation);
  bool transcribe(const Job& job, String& text, std::string& error);

  QueueHandle_t jobs_ = nullptr;
  QueueHandle_t tools_ = nullptr;
  QueueHandle_t results_ = nullptr;
  QueueHandle_t outcomes_ = nullptr;
  TaskHandle_t task_ = nullptr;
  std::atomic<bool> busy_{false};
  AgentTurnGeneration generation_;
  std::uint32_t tool_serial_ = 0;
  AgentToolLease tool_lease_;
  std::uint32_t configuration_revision_ = 0;
  bool enabled_ = false;
  bool configured_ = false;
  String api_key_;
  String model_;
  String context_;
  String speech_api_key_;
  String speech_model_;
  Job* recording_job_ = nullptr;
  AgentPcmRecording recording_;
  String last_reply_;
  String last_error_;
  std::uint32_t completed_turns_ = 0;
  StandaloneAgentConversation conversation_;
};

}  // namespace codex::firmware
