#pragma once

#include "transports/text_transport.hpp"

#include <array>
#include <cstddef>
#include <cstdint>

namespace codex::firmware {

class UsbTransport final : public TextTransport {
 public:
  using BinaryHandler = std::function<void(const std::uint8_t*, std::size_t)>;

  ~UsbTransport() override;
  static void prepareSerialBuffers();
  void begin();
  const char* kind() const override;
  bool connected() const override;
  void poll(const MessageHandler& handler) override;
  bool consumeWakeRequest() override;
  bool sendText(const String& message) override;
  void setBinaryHandler(BinaryHandler handler);
  bool binaryReady() const;
  void close() override;

 private:
  static constexpr std::size_t kMaximumLineBytes = 12U * 1024U;
  static constexpr std::size_t kBinaryHeaderBytes = 8U;
  static constexpr std::size_t kMinimumBinaryBytes = 48U;
  static constexpr std::size_t kMaximumBinaryBytes = 512U * 1024U + 44U;
  String receive_buffer_;
  BinaryHandler binary_handler_;
  std::array<std::uint8_t, kBinaryHeaderBytes> binary_header_{};
  std::uint8_t* binary_buffer_ = nullptr;
  std::size_t binary_header_bytes_ = 0;
  std::size_t binary_expected_bytes_ = 0;
  std::size_t binary_received_bytes_ = 0;
  std::size_t binary_discard_bytes_ = 0;
  bool wake_requested_ = false;
  bool host_activity_ = false;
};

}  // namespace codex::firmware
