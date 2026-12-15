#pragma once

#include "codex_core/life.hpp"

namespace codex::firmware {

class LifeStore {
 public:
  enum class Error { None, NoCard, Folder, Damaged, Open, Write, Verify, Export, Readback };
  void load(life::World& world, bool mounted);
  void checkpoint(life::World& world, std::uint32_t now, bool available);
  bool writable() const { return error_ == Error::None; }
  Error error() const { return error_; }
  unsigned exported() const { return exported_; }
  std::uint32_t committed() const { return committed_; }

 private:
  Error exportPicture(const life::Picture& picture, unsigned number);
  Error error_ = Error::NoCard;
  int active_ = -1;
  unsigned exported_ = 0;
  std::uint32_t committed_ = 0;
  std::uint32_t last_attempt_ = 0;
  life::Memory scratch_{};
};

}  // namespace codex::firmware
