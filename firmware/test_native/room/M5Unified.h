#pragma once

#include <M5GFX.h>
#include <string>

// Only the Arduino String operations used by the room renderer.
struct String {
  std::string value;
  String() = default;
  String(const char* text) : value(text) {}
  String(std::string text) : value(text) {}
  String(unsigned n) : value(std::to_string(n)) {}
  String operator+(const String& text) const { return value + text.value; }
  String& operator+=(const String& text) { value += text.value; return *this; }
  bool operator==(const char* text) const { return value == text; }
  bool operator!=(const char* text) const { return value != text; }
  operator const char*() const { return c_str(); }
  const char* c_str() const { return value.c_str(); }
  std::size_t length() const { return value.size(); }
  String substring(int from, int to) const { return value.substr(from, to - from); }
};

inline String operator+(const char* text, const String& s) { return text + s.value; }
inline String operator+(const String& s, unsigned n) { return s.value + std::to_string(n); }
inline String operator+(const String& s, const char* text) { return s.value + text; }
