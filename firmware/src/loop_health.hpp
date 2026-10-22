#pragma once

#include <cstdint>

namespace codex::firmware {

inline constexpr std::uint32_t kLoopWatchdogTimeoutMs = 15'000;

enum class LoopStage : std::uint32_t {
  Setup = 1,
  Input = 2,
  Usb = 3,
  Wifi = 4,
  Ble = 5,
  Agent = 6,
  Voice = 7,
  Camera = 8,
  State = 9,
  Desktop = 10,
  Ui = 11,
  Idle = 12,
};

void beginLoopHealth();
void startLoopWatchdog();
void setLoopStage(LoopStage stage);
// Call only after the main application loop returns, never from another task.
void completeLoopHealth();

std::uint32_t loopResetReason();
std::uint32_t loopRawResetReason();
std::uint32_t previousLoopStage();
std::uint32_t loopWatchdogState();

}  // namespace codex::firmware
