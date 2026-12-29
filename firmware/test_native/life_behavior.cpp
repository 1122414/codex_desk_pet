#include "codex_core/life.hpp"
#include <array>
#include <algorithm>
#include <cstdio>
#include <set>
#include <string>

using namespace codex::life;

namespace {
constexpr unsigned start = 1797296400;  // 09:00 local
constexpr unsigned day = 86400;
constexpr unsigned seconds = 14 * 3600;
// Exclude the first morning's tutorial. Keep daily totals alongside first completion order.
constexpr unsigned samples = 64 * 6;

bool week(bool music) {
  unsigned fixed = 0, missing = 0, written = 0, early = 0, latest = 0;
  unsigned games = 0, boats = 0, pictures = 0, pages = 0, saves = 0;
  std::set<std::string> orders;
  for (unsigned seed = 1; seed <= 64; ++seed) {
    World w;
    w.begin({start}, seed);
    for (unsigned d = 0; d < 7; ++d) {
      std::string order;
      const auto& m = w.memory();
      const auto art = m.completed, before = m.page, old = m.past.boats;
      for (unsigned i = 0; i < day; ++i) {
        w.tick(1000, {start + d * day + i}, music && i < 1800, false);
        if (!d || i >= seconds || !w.dirty()) continue;
        ++saves;
        w.saved();
        const auto* n = m.notes();
        const auto count = [&](bool finished, char token) {
          if (finished && order.find(token) == std::string::npos) order += token;
        };
        count(m.completed > art, 'A');
        count(m.page > before, 'R');
        count(m.past.boats > old, 'B');
        count(n && n->date == m.today && n->games, 'G');
        if (n && n->date == m.today && n->written && order.find('W') == std::string::npos) {
          ++written;
          early += i < 25 * 60;
          latest = std::max(latest, i);
          order += 'W';
        }
      }
      if (!d) continue;
      if (order.size() < 5) ++missing;
      else orders.insert(order);
      fixed += order == "ARBGW";
      pages += m.page - before;
      pictures += m.completed - art;
      boats += m.past.boats - old;
      games += m.notes() ? m.notes()->games : 0;
    }
  }
  std::printf("%s n=%u fixed=%u orders=%zu missing=%u pages=%u art=%u boats=%u games=%u written=%u early=%u last=%us saves=%u\n",
      music ? "music" : "quiet", samples, fixed, orders.size(), missing, pages, pictures, boats, games, written, early, latest, saves);
  return fixed < samples / 2 && early == 0 && missing == 0 && written == samples && orders.size() >= 4 &&
    boats == samples && pages >= samples && pages <= samples * 6 && pictures >= samples &&
    pictures <= samples * 3 && saves < samples * 800;
}

bool contrast() {
  unsigned recorded = 0, changed = 0, paintings = 0, different = 0, signature = 0, signed_pairs = 0;
  for (unsigned seed = 1; seed <= 64; ++seed) {
    World alone;
    alone.begin({start},seed);
    unsigned t = 0;
    const auto advance = [&](World& w) { w.tick(1000,{start + t},false,false); };
    while (alone.action() != Activity::Play && t < seconds) { ++t; advance(alone); }
    World guest = alone;
    if (!alone.storage().past.shells.reveal(0,false) || !guest.storage().past.shells.reveal(0,true)) return false;
    while (!alone.memory().past.shells.won() && t < seconds) { ++t; advance(alone); advance(guest); }
    if (!guest.memory().notes() || !alone.memory().notes()) return false;
    recorded += guest.memory().notes()->together != alone.memory().notes()->together;
    World signed_boat = alone;
    const bool signed_now = signed_boat.sign(0);
    signed_pairs += signed_now;
    bool divergence = false, first = true;
    for (unsigned i = 0; i < day; ++i) {
      const auto previous = alone.memory().completed;
      ++t; advance(alone); advance(guest); advance(signed_boat);
      divergence |= alone.action() != guest.action();
      if (previous == alone.memory().completed) continue;
      ++paintings;
      Pixels a, b;
      paint(*alone.memory().latest(), kSide, a);
      // Compare what is on display at the same instant, not an assumed matching sequence number.
      paint(*guest.memory().latest(), kSide, b);
      different += a != b;
      if (signed_now && first) {
        paint(*signed_boat.memory().latest(), kSide, b);
        signature += a != b;
        first = false;
      }
    }
    changed += divergence;
  }
  std::printf("guest n=64 recorded=%u changed=%u paintings=%u different=%u signature=%u/%u\n",
      recorded,changed,paintings,different,signature,signed_pairs);
  return recorded == 64 && changed > 0 && changed < 64 && paintings > 0 && different > 0 && signature > 0;
}
}  // namespace

int main() {
  const bool quiet = week(false), music = week(true), guest = contrast();
  return quiet && music && guest ? 0 : 1;
}
