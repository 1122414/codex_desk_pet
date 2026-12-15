#pragma once

#include <cstdint>
#include <string>

struct String : std::string {
  using std::string::string;
  bool reserve(std::size_t length) { std::string::reserve(length); return true; }
  bool isEmpty() const { return empty(); }
  void trim() {
    erase(0, find_first_not_of(" \r\t"));
    erase(find_last_not_of(" \r\t") + 1);
  }
};

struct FakeCdc {
  std::size_t rx_size = 0;
  std::size_t tx_size = 0;
  unsigned timeout = 0;
  unsigned calls = 0;
  unsigned reads = 0;
  int space = 0;
  std::string output;
  std::string input;
  void setRxBufferSize(std::size_t n) { rx_size = n; }
  void setTxBufferSize(std::size_t n) { tx_size = n; }
  void setTxTimeoutMs(unsigned n) { timeout = n; }
  bool isConnected() const { return true; }
  int availableForWrite() const { return space; }
  int available() const { return reads < input.size(); }
  int read() { return available() ? input[reads++] : -1; }
  std::size_t write(const std::uint8_t* data, std::size_t n) {
    ++calls;
    if (static_cast<int>(n) > space) return 0;
    output.append(reinterpret_cast<const char*>(data), n);
    space -= n;
    return n;
  }
};

inline FakeCdc Serial;
