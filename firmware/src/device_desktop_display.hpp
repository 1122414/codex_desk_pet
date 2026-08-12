#pragma once

#include <Arduino.h>
#include <driver/jpeg_decode.h>

#include <cstddef>
#include <cstdint>

#include "device_protocol.hpp"

namespace codex::firmware {

class DeviceDesktopDisplay {
 public:
  static constexpr std::uint16_t kWidth = 1'280;
  static constexpr std::uint16_t kHeight = 720;
  static constexpr std::size_t kMaximumJpegBytes = 512U * 1024U;

  ~DeviceDesktopDisplay();
  bool begin(std::uint64_t stream_id, String& error);
  void stop();
  bool acceptFrame(
      const DeviceProtocolClient& client,
      const std::uint8_t* frame,
      std::size_t frame_bytes,
      String& error);
  bool active() const;
  std::uint64_t streamId() const;
  std::uint32_t lastFrameId() const;

 private:
  jpeg_decoder_handle_t decoder_ = nullptr;
  std::uint8_t* jpeg_ = nullptr;
  std::size_t jpeg_capacity_ = 0;
  std::uint16_t* pixels_ = nullptr;
  std::size_t pixel_capacity_ = 0;
  std::uint64_t stream_id_ = 0;
  std::uint32_t last_frame_id_ = 0;
};

}  // namespace codex::firmware
