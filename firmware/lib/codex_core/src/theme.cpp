#include "codex_core/theme.hpp"

namespace codex {

DeskTheme themeForLocalHour(const std::int32_t local_hour) {
  if (local_hour >= 10 && local_hour < 14) {
    return DeskTheme::TidalSanctuary;
  }
  if (local_hour >= 14 && local_hour < 18) {
    return DeskTheme::CrimsonTheater;
  }
  if (local_hour >= 18 && local_hour < 24) {
    return DeskTheme::AbyssalHunt;
  }
  return DeskTheme::Standby;
}

const char* themeName(const DeskTheme theme) {
  switch (theme) {
    case DeskTheme::TidalSanctuary: return "潮汐圣庭";
    case DeskTheme::CrimsonTheater: return "绯红剧场";
    case DeskTheme::AbyssalHunt: return "深渊猎场";
    case DeskTheme::Standby: return "静默待机";
  }
  return "静默待机";
}

}  // namespace codex
