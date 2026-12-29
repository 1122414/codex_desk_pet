#include "life_store.hpp"

#include <SD_MMC.h>
#include <algorithm>
#include <cstdio>
#include <cstring>

#include "codex_core/resource.hpp"

namespace codex::firmware {
namespace {
constexpr const char* root = "/codex-desk/life";
constexpr const char* slots[] = {"/codex-desk/life/home-a.bin", "/codex-desk/life/home-b.bin"};

bool readSlot(int slot, life::Memory& memory, std::size_t* length = nullptr) {
  auto f = SD_MMC.open(slots[slot], FILE_READ);
  if (!f || f.isDirectory()) return false;
  const auto bytes = f.size();
  if (length) *length = bytes;
  return (bytes == sizeof(memory) || bytes == life::kLegacySize || bytes == life::kJournalSize ||
      bytes == life::kPastimesSize) &&
      f.read(reinterpret_cast<std::uint8_t*>(&memory), bytes) == bytes &&
      memory.restore(bytes);
}
}  // namespace

void LifeStore::load(life::World& world, bool mounted) {
  if (!mounted) return;
  if (!SD_MMC.exists(root) && !SD_MMC.mkdir(root)) {
    error_ = Error::Folder;
    return;
  }
  const bool first = SD_MMC.exists(slots[0]);
  const bool second = SD_MMC.exists(slots[1]);
  auto& memory = world.storage();
  std::size_t size_a = 0, size_b = 0;
  const bool a = first && readSlot(0, scratch_, &size_a);
  if (a) memory = scratch_;
  const bool b = second && readSlot(1, scratch_, &size_b);
  active_ = newestPointerSlot({a, memory.generation}, {b, scratch_.generation});
  if (active_ == 1) memory = scratch_;
  // If neither existing copy validates, do not destroy recovery evidence.
  if (active_ < 0 && (first || second)) {
    error_ = Error::Damaged;
    return;
  }
  error_ = Error::None;
  committed_ = memory.generation;
  backup_ = memory.growth.backup_generation;
  agreement_ = memory.growth.agreement;
  const auto size = active_ == 1 ? size_b : size_a;
  if (active_ >= 0 && size != sizeof(memory)) legacy_bytes_ = size;
}

bool LifeStore::backupPrevious() {
  // Save the original encoding, including its old CRC, before either slot
  // is rotated. Reuse the export buffer instead of allocating on the loop stack.
  static_assert(sizeof(bitmap_) >= sizeof(life::Memory));
  auto f = SD_MMC.open(slots[active_], FILE_READ);
  if (!f || f.size() != legacy_bytes_ || f.read(bitmap_, legacy_bytes_) != legacy_bytes_) return false;
  f.close();
  std::memcpy(&scratch_, bitmap_, legacy_bytes_);
  if (!scratch_.restore(legacy_bytes_) || scratch_.generation != committed_) return false;
  char path[56];
  snprintf(path, sizeof(path), "%s/backup-v%u-%08lx.bin", root,
           legacy_bytes_ == life::kLegacySize ? 1U : legacy_bytes_ == life::kJournalSize ? 2U : 3U,
           static_cast<unsigned long>(committed_));
  if (writeVerified(path, legacy_bytes_) != Error::None) return false;
  backup_ = committed_;
  legacy_bytes_ = 0;
  return true;
}

// External actions publish a new snapshot only after reading the exact bytes back.
// A failed write never goes into the normal dirty-checkpoint retry path.
bool LifeStore::apply(life::World& world, const life::Change& change, std::uint32_t now, bool available) {
  if (!available || !writable() || !committed_ || legacy_bytes_ || !world.prepare(scratch_, change)) return false;
  scratch_.seal();
  if (!scratch_.valid()) return false;
  const int target = active_ == 0 ? 1 : 0;
  last_attempt_ = now;
  std::memcpy(bitmap_, &scratch_, sizeof(scratch_));
  if (writeVerified(slots[target], sizeof(scratch_)) != Error::None) {
    error_ = Error::Verify;
    return false;
  }
  committed_ = scratch_.generation;
  agreement_ = scratch_.growth.agreement;
  active_ = target;
  world.committed(scratch_);
  return true;
}

void LifeStore::checkpoint(life::World& world, std::uint32_t now, bool available) {
  if (error_ == Error::NoCard || error_ == Error::Folder || error_ == Error::Damaged ||
      !available || (!world.dirty() && caughtUp(world.memory()))) return;
  if (last_attempt_ && now - last_attempt_ < (writable() ? 2'000U : 15'000U)) return;
  last_attempt_ = now;
  if (legacy_bytes_ && !backupPrevious()) {
    error_ = Error::Backup;
    return;
  }
  if (world.dirty()) {
    const int target = active_ == 0 ? 1 : 0;
    auto& mem = world.storage();
    mem.growth.backup_generation = backup_;
    mem.seal();
    auto file = SD_MMC.open(slots[target], FILE_WRITE);
    if (!file) { error_ = Error::Open; return; }
    if (file.write(reinterpret_cast<const std::uint8_t*>(&mem), sizeof(mem)) != sizeof(mem)) {
      error_ = Error::Write;
      return;
    }
    file.close();
    if (!readSlot(target, scratch_) || std::memcmp(&mem, &scratch_, sizeof(mem)) != 0) {
      error_ = Error::Verify;
      return;
    }
    committed_ = mem.generation;
    agreement_ = mem.growth.agreement;
    active_ = target;
    world.saved();
  }
  error_ = Error::None;
  const auto& mem = world.memory();
  // Repair at most one retained picture per pass. Never jump over a failed
  // export just because another painting finished before the next attempt.
  if (mem.completed > exported_) {
    if (mem.completed - exported_ > life::kAlbum) exported_ = mem.completed - life::kAlbum;
    error_ = exportPicture(mem, exported_ + 1, false);
    if (writable()) ++exported_;
  } else if (series_ < mem.journal.selections / 3) {
    const auto volumes = (mem.journal.selections + 2) / 3;
    if (volumes - series_ > life::kPicks / 3) series_ = volumes - life::kPicks / 3;
    error_ = exportPicture(mem, series_ + 1, true);
    if (writable()) ++series_;
  }
}

LifeStore::Error LifeStore::exportPicture(const life::Memory& mem, unsigned number, bool panorama) {
  // Both widths give a multiple of four bytes per row, as required by BMP.
  constexpr int side = life::kSide;
  static_assert(side == 32);
  const int width = panorama ? 3 * side : side;
  const std::size_t size = 54 + width * side * 3;
  auto* bmp = bitmap_;
  std::memset(bmp, 0, 54);
  bmp[0] = 'B';
  bmp[1] = 'M';
  bmp[2] = size & 255;
  bmp[3] = size >> 8;
  bmp[10] = 54;
  bmp[14] = 40;
  bmp[18] = width;
  bmp[22] = side;
  bmp[26] = 1;
  bmp[28] = 24;
  life::Pixels pixels;
  for (int tile = 0; tile < width / side; ++tile) {
    const auto* art = panorama ?
        mem.journal.panel(tile, (mem.journal.selections + 2) / 3 - number) :
        mem.latest(mem.completed - number);
    if (!art) return Error::Export;
    life::paint(*art, side, pixels);
    for (int y = 0; y < side; ++y) {
      for (int x = 0; x < side; ++x) {
        const unsigned c = pixels[(side - 1 - y) * side + x];
        auto* rgb = bmp + 54 + (y * width + tile * side + x) * 3;
        rgb[0] = (c & 31) * 255 / 31;
        rgb[1] = ((c >> 5) & 63) * 255 / 63;
        rgb[2] = (c >> 11) * 255 / 31;
      }
    }
  }
  char path[48];
  const unsigned capacity = panorama ? life::kPicks / 3 : life::kAlbum;
  snprintf(path, sizeof(path), "%s/%s-%02u.bmp", root, panorama ? "sea" : "art",
           (number - 1) % capacity + 1);
  return writeVerified(path, size);
}

LifeStore::Error LifeStore::writeVerified(const char* path, std::size_t size) {
  const auto* bmp = bitmap_;
  const auto matches = [&]() {
    auto check = SD_MMC.open(path, FILE_READ);
    std::uint8_t chunk[128];
    if (!check || check.size() != size) return false;
    for (std::size_t i = 0; i < size; i += sizeof(chunk)) {
      const auto n = std::min<std::size_t>(sizeof(chunk), size - i);
      if (check.read(chunk, n) != n || std::memcmp(chunk, bmp + i, n)) return false;
    }
    return true;
  };
  if (SD_MMC.exists(path) && matches()) return Error::None;
  auto f = SD_MMC.open(path, FILE_WRITE);
  if (!f || f.write(bmp, size) != size) return Error::Export;
  f.close();
  return matches() ? Error::None : Error::Readback;
}

}  // namespace codex::firmware
