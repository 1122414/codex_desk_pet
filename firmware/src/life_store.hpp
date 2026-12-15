#pragma once

#include "codex_core/life.hpp"

namespace codex::firmware {

class LifeStore {
 public:
  void load(life::World& world, bool mounted);
  void checkpoint(life::World& world, std::uint32_t now, bool available);
  bool writable() const { return ready_ && !failed_; }
  unsigned exported() const { return exported_; }

 private:
  bool exportLatest(const life::Memory& memory);
  bool ready_ = false;
  bool failed_ = false;
  int active_ = -1;
  unsigned exported_ = 0;
  std::uint32_t last_attempt_ = 0;
  life::Memory scratch_{};
};

}  // namespace codex::firmware
