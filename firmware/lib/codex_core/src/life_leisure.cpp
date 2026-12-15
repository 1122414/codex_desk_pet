#include "codex_core/life.hpp"

#include <algorithm>

namespace codex::life {

void ShellGame::deal(std::uint32_t seed) {
  *this = {};
  for (unsigned i = 0; i < kShells; ++i) tiles[i] = i / 2 + 1;
  for (unsigned n = kShells; n > 1; --n) {
    seed = seed * 1664525U + 1013904223U;
    std::swap(tiles[n - 1], tiles[(seed >> 8) % n]);
  }
}

bool ShellGame::valid() const {
  if (first > kShells || second > kShells || shared > 1 || (matched & ~seen) ||
      seen >= 1U << kShells || (second < kShells && (first == kShells || first == second))) return false;
  for (const auto index : {first, second}) {
    if (index < kShells && !((seen & ~matched) & (1U << index))) return false;
  }
  if (!active()) {
    return !seen && !shared && std::all_of(tiles.begin(), tiles.end(), [](auto v) { return !v; });
  }
  for (unsigned value = 1; value <= kShells / 2; ++value) {
    unsigned count = 0, paired = 0;
    for (unsigned i = 0; i < kShells; ++i) {
      if (tiles[i] != value) continue;
      ++count;
      if (matched & (1U << i)) ++paired;
    }
    if (count != 2 || paired == 1) return false;
  }
  return true;
}

bool ShellGame::visible(unsigned index) const {
  return index < kShells && (first == index || second == index || (matched & (1U << index)));
}

bool ShellGame::reveal(unsigned index, bool guest) {
  if (!active() || index >= kShells || second != kShells || visible(index)) return false;
  if (first == kShells) first = index;
  else second = index;
  seen |= 1U << index;
  if (guest) shared = 1;
  return true;
}

void ShellGame::resolve() {
  if (second == kShells) return;
  if (tiles[first] == tiles[second]) matched |= (1U << first) | (1U << second);
  first = second = kShells;
}

unsigned ShellGame::choose(std::uint32_t random) const {
  if (!active() || won() || second != kShells) return kShells;
  // Use only remembered pairs. Shuffling the unseen faces cannot change this move.
  const auto known = seen & ~matched;
  for (unsigned i = 0; i < kShells; ++i) {
    if (!(known & (1U << i)) || (first < kShells && first != i)) continue;
    for (unsigned j = 0; j < kShells; ++j) {
      if (j != i && (known & (1U << j)) && tiles[i] == tiles[j])
        return first == kShells ? i : j;
    }
  }
  for (unsigned i = 0; i < kShells; ++i) {
    const unsigned candidate = (random + i) % kShells;
    if (!(seen & (1U << candidate))) return candidate;
  }
  return kShells;
}

const Boat* Pastimes::boat(unsigned ago) const {
  if (ago >= boats || ago >= shelf.size()) return nullptr;
  return &shelf[(boats - 1 - ago) % shelf.size()];
}

const DayNotes* Memory::notes(unsigned ago) const {
  const auto* day = journal.entry(ago);
  if (!day) return nullptr;
  const auto& notes = past.log[(journal.days - 1 - ago) % kDiaryDays];
  return notes.date == day->date ? &notes : nullptr;
}

DayNotes* World::todayNotes() {
  auto& book = memory_.journal;
  const auto* day = book.open(time_.local() / 86400);
  if (!day) return nullptr;
  auto& page = memory_.past.log[(book.days - 1) % kDiaryDays];
  if (page.date != day->date) page = {day->date};
  return &page;
}

void World::chooseBreak() {
  using A = Activity;
  const auto& past = memory_.past;
  const auto* day = memory_.journal.entry();
  const auto date = time_.local() / 86400;
  const auto* today = day && day->date == date ? day : nullptr;
  const auto* notes = today ? memory_.notes() : nullptr;
  const auto due = [&](unsigned last, unsigned seconds) {
    return !last || (time_.epoch > last && time_.epoch - last >= seconds);
  };
  if (past.folding.source.seed && date && day && day->date <= date) return enter(A::Fold);
  if (past.shells.active()) return enter(A::Play);
  if (today && today->paintings && today->pages && memory_.page && (!notes || !notes->boat))
    return enter(A::Fold);
  if (today && today->paintings && !today->pages) return enter(A::Read);
  if (notes && notes->boat && !notes->games) return enter(A::Play);
  if (today && today->paintings && (!notes || !notes->written) &&
      (time_.hour() >= 18 || (notes && notes->games))) return enter(A::Write);

  // Reconsider only at a natural break. A real song, an unfinished project
  // or an invitation takes precedence over this quiet part of the day.
  const auto* picked = memory_.journal.pick();
  const auto pages = picked ? 2U + picked->seed % 5 : 2U;
  const bool read = date && (!today || today->pages < pages) && due(past.last_read, 90 * 60);
  const bool play = date && due(past.last_game, 45 * 60);
  const bool evening = time_.known() && time_.hour() >= 19;
  const struct { A activity; unsigned weight; } choices[] = {
    {A::Window, 25}, {A::Tea, 21}, {A::Watch, evening ? 23U : 15U}, {A::Shell, 17},
    {A::Gallery, hasGallery() ? 12U : 0U}, {A::Read, read ? 60U : 0U},
    {A::Play, play ? 55U : 0U}, {A::Listen, music_playing_ ? 48U : 0U}
  };
  unsigned sum = 0;
  for (const auto& c : choices) if (c.activity != action_) sum += c.weight;
  auto pick = roll() % sum;
  for (const auto& c : choices) {
    if (c.activity == action_) continue;
    if (pick < c.weight) return enter(c.activity);
    pick -= c.weight;
  }
}

}  // namespace codex::life
