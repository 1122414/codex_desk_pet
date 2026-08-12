#include "device_desktop_display.hpp"

#include <M5Unified.h>

#include <cstdlib>

namespace codex::firmware {
namespace {

constexpr std::size_t kPixelBytes =
    static_cast<std::size_t>(DeviceDesktopDisplay::kWidth) *
    DeviceDesktopDisplay::kHeight * sizeof(std::uint16_t);

}  // namespace

DeviceDesktopDisplay::~DeviceDesktopDisplay() {
  stop();
}

bool DeviceDesktopDisplay::begin(
    const std::uint64_t stream_id,
    String& error) {
  stop();
  if (stream_id == 0) {
    error = "INVALID_DISPLAY_STREAM";
    return false;
  }
  const jpeg_decode_memory_alloc_cfg_t input_config{
      .buffer_direction = JPEG_DEC_ALLOC_INPUT_BUFFER,
  };
  jpeg_ = static_cast<std::uint8_t*>(jpeg_alloc_decoder_mem(
      kMaximumJpegBytes, &input_config, &jpeg_capacity_));
  const jpeg_decode_memory_alloc_cfg_t output_config{
      .buffer_direction = JPEG_DEC_ALLOC_OUTPUT_BUFFER,
  };
  pixels_ = static_cast<std::uint16_t*>(jpeg_alloc_decoder_mem(
      kPixelBytes, &output_config, &pixel_capacity_));
  const jpeg_decode_engine_cfg_t engine_config{
      .intr_priority = 0,
      .timeout_ms = 100,
  };
  if (
      jpeg_ == nullptr ||
      jpeg_capacity_ < kMaximumJpegBytes ||
      pixels_ == nullptr ||
      pixel_capacity_ < kPixelBytes ||
      jpeg_new_decoder_engine(&engine_config, &decoder_) != ESP_OK) {
    error = "DISPLAY_MEMORY_UNAVAILABLE";
    stop();
    return false;
  }
  stream_id_ = stream_id;
  last_frame_id_ = 0;
  M5.Display.fillScreen(TFT_BLACK);
  M5.Display.setTextColor(TFT_WHITE, TFT_BLACK);
  M5.Display.setTextDatum(middle_center);
  M5.Display.drawString("Connecting Mac display...", kWidth / 2, kHeight / 2);
  return true;
}

void DeviceDesktopDisplay::stop() {
  stream_id_ = 0;
  last_frame_id_ = 0;
  if (decoder_ != nullptr) {
    jpeg_del_decoder_engine(decoder_);
    decoder_ = nullptr;
  }
  if (jpeg_ != nullptr) {
    std::free(jpeg_);
    jpeg_ = nullptr;
  }
  if (pixels_ != nullptr) {
    std::free(pixels_);
    pixels_ = nullptr;
  }
  jpeg_capacity_ = 0;
  pixel_capacity_ = 0;
}

bool DeviceDesktopDisplay::acceptFrame(
    const DeviceProtocolClient& client,
    const std::uint8_t* frame,
    const std::size_t frame_bytes,
    String& error) {
  if (!active() || decoder_ == nullptr || jpeg_ == nullptr || pixels_ == nullptr) {
    error = "DISPLAY_NOT_ACTIVE";
    return false;
  }
  DesktopFrameMetadata metadata;
  std::size_t jpeg_bytes = 0;
  if (!client.decryptDesktopFrame(
          frame,
          frame_bytes,
          jpeg_,
          jpeg_capacity_,
          metadata,
          jpeg_bytes)) {
    error = "INVALID_DISPLAY_FRAME";
    return false;
  }
  if (
      metadata.stream_id != stream_id_ ||
      metadata.frame_id <= last_frame_id_) {
    error = "STALE_DISPLAY_FRAME";
    return false;
  }
  jpeg_decode_picture_info_t picture{};
  if (
      jpeg_decoder_get_info(jpeg_, jpeg_bytes, &picture) != ESP_OK ||
      picture.width != kWidth ||
      picture.height != kHeight) {
    error = "INVALID_DISPLAY_GEOMETRY";
    return false;
  }
  const jpeg_decode_cfg_t decode_config{
      .output_format = JPEG_DECODE_OUT_FORMAT_RGB565,
      .rgb_order = JPEG_DEC_RGB_ELEMENT_ORDER_BGR,
      .conv_std = JPEG_YUV_RGB_CONV_STD_BT601,
  };
  std::uint32_t output_bytes = 0;
  if (
      jpeg_decoder_process(
          decoder_,
          &decode_config,
          jpeg_,
          jpeg_bytes,
          reinterpret_cast<std::uint8_t*>(pixels_),
          pixel_capacity_,
          &output_bytes) != ESP_OK ||
      output_bytes != kPixelBytes) {
    error = "DISPLAY_DECODE_FAILED";
    return false;
  }
  M5.Display.startWrite();
  M5.Display.pushImage(0, 0, kWidth, kHeight, pixels_);
  M5.Display.endWrite();
  last_frame_id_ = metadata.frame_id;
  error = "";
  return true;
}

bool DeviceDesktopDisplay::active() const {
  return stream_id_ != 0;
}

std::uint64_t DeviceDesktopDisplay::streamId() const {
  return stream_id_;
}

std::uint32_t DeviceDesktopDisplay::lastFrameId() const {
  return last_frame_id_;
}

}  // namespace codex::firmware
