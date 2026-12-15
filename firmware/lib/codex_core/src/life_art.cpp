#include "codex_core/life.hpp"

#include <algorithm>
#include <cstdlib>

namespace codex::life {
namespace {

constexpr std::uint16_t rgb(unsigned color) {
  return ((color >> 8) & 0xf800) | ((color >> 5) & 0x7e0) | ((color >> 3) & 31);
}

// Sky, horizon, distant land, water, foam, sunlight, ink, accent.
constexpr std::uint16_t palettes[][8] = {
  {rgb(0x68c5df),rgb(0xffedbe),rgb(0x649fac),rgb(0x2187ae),rgb(0x96eee4),rgb(0xffdc77),rgb(0x213963),rgb(0xf46955)},
  {rgb(0xa591cd),rgb(0xffcb8b),rgb(0x9d7599),rgb(0x5266a2),rgb(0xfeafb0),rgb(0xffed9f),rgb(0x392e59),rgb(0xdf5268)},
  {rgb(0x223463),rgb(0x8469ae),rgb(0x534884),rgb(0x29457c),rgb(0x78d4eb),rgb(0xffde86),rgb(0x171d45),rgb(0xff8380)},
  {rgb(0x76acac),rgb(0xffdfaa),rgb(0x609488),rgb(0x206272),rgb(0x72cfc1),rgb(0xffba61),rgb(0x243952),rgb(0xe96542)},
};
constexpr auto paper = rgb(0xffedcb);
constexpr auto white = rgb(0xfff8e2);

}  // namespace

std::uint16_t skyColor(const Picture& p) {
  return palettes[p.palette % 4][0];
}

const char* title(const Picture& p) {
  if (p.motif == Motif::Beacon) return p.stars ? "守夜的光" : "白塔来信";
  if (p.motif == Motif::Sail) return p.stars ? "星海夜航" : "顺风的小船";
  return p.stars ? "鲸鱼摘星" : "蓝鲸的午后";
}

void paint(const Picture& p, unsigned strokes, Pixels& pixels) {
  pixels.fill(paper);
  const auto& c = palettes[p.palette % 4];
  const auto put = [&](int x, int y, std::uint16_t color) {
    if (x >= 0 && x < kSide && y >= 0 && y < kSide) pixels[y * kSide + x] = color;
  };
  auto seed = p.seed;
  const auto next = [&]() { seed = seed * 1664525U + 1013904223U; return seed >> 8; };
  const int sun = 5 + next() % 22;
  const int horizon = 16 + next() % 4;
  const int x0 = 13 + next() % 6;
  const int y0 = horizon + 3;
  for (int y = 0; y < kSide; ++y) {
    for (int x = 0; x < kSide; ++x) {
      const auto v = next();
      if (y >= static_cast<int>(strokes)) continue;
      const auto sky = y + ((x + y) % 2) * 2 < horizon - 5 ? c[0] : c[1];
      auto color = y < horizon ? sky : c[3];
      const int dx = x - sun;
      const int dy = y - 7;
      if (dx * dx + dy * dy < 15) color = c[5];
      if (y < horizon - 4 && v % 49 == 0) color = white;
      if (y < horizon && y >= horizon - (std::abs(x - 16) / 4 + (x % 3 == 0)))
        color = c[2];
      if (y >= horizon && v % 5 == 0) color = std::abs(dx) < 4 ? c[5] : c[4];
      put(x, y, color);
    }
  }
  const auto dot = [&](int x, int y, std::uint16_t color) {
    if (y < static_cast<int>(strokes)) put(x, y, color);
  };
  for (int i = 0; i < 4; ++i) {
    const int x = 2 + next() % 27;
    const int y = 2 + next() % 10;
    for (int j = -1; j <= 1; ++j) {
      dot(x + j, y, white);
      if (p.stars) dot(x, y + j, c[5]);
      else dot(x + j + 2, y - 1, white);
    }
  }
  if (p.motif == Motif::Whale) {
    for (int y = -5; y <= 5; ++y) {
      for (int x = -9; x <= 8; ++x) {
        if (x * x * 30 + y * y * 85 < 2270)
          dot(x0 + x, y0 + y, y > 1 + (x + 8) / 4 ? white : c[6]);
      }
    }
    for (int i = 0; i < 6; ++i) {
      for (int j = 0; j < 3; ++j) {
        dot(x0 + 6 + i, y0 + j - i, c[6]);
        if (i >= 3) dot(x0 + 14 - i, y0 + j - 5, c[6]);
      }
    }
    dot(x0 - 5, y0 - 1, white);
    dot(x0 - 6, y0, c[7]);
    for (int i = 0; i < 5; ++i) {
      const int y = y0 - 6 - i;
      dot(x0 - 3, y, c[4]);
      dot(x0 - 4 - i / 2, y, white);
      dot(x0 - 2 + i / 2, y, white);
    }
  } else if (p.motif == Motif::Sail) {
    for (int i = 0; i <= 12; ++i) {
      dot(x0, y0 - i - 1, c[6]);
      for (int j = 1; j <= (12 - i) * 2 / 3; ++j) {
        dot(x0 - j, y0 - i - 1, white);
        if (j <= 6) dot(x0 + j, y0 - i - 1, c[7]);
      }
    }
    for (int y = 0; y < 4; ++y)
      for (int x = -10 + y; x <= 10 - y; ++x) dot(x0 + x, y0 + y, y == 1 ? c[5] : c[6]);
  } else {
    for (int y = 0; y <= 16; ++y) {
      const int half = y < 3 ? y : y < 6 ? 2 : y == 6 ? 4 : y / 6 + 1;
      for (int x = -half; x <= half; ++x)
        dot(x0 + x, y0 - 16 + y, y < 3 ? c[7] : y < 6 ? c[5] :
            y == 6 || x == half ? c[6] : y / 3 % 2 ? c[7] : white);
    }
    for (int x = -9; x <= 9; ++x)
      for (int y = std::abs(x) / 3; y < 4; ++y) dot(x0 + x, y0 + y, c[6]);
  }
  if (strokes >= 32) {
    for (int i = 0; i < 12; ++i) put(1 + next() % 30, 27 + i % 4, c[4]);
  }
}

}  // namespace codex::life
