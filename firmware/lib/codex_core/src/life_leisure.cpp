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
  auto& g = memory_.growth;
  if (past.shells.active() && !g.agreement.parked()) return enter(A::Play);
  const bool dated = date && day && day->date == date && date == memory_.today;
  // The first boat needs an actual picture and a line from the book. Subsequent days
  // can start from the shelf instead of repeating the first morning's lesson.
  if (dated && memory_.completed && !past.boats) return enter(memory_.page ? A::Fold : A::Read);
  if (dated && past.boats == 1 && !past.last_game && !g.agreement.parked()) return enter(A::Play);
  if (dated) considerProject();
  const auto& p = g.project;
  const auto* picked = memory_.journal.pick();
  const auto pages = picked ? 2U + picked->seed % 5 : 2U;
  const bool read = dated && today->pages < pages && due(past.last_read, 90 * 60);
  const bool play = dated && !g.agreement.parked() && due(past.last_game, 45 * 60);
  const bool new_art = dated && !memory_.drawn_today;
  const bool sketch = new_art || (dated && p.step == Step::Paint && memory_.drawn_today < 3 &&
      due(memory_.latest()->finished, 20 * 60));
  const bool fold = dated && memory_.page && memory_.completed && (!notes || !notes->boat) &&
      (!p.active() || p.step == Step::Fold || memory_.drawn_today >= 3 || time_.hour() >= 21);
  const bool write = dated && today->paintings && (!notes || !notes->written) &&
      time_.hour() >= 14 + picked->seed % 7;
  const bool echo = play && action_ != A::Play && g.shared_at && time_.epoch >= g.shared_at &&
      time_.epoch - g.shared_at < 86400;
  if (g.shared_at && (echo || due(g.shared_at, 86400))) {
    g.shared_at = 0;
    dirty_ = true;
  }
  struct Option { A action; bool allowed; int weight; bool project; };
  const Option options[] = {
    {A::Sketch, sketch, new_art ? 2 : 0, p.step == Step::Paint},
    {A::Read, read, today && !today->pages ? 2 : 1, p.step == Step::Read},
    {A::Play, play, (!notes || !notes->games ? 2 : 1) + (echo ? 1 : 0), false},
    {A::Fold, fold, 2, p.step == Step::Fold},
    {A::Write, write, 2, false}, {A::Listen, music_playing_, 1, false},
    {A::Window, true, 0, false}, {A::Tea, true, 0, false},
    {A::Watch, true, 0, false}, {A::Shell, true, 0, false},
    {A::Gallery, hasGallery(), 0, false},
  };
  const Option* selected = nullptr;
  int best = -1;
  for (const auto& option : options) {
    if (!option.allowed || option.action == action_) continue;
    const int score = (option.weight + (option.project ? 2 : 0) + g.preference(option.action)) * 100 +
        static_cast<int>(roll() % 300);
    if (score > best) {
      selected = &option;
      best = score;
    }
  }
  if (dated && !selected->project && !echo && !selected->weight) g.chose(selected->action);
  enter(selected->action);
}

}  // namespace codex::life
