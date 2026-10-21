#pragma once

#include <array>
#include <cstddef>
#include <cstdint>

namespace codex {

class HeartbeatAttemptGate {
 public:
  bool due(std::uint64_t now, std::uint64_t last_sent, std::uint64_t interval) {
    if (now < last_sent || now - last_sent < interval) return false;
    if (attempted_ && now >= last_attempt_ && now - last_attempt_ < interval) return false;
    attempted_ = true;
    last_attempt_ = now;
    return true;
  }
  void reset() { attempted_ = false; last_attempt_ = 0; }
 private:
  bool attempted_ = false;
  std::uint64_t last_attempt_ = 0;
};

class ReconnectSchedule {
 public:
  std::uint32_t nextDelayMs();
  void reset();
  std::size_t attempt() const;

 private:
  static constexpr std::array<std::uint32_t, 6> kDelays{
      1'000, 2'000, 4'000, 8'000, 16'000, 30'000};
  std::size_t attempt_ = 0;
};

}  // namespace codex
