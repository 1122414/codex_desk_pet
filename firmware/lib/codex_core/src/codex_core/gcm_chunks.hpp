#pragma once

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace codex {

constexpr std::size_t kGcmChunkBytes = 4U * 1024U;

struct GcmChunkBuffers {
  alignas(16) std::array<std::uint8_t, kGcmChunkBytes> input{};
  alignas(16) std::array<std::uint8_t, kGcmChunkBytes + 15U> output{};
};

// Callers own the buffers so hardware code can keep them in internal RAM.
// A partial final block is submitted only once, at the end of the message.
template <typename Update, typename Finish>
bool transformGcmChunks(
    const std::uint8_t* input,
    const std::size_t size,
    std::uint8_t* output,
    GcmChunkBuffers& buffers,
    Update update,
    Finish finish,
    int& result) {
  result = 0;
  if (input == nullptr || output == nullptr || size == 0) return false;
  std::size_t input_offset = 0;
  std::size_t output_offset = 0;
  while (input_offset < size) {
    const auto count = std::min(kGcmChunkBytes, size - input_offset);
    std::memcpy(buffers.input.data(), input + input_offset, count);
    std::size_t written = 0;
    result = update(buffers.input.data(), count, buffers.output.data(),
        buffers.output.size(), written);
    if (result != 0 || written > buffers.output.size() ||
        written > size - output_offset) return false;
    std::memcpy(output + output_offset, buffers.output.data(), written);
    input_offset += count;
    output_offset += written;
  }
  std::array<std::uint8_t, 15> final_output{};
  std::size_t final_bytes = 0;
  result = finish(final_output.data(), final_output.size(), final_bytes);
  if (result != 0 || final_bytes > final_output.size() ||
      final_bytes != size - output_offset) return false;
  if (final_bytes != 0) {
    std::memcpy(output + output_offset, final_output.data(), final_bytes);
  }
  return true;
}

}  // namespace codex
