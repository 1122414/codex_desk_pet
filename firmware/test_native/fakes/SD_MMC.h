#pragma once

#include <algorithm>
#include <cstdint>
#include <map>
#include <string>
#include <vector>

// Exercise the actual two-slot store and BMP readback against short writes.
constexpr int FILE_READ = 0;
constexpr int FILE_WRITE = 1;

struct TestCard {
  using Bytes = std::vector<std::uint8_t>;
  std::map<std::string, Bytes> files;
  std::string fail;
  std::string corrupt_read;
  unsigned writes = 0;
  struct File {
    Bytes* data = nullptr;
    bool truncate = false;
    std::size_t offset = 0;
    bool corrupt = false;
    explicit operator bool() const { return data != nullptr; }
    bool isDirectory() const { return false; }
    std::size_t size() const { return data->size(); }
    void close() { data = nullptr; }
    std::size_t write(const std::uint8_t* source, std::size_t count) {
      if (truncate) count /= 2;
      data->assign(source, source + count);
      return count;
    }
    std::size_t read(std::uint8_t* target, std::size_t count) {
      count = std::min(count, data->size() - offset);
      std::copy_n(data->begin() + offset, count, target);
      if (corrupt && !offset && count) target[0] ^= 1;
      offset += count;
      return count;
    }
  };
  bool mkdir(const char* path) { files[path] = {}; return true; }
  bool exists(const char* path) const { return files.count(path); }
  File open(const char* path, int mode) {
    if (mode == FILE_READ && !exists(path)) return {};
    if (mode == FILE_WRITE) ++writes;
    return {&files[path], mode == FILE_WRITE && path == fail, 0, mode == FILE_READ && path == corrupt_read};
  }
};

inline TestCard SD_MMC;
