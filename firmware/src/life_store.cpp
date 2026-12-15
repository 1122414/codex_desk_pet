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

bool readSlot(int slot, life::Memory& memory) {
  auto f = SD_MMC.open(slots[slot], FILE_READ);
  return f && !f.isDirectory() && f.size() == sizeof(memory) &&
      f.read(reinterpret_cast<std::uint8_t*>(&memory), sizeof(memory)) == sizeof(memory) &&
      memory.valid();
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
  const bool a = first && readSlot(0, scratch_);
  if (a) memory = scratch_;
  const bool b = second && readSlot(1, scratch_);
  active_ = newestPointerSlot({a, memory.generation}, {b, scratch_.generation});
  if (active_ == 1) memory = scratch_;
  // If neither existing copy validates, do not destroy recovery evidence.
  if (active_ < 0 && (first || second)) {
    error_ = Error::Damaged;
    return;
  }
  error_ = Error::None;
  committed_ = memory.generation;
}

void LifeStore::checkpoint(life::World& world, std::uint32_t now, bool available) {
  if (error_ == Error::NoCard || error_ == Error::Folder || error_ == Error::Damaged ||
      !available || (!world.dirty() && exported_ == world.memory().completed)) return;
  if (last_attempt_ && now - last_attempt_ < (writable() ? 2'000U : 15'000U)) return;
  last_attempt_ = now;
  if (world.dirty()) {
    const int target = active_ == 0 ? 1 : 0;
    auto& mem = world.storage();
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
    active_ = target;
    world.saved();
  }
  error_ = Error::None;
  const auto& mem = world.memory();
  // Repair at most one retained picture per pass. Never jump over a failed
  // export just because another painting finished before the next attempt.
  if (mem.completed > exported_) {
    if (mem.completed - exported_ > life::kAlbum) exported_ = mem.completed - life::kAlbum;
    const auto* picture = mem.latest(mem.completed - exported_ - 1);
    error_ = exportPicture(*picture, exported_ + 1);
    if (writable()) ++exported_;
  }
}

LifeStore::Error LifeStore::exportPicture(const life::Picture& picture, unsigned number) {
  // 32 RGB pixels occupy 96 bytes, already a multiple of BMP's row alignment.
  constexpr int side = life::kSide;
  static_assert(side == 32);
  constexpr int size = 54 + side * side * 3;
  std::uint8_t bmp[size] = {'B', 'M', size & 255, size >> 8, 0, 0, 0, 0, 0, 0,
      54, 0, 0, 0, 40, 0, 0, 0, side, 0, 0, 0, side, 0, 0, 0, 1, 0, 24};
  life::Pixels pixels;
  life::paint(picture, side, pixels);
  for (int y = 0; y < side; ++y) {
    for (int x = 0; x < side; ++x) {
      const unsigned c = pixels[(side - 1 - y) * side + x];
      auto* rgb = bmp + 54 + (y * side + x) * 3;
      rgb[0] = (c & 31) * 255 / 31;
      rgb[1] = ((c >> 5) & 63) * 255 / 63;
      rgb[2] = (c >> 11) * 255 / 31;
    }
  }
  char path[48];
  snprintf(path, sizeof(path), "%s/art-%02u.bmp", root,
           static_cast<unsigned>((number - 1) % life::kAlbum + 1));
  const auto matches = [&]() {
    auto check = SD_MMC.open(path, FILE_READ);
    std::uint8_t chunk[128];
    if (!check || check.size() != size) return false;
    for (int i = 0; i < size; i += sizeof(chunk)) {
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
