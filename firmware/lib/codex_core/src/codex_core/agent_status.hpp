#pragma once

#include <atomic>
#include <cstdint>
#include <string>

namespace codex {

class AgentTurnGeneration {
 public:
  std::uint32_t next() { return ++generation_; }
  std::uint32_t current() const { return generation_.load(); }
 private:
  std::atomic<std::uint32_t> generation_{1};
};

// A stale queued command may only retire its own lease, never a newer command.
class AgentToolLease {
 public:
  void publish(std::uint32_t serial) { serial_.store(serial); }
  bool claim(std::uint32_t serial) {
    if (serial == 0) return false;
    return serial_.compare_exchange_strong(serial, 0);
  }
  void retire(std::uint32_t serial) { if (serial != 0) serial_.compare_exchange_strong(serial, 0); }
  void clear() { serial_.store(0); }
 private:
  std::atomic<std::uint32_t> serial_{0};
};

enum class AgentReadiness : std::uint8_t { Disabled, Starting, NeedsKeys, NeedsWifi, Ready };

inline AgentReadiness agentReadiness(bool enabled, bool initialized, bool configured,
                                    bool speech_configured, bool wifi_connected) {
  if (!enabled) return AgentReadiness::Disabled;
  if (!initialized) return AgentReadiness::Starting;
  if (!configured || !speech_configured) return AgentReadiness::NeedsKeys;
  if (!wifi_connected) return AgentReadiness::NeedsWifi;
  return AgentReadiness::Ready;
}

inline const char* agentErrorText(const std::string& error) {
  if (error == "CANCELLED") return "通话已结束";
  if (error == "WIFI_OFFLINE") return "请连接 Wi-Fi";
  if (error == "CLOCK_NOT_READY") return "正在校准时间，请稍后重试";
  if (error == "EMPTY_OR_LONG_TRANSCRIPT" || error == "INVALID_TRANSCRIPT") return "没有听清，请再说一次";
  if (error == "SPEECH_HTTP_401" || error == "SPEECH_HTTP_403") return "语音密钥无效，请检查配置";
  if (error == "DEEPSEEK_HTTP_401" || error == "DEEPSEEK_HTTP_403") return "对话密钥无效，请检查配置";
  if (error == "SPEECH_HTTP_402" || error == "DEEPSEEK_HTTP_402") return "账户余额不足，请检查服务账户";
  if (error == "SPEECH_HTTP_429" || error == "DEEPSEEK_HTTP_429") return "请求较多，请稍后重试";
  if (error == "SPEECH_HTTP_404" || error == "DEEPSEEK_HTTP_404") return "模型不可用，请检查模型配置";
  if (error == "TOOL_TIMEOUT") return "设备操作超时，请查看实际状态";
  if (error == "TOOL_LIMIT") return "操作步骤过多，请分开说";
  if (error == "MEMORY_LIMIT" || error == "HTTP_INIT_FAILED") return "设备资源不足，请稍后重试";
  if (error == "HTTPS_FAILED" || error == "SPEECH_HTTPS_FAILED") return "网络请求失败，请检查网络和时间";
  return "暂时无法回答，请稍后重试";
}

inline const char* agentStatusText(AgentReadiness readiness, bool recording, bool speaking,
                                  bool busy, const std::string& error) {
  if (readiness == AgentReadiness::Disabled) return "独立助手已关闭";
  if (readiness == AgentReadiness::Starting) return "助手启动失败";
  if (readiness == AgentReadiness::NeedsKeys) return "待配置助手密钥";
  if (readiness == AgentReadiness::NeedsWifi) return "请连接 Wi-Fi";
  if (recording) return "通话中 · 我在听";
  if (speaking) return "通话中 · 播放回复";
  if (busy) return "正在识别或思考";
  if (!error.empty()) return agentErrorText(error);
  return "独立助手待命";
}

}  // namespace codex
