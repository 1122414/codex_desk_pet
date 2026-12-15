#include "codex_core/life.hpp"

#include <algorithm>

namespace codex::life {

Day* Journal::open(std::uint32_t date) {
  if (!date) return nullptr;
  if (days) {
    auto& last = entries[(days - 1) % kDiaryDays];
    if (date == last.date) return &last;
    if (date < last.date) return nullptr;
  }
  auto& today = entries[days++ % kDiaryDays];
  today = {date};
  return &today;
}

const Day* Journal::entry(unsigned ago) const {
  if (ago >= days || ago >= kDiaryDays) return nullptr;
  return &entries[(days - 1 - ago) % kDiaryDays];
}

void Journal::collect(const Picture& art, std::uint32_t date) {
  auto* day = open(date);
  if (!day || !art.finished || !art.seed) return;
  ++day->paintings;
  // The first finished page on a new day is fixed, even if she later
  // paints a dozen more. Unpowered days never contribute a panel.
  if (date <= selected_day) return;
  selected_day = date;
  picks[selections++ % kPicks] = art;
}

const Picture* Journal::pick(unsigned ago) const {
  if (ago >= selections || ago >= kPicks) return nullptr;
  return &picks[(selections - 1 - ago) % kPicks];
}

unsigned Journal::panels(unsigned volume_ago) const {
  if (!selections || volume_ago >= kPicks / 3) return 0;
  const auto current = (selections - 1) % 3 + 1;
  if (!volume_ago) return current;
  return selections >= current + 3 * volume_ago ? 3 : 0;
}

const Picture* Journal::panel(unsigned index, unsigned volume_ago) const {
  if (index >= panels(volume_ago)) return nullptr;
  return pick(panels() + volume_ago * 3 - 1 - index);
}

int Journal::favoritePalette() const {
  // Ties and a single use aren't yet evidence of a preference.
  unsigned uses[4]{};
  for (unsigned i = 0; const auto* p = pick(i); ++i) ++uses[p->palette % 4];
  auto most = std::max_element(uses, uses + 4);
  if (*most < 2 || std::count(uses, uses + 4, *most) > 1) return -1;
  return static_cast<int>(most - uses);
}

}  // namespace codex::life
