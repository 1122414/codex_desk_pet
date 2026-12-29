#pragma once

#include "codex_core/life.hpp"

namespace codex::firmware {

class LifeStore {
 public:
  enum class Error { None, NoCard, Folder, Damaged, Open, Write, Verify, Export, Readback, Backup };
  void load(life::World& world, bool mounted);
  void checkpoint(life::World& world, std::uint32_t now, bool available);
  bool apply(life::World& world, const life::Change& change, std::uint32_t now, bool available);
  const life::Agreement& agreement() const { return agreement_; }
  bool writable() const { return error_ == Error::None; }
  Error error() const { return error_; }
  unsigned exported() const { return exported_; }
  unsigned series() const { return series_; }
  unsigned backupGeneration() const { return backup_; }
  bool caughtUp(const life::Memory& mem) const {
    return exported_ == mem.completed && series_ == mem.journal.selections / 3;
  }
  std::uint32_t committed() const { return committed_; }

 private:
  bool backupPrevious();
  Error writeVerified(const char* path, std::size_t size);
  Error exportPicture(const life::Memory& memory, unsigned number, bool panorama);
  std::uint8_t bitmap_[54 + 3 * life::kSide * life::kSide * 3]{};
  Error error_ = Error::NoCard;
  int active_ = -1;
  unsigned exported_ = 0;
  unsigned series_ = 0;
  std::size_t legacy_bytes_ = 0;
  std::uint32_t backup_ = 0;
  std::uint32_t committed_ = 0;
  std::uint32_t last_attempt_ = 0;
  life::Memory scratch_{};
  life::Agreement agreement_{};
};

}  // namespace codex::firmware
