#include "transports/usb_transport.hpp"

#include <esp_heap_caps.h>

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <utility>

namespace codex::firmware {
namespace {

constexpr char kBinaryMagic[] = "CDUC";

void sendBinaryChunkAcknowledgement(const std::size_t next_offset) {
  char line[14]{};
  const auto bytes = snprintf(
      line,
      sizeof(line),
      "CDUA%08lX\n",
      static_cast<unsigned long>(next_offset));
  if (bytes == 13 && Serial.availableForWrite() >= bytes) {
    Serial.write(reinterpret_cast<const std::uint8_t*>(line), bytes);
  }
}

std::uint32_t readBigEndian32(const std::uint8_t* value) {
  return
      (static_cast<std::uint32_t>(value[0]) << 24U) |
      (static_cast<std::uint32_t>(value[1]) << 16U) |
      (static_cast<std::uint32_t>(value[2]) << 8U) |
      static_cast<std::uint32_t>(value[3]);
}

}  // namespace

UsbTransport::~UsbTransport() {
  if (binary_buffer_ != nullptr) {
    heap_caps_free(binary_buffer_);
    binary_buffer_ = nullptr;
  }
}

void UsbTransport::prepareSerialBuffers() {
  Serial.setRxBufferSize(kMaximumLineBytes);
  Serial.setTxBufferSize(kMaximumLineBytes + 1U);
}

void UsbTransport::begin() {
  // HWCDC can wait up to 20 timeouts per call when a plugged-in host
  // stops reading. Leave the watchdog budget for the rest of the loop.
  Serial.setTxTimeoutMs(10);
  receive_buffer_.reserve(1'024);
  if (binary_buffer_ == nullptr) {
    binary_buffer_ = static_cast<std::uint8_t*>(heap_caps_malloc(
        kMaximumBinaryBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  }
}

const char* UsbTransport::kind() const {
  return "usb";
}

bool UsbTransport::connected() const {
  return host_activity_ || Serial.isConnected();
}

void UsbTransport::poll(const MessageHandler& handler) {
  std::size_t budget = kMaximumLineBytes;
  while (budget && Serial.available() > 0) {
    --budget;
    const auto value = Serial.read();
    if (value < 0) {
      break;
    }
    host_activity_ = true;
    const auto byte = static_cast<std::uint8_t>(value);
    if (binary_discard_bytes_ > 0) {
      --binary_discard_bytes_;
      continue;
    }
    if (binary_expected_bytes_ > 0) {
      binary_buffer_[
          binary_chunk_offset_ + binary_received_bytes_++] = byte;
      if (binary_received_bytes_ == binary_expected_bytes_) {
        binary_assembled_bytes_ =
            binary_chunk_offset_ + binary_expected_bytes_;
        const auto acknowledged_bytes = binary_assembled_bytes_;
        binary_expected_bytes_ = 0;
        binary_received_bytes_ = 0;
        if (binary_assembled_bytes_ == binary_total_bytes_) {
          if (binary_handler_) {
            binary_handler_(binary_buffer_, binary_total_bytes_);
          }
          binary_total_bytes_ = 0;
          binary_chunk_offset_ = 0;
          binary_assembled_bytes_ = 0;
        }
        sendBinaryChunkAcknowledgement(acknowledged_bytes);
        // Every bounded chunk returns to DeviceProtocolClient, allowing JSON
        // ACKs and heartbeats to run between parts of a large desktop frame.
        return;
      }
      continue;
    }
    if (binary_header_bytes_ > 0) {
      binary_header_[binary_header_bytes_++] = byte;
      if (
          binary_header_bytes_ == 4U &&
          std::memcmp(binary_header_.data(), kBinaryMagic, 4U) != 0) {
        for (std::size_t index = 0; index < binary_header_bytes_; ++index) {
          receive_buffer_ += static_cast<char>(binary_header_[index]);
        }
        binary_header_bytes_ = 0;
        continue;
      }
      if (binary_header_bytes_ == kBinaryHeaderBytes) {
        const auto total_bytes = static_cast<std::size_t>(
            readBigEndian32(binary_header_.data() + 4U));
        const auto chunk_offset = static_cast<std::size_t>(
            readBigEndian32(binary_header_.data() + 8U));
        const auto chunk_bytes = static_cast<std::size_t>(
            readBigEndian32(binary_header_.data() + 12U));
        binary_header_bytes_ = 0;
        binary_received_bytes_ = 0;
        const auto starts_frame = chunk_offset == 0;
        const auto continues_frame =
            binary_total_bytes_ == total_bytes &&
            chunk_offset == binary_assembled_bytes_;
        if (
            total_bytes >= kMinimumBinaryBytes &&
            total_bytes <= kMaximumBinaryBytes &&
            chunk_bytes >= 1 &&
            chunk_bytes <= kMaximumBinaryChunkBytes &&
            chunk_offset <= total_bytes &&
            chunk_bytes <= total_bytes - chunk_offset &&
            binary_buffer_ != nullptr &&
            (starts_frame || continues_frame)) {
          if (starts_frame) {
            binary_total_bytes_ = total_bytes;
            binary_assembled_bytes_ = 0;
          }
          binary_chunk_offset_ = chunk_offset;
          binary_expected_bytes_ = chunk_bytes;
        } else {
          binary_total_bytes_ = 0;
          binary_chunk_offset_ = 0;
          binary_assembled_bytes_ = 0;
          binary_expected_bytes_ = 0;
          if (chunk_bytes <= kMaximumBinaryBytes) {
            binary_discard_bytes_ = chunk_bytes;
          }
        }
      }
      continue;
    }
    if (receive_buffer_.isEmpty() && byte == static_cast<std::uint8_t>('C')) {
      binary_header_[0] = byte;
      binary_header_bytes_ = 1;
      continue;
    }
    const auto character = static_cast<char>(byte);
    if (character == '\n') {
      receive_buffer_.trim();
      if (receive_buffer_.isEmpty()) {
        wake_requested_ = true;
      } else {
        handler(receive_buffer_);
      }
      receive_buffer_ = "";
      continue;
    }
    if (character != '\r') {
      receive_buffer_ += character;
    }
    if (receive_buffer_.length() > kMaximumLineBytes) {
      receive_buffer_ = "";
    }
  }
}

bool UsbTransport::consumeWakeRequest() {
  const auto requested = wake_requested_;
  wake_requested_ = false;
  return requested;
}

bool UsbTransport::sendText(const String& message) {
  if (!connected() || message.length() > kMaximumLineBytes) {
    return false;
  }
  // This transport is the only writer. Avoid entering a blocking driver
  // call unless its entire newline-terminated frame fits in the TX ring.
  if (Serial.availableForWrite() < static_cast<int>(message.length() + 1U)) return false;
  String frame;
  if (!frame.reserve(message.length() + 1U)) return false;
  frame = message;
  frame += '\n';
  const auto written = Serial.write(
      reinterpret_cast<const std::uint8_t*>(frame.c_str()), frame.length());
  return written == frame.length();
}

void UsbTransport::setBinaryHandler(BinaryHandler handler) {
  binary_handler_ = std::move(handler);
}

bool UsbTransport::binaryReady() const {
  return binary_buffer_ != nullptr;
}

void UsbTransport::close() {
  receive_buffer_ = "";
  binary_header_bytes_ = 0;
  binary_total_bytes_ = 0;
  binary_chunk_offset_ = 0;
  binary_assembled_bytes_ = 0;
  binary_expected_bytes_ = 0;
  binary_received_bytes_ = 0;
  binary_discard_bytes_ = 0;
  wake_requested_ = false;
  host_activity_ = false;
}

}  // namespace codex::firmware
