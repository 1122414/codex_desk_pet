#pragma once

#include <cstdint>

namespace codex {

enum class DeskTheme : std::uint8_t {
  Standby,
  TidalSanctuary,
  CrimsonTheater,
  AbyssalHunt,
};

DeskTheme themeForLocalHour(std::int32_t local_hour);
const char* themeName(DeskTheme theme);

}  // namespace codex
