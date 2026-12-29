#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

#include "codex_core/animation.hpp"
#include "codex_core/agent_status.hpp"
#include "codex_core/audio.hpp"
#include "codex_core/input.hpp"
#include "codex_core/gcm_chunks.hpp"
#include "codex_core/model.hpp"
#include "codex_core/life.hpp"
#include "../src/life_store.hpp"
#include <SD_MMC.h>
#include "transports/usb_transport.hpp"
#include "codex_core/reconnect.hpp"
#include "codex_core/resource.hpp"
#include "codex_core/sequence.hpp"
#include "codex_core/theme.hpp"
#include "codex_core/types.hpp"
#include "codex_core/voice_activity.hpp"

namespace {

int failures = 0;

void expect(const bool condition, const std::string& message) {
  if (!condition) {
    ++failures;
    std::cerr << "FAIL: " << message << '\n';
  }
}

void testUsbBackpressure() {
  using codex::firmware::UsbTransport;
  UsbTransport usb;
  Serial = {};
  UsbTransport::prepareSerialBuffers();
  usb.begin();
  expect(Serial.timeout <= 10, "a single CDC write cannot consume the loop watchdog budget");
  Serial.space = 4;
  unsigned blocked = 0;
  for (int i = 0; i < 1000; ++i) if (!usb.sendText("1234")) ++blocked;
  expect(blocked == 1000 && Serial.calls == 0, "even the newline must fit before entering the CDC driver");
  Serial.space = 5;
  expect(usb.sendText("1234") && Serial.calls == 1 && Serial.output == "1234\n",
         "CDC drains and accepts a complete frame exactly once");
  Serial.input = "\n" + std::string(Serial.rx_size, 'a') + "\n";
  unsigned messages = 0;
  auto handle = [&](const String& line) { if (line.size() == Serial.rx_size) ++messages; };
  usb.poll(handle);
  expect(usb.consumeWakeRequest() && Serial.available(), "a continuous USB reader yields to the UI");
  usb.poll(handle);
  expect(messages == 1 && !Serial.available(), "a partial line survives the poll budget");
}

void testFriendInspiration() {
  using namespace codex::life;
  constexpr Time morning{1797296400, 480};
  unsigned changed = 0;
  for (unsigned seed = 1; seed <= 64; ++seed) {
    World solo;
    solo.begin(morning, seed);
    for (unsigned i = 0; i < 180 && !solo.memory().completed; ++i) solo.tick(1000, morning, false, false);
    expect(solo.memory().completed == 1, "first independent painting is finished");
    World met = solo;
    expect(!met.inspire(2, Inspiration::Star) && !met.inspire(1, Inspiration::None),
           "unknown or stale inspiration is rejected");
    expect(met.inspire(1, Inspiration::Whale) && !met.inspire(1, Inspiration::Sail),
           "one idea can wait without overwriting the first");
    expect(met.action() == solo.action() && !met.memory().past.pending_star,
           "accepting inspiration neither interrupts nor forges a signature");
    solo.invite(Activity::Sketch);
    met.invite(Activity::Sketch);
    expect(!met.inspire(1, Inspiration::Star), "a draft cannot be overwritten");
    for (unsigned i = 0; i < 40; ++i) {
      solo.tick(1000, morning, false, false);
      met.tick(1000, morning, false, false);
    }
    const auto& a = *solo.memory().latest();
    const auto& b = *met.memory().latest();
    expect(met.memory().completed == 2 && a.seed == b.seed && a.palette == b.palette &&
           a.stars == b.stars && b.motif == Motif::Whale, "only the chosen subject changes");
    Pixels first{}, second{};
    paint(a, 32, first);
    paint(b, 32, second);
    changed += first != second;
    expect(!met.inspire(1, Inspiration::Star) && met.inspire(2, Inspiration::Star),
           "finishing closes the old request and makes room for another");
    met.invite(Activity::Sketch);
    expect(met.memory().draft.stars, "the next sky can remember a star");
    solo.invite(Activity::Rest);
    expect(!solo.inspire(2, Inspiration::Beacon), "never wake the resident");
  }
  expect(changed == 64, "64 matched inputs yield different pixels with a friend's whale idea");
}

void testLife() {
  using namespace codex::life;
  using A = Activity;
  const std::uint32_t midnight = 21000U * 86400U - 480U * 60U;
  const Time day{midnight + 9 * 3600};
  const Time night{midnight + 23 * 3600};
  World fish;
  fish.begin(day, 42);
  expect(!fish.memory().latest() && fish.action() == A::Hello, "no invented history");
  auto run = [&](unsigned seconds, bool music = false) {
    for (unsigned i = 0; i < seconds; ++i) fish.tick(1000, day, music, false);
  };
  run(16);
  expect(fish.inStudio() && fish.action() == A::Sketch, "finds her own first project");
  run(10);
  const auto first = fish.memory().draft;
  const auto progress = fish.strokes();
  fish.touch();
  run(1);
  expect(fish.reaction() == Reaction::Wave, "a tap gets her attention");
  fish.touch();
  expect(fish.reaction() == Reaction::Ouch, "second tap has a distinct response");
  fish.touch();
  expect(fish.reaction() == Reaction::Pout, "third tap pouts");
  fish.touch(true);
  expect(fish.reaction() == Reaction::Pat, "a pat settles her");
  run(4);
  fish.tick(1000, day, false, true);
  expect(fish.strokes() == progress && fish.reaction() == Reaction::None, "no hidden work during calls or taps");
  run(1, true);
  expect(fish.action() == A::Listen && fish.memory().music, "real playback interrupts painting");
  run(1);
  expect(fish.action() == A::Sketch && fish.strokes() == progress, "resumes draft after playback");
  fish.tick(1000, night, false, false);
  fish.touch();
  expect(fish.reaction() == Reaction::Sleepy, "can wake up briefly after 23:00");
  fish.tick(5000, night, false, false);
  expect(fish.action() == A::Sleep && fish.reaction() == Reaction::None, "returns to sleep");
  auto old = fish.memory();
  old.seal();
  auto bad = old;
  bad.seal();
  bad.draft.seed ^= 8;
  expect(old.valid() && !bad.valid() &&
      codex::newestPointerSlot({old.valid(), old.generation}, {bad.valid(), bad.generation}) == 0,
      "recover the older slot after a torn write");
  bad.work_ms = kPaintingMs;
  bad.seal();
  expect(!bad.valid(), "reject out of range drafts even with a valid checksum");
  World restored;
  restored.storage() = old;
  const Time future{day.epoch + 3 * 86400};
  restored.begin(future, 96);
  expect(restored.memory().events == old.events + 1 && restored.strokes() == progress,
      "no events backfilled over three days of power loss");
  for (unsigned i = 0; i < 36; ++i) restored.tick(1000, future, false, false);
  const auto* done = restored.memory().latest();
  expect(done && done->seed == first.seed && done->finished == future.epoch &&
      !restored.memory().draft.seed, "completes the original interrupted drawing once");
  for (unsigned i = 0; i < 30; ++i) restored.tick(1000, future, false, false);
  expect(restored.memory().clock_minutes && restored.memory().clock_palette == first.palette,
      "makes a working clock with palette from the drawing");
  restored.toggleTimer();
  expect(restored.timerMs() >= 900000, "personal timer starts");
  restored.tick(restored.timerMs(), future, false, false);
  expect(!restored.timerMs(), "timer finishes");
  World sim;
  sim.begin({midnight}, 8765);
  unsigned violations = 0;
  std::array<std::uint32_t, 3> first_paintings{};
  bool visited_gallery = false;
  for (unsigned s = 0; s < 72U * 3600; ++s) {
    const Time t{midnight + s};
    const auto before = sim.memory().completed;
    sim.tick(1000, t, false, false);
    auto& first_today = first_paintings[s / 86400];
    if (!first_today && sim.memory().completed > before) first_today = sim.memory().latest()->seed;
    if (sim.action() == A::Gallery) visited_gallery = true;
    if ((sim.action() == A::Sleep) != t.bedtime() ||
        sim.memory().drawn_today > 3 || sim.action() == A::Listen ||
        sim.memory().work_ms >= kPaintingMs || sim.hasGallery() != (first_paintings[2] != 0)) ++violations;
  }
  expect(!violations && sim.memory().completed >= 3 &&
      sim.memory().completed <= 9 && !sim.memory().recent(kHistory),
      "72 hours offline respect sleep, wake, record and autonomous limits");
  const auto& book = sim.memory().journal;
  expect(visited_gallery && book.days == 3 && book.selections == 3 && sim.memory().past.boats == 3,
      "she finishes and visits her own first exhibition without an invitation");
  for (unsigned i = 0; i < first_paintings.size(); ++i) {
    const auto* panel = book.panel(i);
    const auto* notes = sim.memory().notes(2 - i);
    expect(panel && panel->seed == first_paintings[i] && notes && notes->boat == i + 1 &&
        notes->games && !notes->together && notes->written,
        "each real painting date contributes its first work and an independent diary");
  }
  Pixels partial, full, repeat;
  paint(first, 8, partial);
  paint(first, 32, full);
  paint(first, 32, repeat);
  expect(full == repeat && full != partial, "same recipe reproduces pixels and draft differs");
  for (unsigned i = 0; i < 512; ++i) {
    Picture p{i + 1, static_cast<Motif>(i % 3), i % 4, i % 2, 0};
    paint(p, 32, repeat);
    expect(repeat != full, "different compositions");
  }
  World unknown;
  unknown.begin({}, 0);
  unknown.tick(1000, {}, false, false);
  expect(!unknown.memory().birthday && unknown.action() == A::Hello, "missing RTC isn't 00:00");
  unknown.tick(500, night, false, false);
  expect(unknown.action() == A::Sleep && unknown.memory().birthday == night.epoch, "accept clock sync");
}

void testLifeStore() {
  using namespace codex::life;
  using codex::firmware::LifeStore;
  const Time day{2'000'000'000};
  constexpr auto slotA = "/codex-desk/life/home-a.bin";
  constexpr auto slotB = "/codex-desk/life/home-b.bin";
  constexpr auto art1 = "/codex-desk/life/art-01.bmp";
  constexpr auto art2 = "/codex-desk/life/art-02.bmp";
  World fish;
  LifeStore store;
  SD_MMC = {};
  store.load(fish, true);
  fish.begin(day, 51);
  store.checkpoint(fish, 100, false);
  expect(!SD_MMC.writes && fish.dirty(), "a busy SD bus does not lose the pending save");
  store.checkpoint(fish, 200, true);
  expect(store.committed() == 1 && !fish.dirty(), "first slot read back");
  SD_MMC.fail = slotB;
  fish.touch();
  store.checkpoint(fish, 3'000, true);
  expect(store.error() == LifeStore::Error::Write && store.committed() == 1 && fish.dirty(),
         "torn write never advances the confirmed generation");
  LifeStore restart;
  World another;
  restart.load(another, true);
  expect(restart.committed() == 1 && another.memory().valid(), "load ignores the partial newer slot");
  auto finish = [&]() {
    fish.invite(Activity::Sketch);
    for (unsigned i = 0; i < 40; ++i) fish.tick(1000, day, false, false);
  };
  SD_MMC.fail = art1;
  finish();
  store.checkpoint(fish, 45'000, true);
  expect(store.error() == LifeStore::Error::Export && !fish.dirty() && !store.exported(),
         "BMP failure is distinct from a failed journal write");
  finish();
  SD_MMC.fail.clear();
  store.checkpoint(fish, 90'000, true);
  expect(store.exported() == 1 && !SD_MMC.exists(art2), "an older failed export gets priority");
  store.checkpoint(fish, 93'000, true);
  const auto& bmp = SD_MMC.files.at(art1);
  expect(store.exported() == 2 && bmp.size() == 3126 && bmp[0] == 'B' && bmp[1] == 'M' &&
         SD_MMC.files.at(art2) != bmp, "two valid distinct bitmap files");
  const auto original = bmp;
  SD_MMC.files[art1][58] ^= 8;
  const auto writes = SD_MMC.writes;
  World loaded;
  LifeStore recovery;
  recovery.load(loaded, true);
  recovery.checkpoint(loaded, 1'000, true);
  recovery.checkpoint(loaded, 4'000, true);
  expect(loaded.memory().completed == 2 && recovery.exported() == 2 && SD_MMC.writes == writes + 1 &&
         bmp == original, "restart repairs corrupted BMP without rewriting valid art");
  SD_MMC.files[slotA][0] ^= 1;
  SD_MMC.files[slotB][0] ^= 1;
  LifeStore damaged;
  World temp;
  damaged.load(temp, true);
  temp.begin(day, 7);
  damaged.checkpoint(temp, 100, true);
  expect(damaged.error() == LifeStore::Error::Damaged && SD_MMC.writes == writes + 1,
         "two damaged slots are preserved");
}

void testLifeJournal() {
  using namespace codex::life;
  using codex::firmware::LifeStore;
  constexpr Time first{2'000'000'000};
  // Exact old little-endian LIF1 record. CRC independently computed with zlib.
  std::array<std::uint32_t, kLegacySize / 4> legacy{};
  legacy[0] = 0x3146494c;
  legacy[1] = 21;
  legacy[2] = 101;
  legacy[3] = first.epoch;
  legacy[7] = 2;
  legacy[11] = 25;
  legacy[19] = 42;
  legacy[23] = first.epoch;
  legacy[24] = 43;
  legacy[25] = 2;
  legacy[28] = first.epoch + 300;
  legacy.back() = 0x86254985;
  const auto* bytes = reinterpret_cast<const std::uint8_t*>(legacy.data());
  SD_MMC = {};
  auto& file = SD_MMC.files["/codex-desk/life/home-a.bin"];
  file.assign(bytes, bytes + kLegacySize);
  file[190] ^= 1;
  LifeStore broken;
  World empty;
  broken.load(empty, true);
  expect(broken.error() == LifeStore::Error::Damaged, "a legacy CRC failure is not a blank first boot");
  file[190] ^= 1;
  LifeStore store;
  World world;
  store.load(world, true);
  expect(store.committed() == 21 && world.memory().valid() && world.memory().completed == 2,
         "imports a real LIF1 layout without altering its generation");
  world.begin({first.epoch + 600}, 999);
  auto& m = world.storage();
  const auto& j = m.journal;
  expect(m.random == 101 && m.birthday == first.epoch && m.clock_minutes == 25 &&
      j.days == 1 && j.selections == 1 && j.panel(0)->seed == 42 &&
      j.entry()->paintings == 2 && j.entry()->pages == 0 && !j.panel(1),
      "only known paintings are recovered, same date never earns two panels");
  world.invite(Activity::Gallery);
  expect(!world.hasGallery() && world.action() != Activity::Gallery, "a blank gallery is not shown");
  expect(std::string(eventName({0, 10})) == "完成了一幅画", "old event meanings survive new rooms");
  // Jump over unpowered days. The chapter needs two more real painting dates.
  auto create = [&](unsigned day) {
    const Time t{first.epoch + day * 86400};
    world.tick(1000, t, false, false);
    world.invite(Activity::Sketch);
    for (unsigned i = 0; i < 40; ++i) world.tick(1000, t, false, false);
  };
  create(3);
  expect(j.days == 2 && j.panels() == 2 && !j.panel(2) && !j.entry(2),
         "offline days add no milestones");
  create(4);
  expect(j.panels() == 3 && j.panel(2) && j.panel(0)->motif != j.panel(1)->motif &&
      j.panel(1)->motif != j.panel(2)->motif && j.panel(0)->motif != j.panel(2)->motif,
      "three active days choose complementary motifs for a panorama");
  for (int i = 0; i < 12; ++i) world.tick(1000, {first.epoch + 4 * 86400}, false, false);
  expect(world.hasGallery() && world.action() == Activity::Gallery &&
         std::string(eventName(*m.recent())) == "在阁楼看展", "she opens the loft herself after three real selections");
  for (int i = 0; i < 5; ++i) store.checkpoint(world, 100 + 3000 * i, true);
  const auto& sea = SD_MMC.files.at("/codex-desk/life/sea-01.bmp");
  expect(store.caughtUp(m) && store.series() == 1 && sea.size() == 9270 && sea[18] == 96 &&
         sea[22] == 32, "a three-day project becomes a verified 96 by 32 BMP");
  bool same = true;
  for (int i = 0; i < 3; ++i) {
    const auto& bmp = SD_MMC.files.at(i == 0 ? "/codex-desk/life/art-01.bmp" :
        i == 1 ? "/codex-desk/life/art-03.bmp" : "/codex-desk/life/art-04.bmp");
    for (int y = 0; y < 32; ++y)
      same &= std::memcmp(&sea[54 + y * 288 + i * 96], &bmp[54 + y * 96], 96) == 0;
  }
  expect(same, "every row matches the three selected artworks in chronological order");
  World later;
  LifeStore restart;
  restart.load(later, true);
  expect(later.memory().valid() && later.memory().journal.selections == 3 &&
         later.memory().journal.panel(0)->seed == 42, "newer journal wins over LIF1 on reboot");
  create(5);
  expect(j.panels() == 1 && j.panels(1) == 3 && j.panel(0, 1)->seed == 42,
         "a new volume retains the previous three panels");
  for (unsigned day = 6; day <= 62; ++day) create(day);
  for (int i = 0; i < 55; ++i) store.checkpoint(world, 50'000 + 3000 * i, true);
  expect(j.days == 61 && j.selections == 61 && j.panels() == 1 && j.panels(5) == 3 &&
         !j.panels(6) && !j.entry(kDiaryDays) && !j.pick(kPicks) && !m.latest(kAlbum) &&
         store.caughtUp(m) && m.valid(), "bounded journals, artworks and volumes survive wraparound");

  Journal preferences;
  auto p = *j.panel(0);
  p.palette = 3;
  preferences.collect(p, 100);
  expect(preferences.favoritePalette() < 0, "one painting cannot establish a taste");
  preferences.collect(p, 101);
  expect(preferences.favoritePalette() == 3, "repeated daily selections establish a taste");
  p.palette = 2;
  preferences.collect(p, 102);
  preferences.collect(p, 103);
  expect(preferences.favoritePalette() < 0 && !preferences.open(100), "ties and clock rollback are handled");

  World power;
  power.begin(first, 3);
  power.invite(Activity::Sketch);
  for (int i = 0; i < 6; ++i) power.tick(1000, first, false, false);
  const auto draft = power.memory().draft.seed;
  for (int i = 0; i < 180; ++i) power.tick(1000, first, false, false, true);
  expect(power.action() == Activity::Rest && power.memory().work_ms == 6000,
         "the board can conserve energy without losing a draft");
  for (int i = 0; i < 8; ++i) power.tick(1000, first, false, false);
  expect(power.action() == Activity::Sketch && power.memory().draft.seed == draft &&
         power.memory().work_ms > 6000, "charging resumes the same draft");
}

void testShellGame() {
  using namespace codex::life;
  bool solved = true, no_peek = true;
  for (unsigned seed = 1; seed <= 1024; ++seed) {
    ShellGame game;
    game.deal(seed);
    for (unsigned i = 0; i < 20 && !game.won(); ++i) {
      const auto choice = game.choose(seed + i);
      auto other = game;
      unsigned unseen = kShells;
      for (unsigned j = 0; j < kShells; ++j) {
        if (game.seen & (1U << j)) continue;
        if (unseen < kShells) std::swap(other.tiles[unseen], other.tiles[j]);
        unseen = j;
      }
      no_peek &= other.choose(seed + i) == choice;
      solved &= game.valid() && choice < kShells && game.reveal(choice, false);
      solved &= game.visible(choice) && !game.reveal(choice, true);
      game.resolve();
    }
    solved &= game.valid() && game.won() && !game.shared && !game.reveal(kShells, true);
  }
  expect(solved && no_peek, "1,024 deals finish using only remembered faces");
  ShellGame game;
  game.deal(63);
  game.reveal(2, true);
  auto second = game.choose(8);
  expect(game.shared && second != 2 && !game.visible(second), "the guest picks the first tile");
  game.reveal(second, false);
  expect(!game.reveal(4, true), "cannot flip three tiles at once");
  game.resolve();
  game.tiles[1] = 99;
  expect(!game.valid(), "bad tile ID is rejected");
}

void testPastimes() {
  using namespace codex::life;
  using codex::firmware::LifeStore;
  // LIF2 byte layout, CRC computed independently with zlib.
  std::array<std::uint32_t, kJournalSize / 4> old{};
  old[0] = 0x3246494c;
  old[1] = 75;
  old[2] = 19853;
  old[3] = 2'000'000'000;
  old[9] = 2;
  old[307] = 1;
  old[310] = 23148;
  old[312] = 2;
  old.back() = 0x5bc9a87f;
  SD_MMC = {};
  const auto* bytes = reinterpret_cast<const std::uint8_t*>(old.data());
  auto& file = SD_MMC.files["/codex-desk/life/home-a.bin"];
  file.assign(bytes, bytes + kJournalSize);
  const auto original = file;
  World world;
  LifeStore store;
  store.load(world, true);
  expect(store.committed() == 75 && world.memory().valid() && world.memory().journal.entry() &&
      world.memory().journal.entry()->pages == 2 && !world.memory().past.boats,
      "LIF2 days survive and no boats are backfilled");
  file[77] ^= 1;
  World damaged;
  LifeStore broken;
  broken.load(damaged, true);
  expect(broken.error() == LifeStore::Error::Damaged, "damaged LIF2 data stays untouched");
  old[9] = old[312] = 0;
  old[311] = 2;  // Two paintings in the journal but none in the album.
  old.back() = 0xe65ba4d5;
  file.assign(bytes, bytes + kJournalSize);
  LifeStore inconsistent;
  inconsistent.load(damaged, true);
  expect(inconsistent.error() == LifeStore::Error::Damaged, "reject inconsistent LIF2 even with a good CRC");
  file = original;
  constexpr auto backup = "/codex-desk/life/backup-v2-0000004b.bin";
  SD_MMC.fail = backup;
  world.begin({2'000'000'000}, 45);
  store.checkpoint(world, 1000, true);
  expect(store.error() == LifeStore::Error::Backup && file == original && world.dirty() &&
      !SD_MMC.exists("/codex-desk/life/home-b.bin"), "a short backup does not rotate either slot");
  SD_MMC.fail.clear();
  store.checkpoint(world, 16'500, true);
  expect(store.backupGeneration() == 75 && store.committed() == 76 &&
      SD_MMC.files.at(backup) == original && file == original,
      "retry preserves the exact legacy bytes before the first new checkpoint");
  world.touch(true);
  store.checkpoint(world, 20'000, true);
  expect(store.committed() == 77 && file != original && SD_MMC.files.at(backup) == original,
      "the independent backup survives rotation of both normal slots");

  SD_MMC = {};
  const Time morning{21000U * 86400U + 3600U};
  World fish;
  LifeStore card;
  card.load(fish, true);
  fish.begin(morning, 42);
  unsigned now = 0;
  auto run = [&](World& w, unsigned seconds, bool blocked = false) {
    for (unsigned i = 0; i < seconds; ++i)
      w.tick(1000, {morning.epoch + ++now}, false, blocked);
  };
  while (fish.action() != Activity::Fold && now < 600) run(fish, 1);
  run(fish, 31);
  const auto& past = fish.memory().past;
  const auto source = past.folding.source.seed;
  expect(fish.memory().page == 1 && source && past.folding_ms == 31'000 &&
         source == fish.memory().latest()->seed, "first poem and actual art inspire a boat");
  run(fish, 120, true);
  expect(past.folding_ms == 31'000, "a call suspends the project");
  card.checkpoint(fish, now * 1000, true);
  World again;
  LifeStore reopened;
  reopened.load(again, true);
  again.begin({morning.epoch + now}, 81);
  run(again, 35);
  const auto& m = again.memory();
  const auto* boat = m.past.boat();
  expect(boat && boat->source.seed == source && !boat->verse && boat->finished &&
      m.notes() && m.notes()->boat == 1 && !m.past.boat(1) && !m.past.folding_ms,
      "restart folds the remaining 29 seconds without inventing an extra boat");
  expect(!again.sign(1) && again.sign(0) && !again.sign(0), "signing a real boat is optional and idempotent");
  again.invite(Activity::Sketch);
  expect(m.draft.stars && !m.past.pending_star, "the next new work includes the guest star");
  run(again, 41);
  again.invite(Activity::Play);
  expect(again.flip(5) && !again.flip(5), "a guest can join but cannot double flip a tile");
  reopened.checkpoint(again, now * 1000, true);
  LifeStore restored;
  World both;
  restored.load(both, true);
  both.begin({morning.epoch + now}, 27);
  run(both, 6);
  expect(both.action() == Activity::Play && both.memory().past.shells.first == 5 &&
      both.memory().past.boat() && both.memory().past.boat()->signed_star, "guest move and signed boat survive restart");
  run(both, 130);
  const auto* note = both.memory().notes();
  expect(note && note->games == 1 && note->together == 1 && !both.memory().past.shells.active(),
      "one shared game finishes without further input");
  auto bad = both.memory();
  bad.past.shells.first = 10;
  bad.seal();
  expect(!bad.valid(), "invalid shell state is rejected even with a current CRC");

  for (unsigned seed : {42U, 38752U, 85109U}) {
    World alone;
    alone.begin(morning, seed);
    now = 0;
    unsigned saves = 0;
    for (unsigned s = 0; s < 14 * 3600; ++s) {
      run(alone, 1);
      if (alone.dirty()) {
        ++saves;
        alone.saved();
      }
    }
    const auto& day = alone.memory();
    expect(day.page > 0 && day.page <= 6 && day.past.boats == 1 && saves < 800 &&
        day.notes() && day.notes()->games > 0 && !day.notes()->together && day.notes()->written,
        "an unattended day produces one boat, independent games and a bounded reading journal");
  }
}

void testLifeAgreement() {
  using namespace codex::life;
  using codex::firmware::LifeStore;
  constexpr Time morning{1797296400};
  constexpr auto a = "/codex-desk/life/home-a.bin";
  constexpr auto b = "/codex-desk/life/home-b.bin";
  constexpr auto backup = "/codex-desk/life/backup-v3-0000007b.bin";
  // LIF3 laid out independently of the new structs. CRC verified with node:zlib.
  std::array<std::uint32_t, kPastimesSize / 4> old{};
  old[0] = 0x3346494c;
  old[1] = 123;
  old[2] = 789;
  old[3] = old[23] = 2'000'000'000;
  old[7] = old[307] = old[311] = 1;
  old[19] = 626;
  old[310] = 23148;
  old[621] = old[622] = kShells;
  old.back() = 0x93a207b6;
  SD_MMC = {};
  const auto* data = reinterpret_cast<const std::uint8_t*>(old.data());
  const TestCard::Bytes bytes(data, data + kPastimesSize);
  SD_MMC.files[a] = bytes;
  World previous;
  LifeStore upgrading;
  upgrading.load(previous, true);
  expect(upgrading.committed() == 123 && previous.memory().valid() && previous.memory().latest() &&
         previous.memory().latest()->seed == 626, "exact LIF3 layout with independent checksum imports");
  previous.begin({2'000'000'000}, 8);
  SD_MMC.fail = backup;
  upgrading.checkpoint(previous, 1'000, true);
  expect(upgrading.error() == LifeStore::Error::Backup && SD_MMC.files[a] == bytes && !SD_MMC.exists(b),
         "a failed legacy backup leaves both slots alone");
  SD_MMC.fail.clear();
  SD_MMC.corrupt_read = backup;
  upgrading.checkpoint(previous, 16'500, true);
  expect(upgrading.error() == LifeStore::Error::Backup && SD_MMC.files[a] == bytes && !SD_MMC.exists(b),
         "old bytes must read back exactly before migration");
  SD_MMC.corrupt_read.clear();
  upgrading.checkpoint(previous, 32'000, true);
  expect(upgrading.committed() == 124 && SD_MMC.files[a] == bytes && SD_MMC.files[backup] == bytes &&
         SD_MMC.files[b].size() == sizeof(Memory), "V4 is durable and original version remains recoverable");
  World upgraded;
  LifeStore reopened;
  reopened.load(upgraded, true);
  expect(reopened.committed() == 124 && reopened.backupGeneration() == 123 &&
      upgraded.memory().latest()->seed == 626, "migration evidence and actual old art survive a reboot");
  SD_MMC.files[b].resize(40);
  World restored;
  LifeStore restore;
  restore.load(restored, true);
  expect(restored.memory().valid() && restore.committed() == 123, "a torn V4 falls back to valid V3");
  SD_MMC.files[a][32] ^= 1;
  World damaged;
  LifeStore invalid;
  invalid.load(damaged, true);
  expect(!invalid.writable(), "reject corrupted V3 alongside truncated V4");
  SD_MMC.files[a] = SD_MMC.files[backup];
  LifeStore rollback;
  rollback.load(damaged, true);
  expect(rollback.committed() == 123 && damaged.memory().valid(), "manual recovery from exact independent backup");

  SD_MMC = {};
  World w;
  LifeStore store;
  store.load(w, true);
  w.begin(morning, 123);
  store.checkpoint(w, 500, true);
  Change request;
  request.at = morning.epoch;
  std::memcpy(request.event.data(), "0123456789abcdef0123456789abcdef", 32);
  Change stale = request;
  stale.at -= 300;
  expect(!store.apply(w, request, 1000, false) && !store.apply(w, stale, 1000, true),
         "no SD bus or expired request cannot establish a promise");
  SD_MMC.fail = b;
  expect(!store.apply(w, request, 1100, true) && !w.memory().growth.agreement.pending() &&
      store.committed() == 1, "a failed write cannot publish or promise");
  SD_MMC.fail.clear();
  World fish;
  LifeStore card;
  card.load(fish, true);
  fish.begin(morning, 123);
  fish.invite(Activity::Play);
  const auto existing = fish.memory().past.shells.tiles;
  expect(card.apply(fish, request, 2000, true) && card.committed() == 2 &&
      card.agreement().state == Promise::NextDeal && fish.memory().past.shells.tiles == existing &&
      !card.apply(fish, request, 2100, true), "new agreement persists once and excludes current game");
  unsigned now = 0;
  const auto advance = [&](World& who, unsigned seconds) {
    for (unsigned i = 0; i < seconds; ++i) who.tick(1000, {morning.epoch + ++now}, false, false);
  };
  for (unsigned t = 0; t < 300 && fish.memory().past.shells.active(); ++t) advance(fish,1);
  expect(!fish.memory().past.shells.active() && fish.memory().growth.agreement.state == Promise::NextDeal,
      "old game can finish normally");
  fish.invite(Activity::Play);
  const auto deal = fish.memory().past.shells.tiles;
  for (unsigned i = 0; i < 180 && !fish.memory().growth.agreement.parked(); ++i) advance(fish,1);
  const auto& game = fish.memory().past.shells;
  expect(fish.memory().growth.agreement.parked() && game.tiles == deal && __builtin_popcount(game.matched) == 6 &&
      fish.action() != Activity::Play && !game.shared, "third pair resolves, original deal pauses, she leaves");
  card.checkpoint(fish, now * 1000, true);
  expect(card.agreement().parked() && !fish.dirty(), "parked deal is durable");
  const auto checkpoint = SD_MMC;
  const auto held = fish.memory();
  std::vector<unsigned> last;
  for (unsigned i = 0; i < kShells; ++i) if (!game.visible(i)) last.push_back(i);
  if (last.size() != 2) { expect(false, "two cards left"); return; }
  const unsigned at = now;
  advance(fish, 3600);
  expect(game.tiles == deal && !game.won() && !game.shared && fish.memory().completed > held.completed &&
      fish.memory().past.boats > held.past.boats, "holding two cards cannot occupy an entire day");
  while (fish.sleeping() && now < 7200) advance(fish,1);
  fish.invite(Activity::Play);
  expect(fish.flip(last[0]) && !fish.flip(last[0]) && !game.shared && game.first == kShells,
      "one look is transient, no joint move or auto flip");
  advance(fish,31);
  expect(fish.guestCard() == kShells && fish.action() != Activity::Play &&
      fish.memory().growth.agreement.parked(), "after a short visit both are concealed again");
  fish.invite(Activity::Play);
  expect(fish.flip(last[0]) && fish.leaveTable() && fish.guestCard() == kShells &&
      fish.memory().growth.agreement.parked(), "explicit departure leaves no partial contribution");
  fish.invite(Activity::Play);
  expect(fish.flip(last[0]) && fish.flip(last[1]) && !fish.flip(last[1]) &&
      fish.memory().growth.agreement.state == Promise::Kept && fish.memory().notes()->together == 1,
      "two different guest taps alone can finish the parked pair");
  card.checkpoint(fish, now * 1000, true);
  World again;
  LifeStore restart;
  restart.load(again, true);
  again.begin({morning.epoch + now}, 91);
  advance(again,90);
  expect(again.memory().notes()->together == 1 && restart.agreement().state == Promise::Kept,
      "winning restart does not count twice");

  SD_MMC = checkpoint;
  World waiting;
  LifeStore paused;
  paused.load(waiting, true);
  now = at;
  waiting.begin({morning.epoch + now}, 77);
  advance(waiting, 7);
  expect(waiting.action() != Activity::Play && waiting.memory().past.shells.tiles == deal,
      "a parked deal is not required recovery work after boot");
  World cancelled = waiting;
  cancelled.invite(Activity::Play);
  expect(cancelled.leaveTable(true) && cancelled.memory().growth.agreement.state == Promise::Released,
      "release through the room");
  auto release = request;
  release.kind = Change::Kind::Release;
  release.at = morning.epoch + now;
  release.expected = 1;
  auto wrong = release;
  wrong.event[0] = '9';
  expect(!paused.apply(waiting, wrong, 2000, true) && paused.apply(waiting, release, 2200, true) &&
      !paused.apply(waiting, release, 2300, true), "cancellation is scoped to one revision and event");
  request.event[0] = '8';
  request.expected = 1;
  request.at = release.at;
  expect(paused.apply(waiting, request, 2400, true) && !paused.apply(waiting, release, 2500, true) &&
      paused.agreement().revision == 2, "a late release cannot cancel a newer promise");
  World uncertain;
  uncertain.storage() = held;
  uncertain.begin({}, 15);
  uncertain.invite(Activity::Play);
  expect(!uncertain.flip(last[0]) && uncertain.leaveTable(true) &&
      uncertain.memory().growth.agreement.state == Promise::Released,
      "an unknown clock permits manual release but cannot resolve a reserved card");
  World shifted;
  shifted.storage() = held;
  shifted.begin({held.growth.agreement.until - 1, -180}, 15);
  shifted.tick(1000, {held.growth.agreement.until - 1, -180}, false, false);
  expect(shifted.memory().growth.agreement.parked(), "a new time zone never moves the absolute deadline");
  shifted.tick(1000, {held.growth.agreement.until, -180}, false, false);
  expect(shifted.memory().growth.agreement.state == Promise::Expired, "original expiry is kept across a time zone change");
  World expired;
  expired.storage() = held;
  const Time deadline{held.growth.agreement.until};
  expect(deadline.hour() == 22 && deadline.local() / 86400 == morning.local() / 86400 + 1,
         "until 22:00 on the following local day");
  expired.begin({deadline.epoch - 1}, 5);
  expired.invite(Activity::Play);
  expired.flip(last[0]);
  expired.tick(1000, deadline, false, false);
  expect(expired.memory().growth.agreement.state == Promise::Expired && !expired.memory().past.shells.shared &&
      expired.guestCard() == kShells && !expired.memory().growth.last_joint_day,
      "expiry after a single look creates no joint finish");
  auto bad = held;
  bad.past.shells.matched = 0;
  bad.seal();
  expect(!bad.valid(), "structurally invalid parked state rejected even with a valid checksum");
}

void testLifeGoals() {
  using namespace codex::life;
  using codex::firmware::LifeStore;
  constexpr unsigned start = 1797296400; // 09:00
  constexpr unsigned date = (start + 480 * 60) / 86400;
  const auto setup = [](bool alternative, bool diverse = false, unsigned at = start) {
    World w;
    auto& m = w.storage();
    m.random = 7;
    m.page = 4;
    m.clock_minutes = 15;
    for (unsigned i = 0; i < 3; ++i) {
      const unsigned color = alternative && i == 0 ? 1 : 2;
      const unsigned finished = start - (3 - i) * 86400;
      Picture art{20 + i, Motif::Whale, color, 0, finished};
      m.paintings[m.completed++] = art;
      m.journal.collect(art, date - 3 + i);
      if (diverse) art.palette = i;
      m.past.shelf[m.past.boats++] = {art, 3, finished + 100};
    }
    m.past.last_game = at;
    m.today = date;
    w.begin({at}, 42);
    return w;
  };
  const auto until = [](World& w, unsigned& now, auto stop, unsigned limit = 1500) {
    for (unsigned i = 0; i < limit && !stop(); ++i) w.tick(1000, {++now}, false, false);
    return stop();
  };
  auto older = setup(true), missing = setup(false), diverse = setup(true, true);
  unsigned selected_at = start;
  for (World* w : {&older, &missing, &diverse}) {
    unsigned now = start;
    expect(until(*w, now, [&]() { return w->memory().growth.project.active(); }),
           "initial project chosen using available materials");
    if (w == &older) selected_at = now;
    else expect(now == selected_at, "same starting time for all three materials");
  }
  const auto& choice = older.memory().growth.project;
  expect(choice.aim == Aim::Skies && choice.step == Step::Fold && choice.source == 20 &&
      older.memory().latest()->seed == 22, "a matching older sheet is chosen ahead of the latest");
  expect(missing.memory().growth.project.step == Step::Paint &&
      missing.memory().growth.project.aim == Aim::Skies, "without an older match try painting");
  expect(diverse.memory().growth.project.aim == Aim::Verse && diverse.memory().growth.project.step == Step::Read,
      "three different colors already present, choose a different goal");
  unsigned now = selected_at;
  expect(until(older, now, [&]() { return older.memory().past.boats == 4; }) &&
      older.memory().past.boat()->source.seed == 20 && choice.attempts == 1 && !choice.outcome,
      "the actual boat, not just the caption, uses the old painting, one different color is not yet three");
  now = start + 86400;
  older.tick(1000, {now}, false, false);
  expect(until(older, now, [&]() { return older.memory().past.boats == 5; }, 5000) &&
      choice.step == Step::Done && choice.outcome == 5 &&
      choice.source == older.memory().past.boat()->source.seed,
      "a later boat actually makes the third color");
  now = selected_at;
  expect(until(diverse, now, [&]() { return diverse.memory().past.boats == 4; }) &&
      diverse.memory().past.boat()->verse != diverse.memory().past.boat(1)->verse &&
      diverse.memory().growth.project.step == Step::Done, "reading changes the verse before folding");

  now = start + 10 * 3600;
  auto night = setup(false, false, now);
  const auto& ng = night.memory().growth;
  expect(until(night, now, [&]() { return ng.project.step == Step::Daylight; }) &&
      ng.project.attempts == 1 && ng.change == 1 && ng.material == Material::Setback,
      "a real night color collision counts once and waits for daylight");
  auto snapshot = night.memory();
  snapshot.seal();
  expect(snapshot.valid(), "setback survives checksum validation");
  World resume;
  resume.storage() = snapshot;
  resume.begin({now + 120}, 10);
  now += 120;
  until(resume, now, [] { return false; }, 500);
  const auto& retried = resume.memory().growth.project;
  expect(retried.step == Step::Daylight && retried.attempts == 1, "no busy retry or failure on reboot");
  now = start + 86400;
  resume.tick(1000, {now}, false, false);
  expect(until(resume, now, [&]() { return resume.memory().past.boats == 4; }) &&
      resume.memory().past.boat()->source.palette != 2, "next awake period changes the method");
  // Seed only the previous attempt count. The night picture must actually finish.
  for (unsigned previous : {2U, 3U}) {
    unsigned evening = start + 10 * 3600;
    auto challenge = setup(false, false, evening);
    auto& project = challenge.storage().growth.project;
    expect(until(challenge, evening, [&]() { return project.step == Step::Paint; }),
        "the same night needs a new color");
    project.attempts = previous;
    const auto result = previous == 2 ? Step::Shelved : Step::Dropped;
    expect(until(challenge, evening, [&]() { return project.step == result; }) &&
        project.attempts == previous + 1 && !project.outcome && challenge.memory().completed == 4,
        "a repeated color can put a project aside or end it without credit");
    auto held = challenge.memory();
    held.seal();
    expect(held.valid(), "shelving and dropping both survive validation");
    for (bool fresh : {false, true}) {
      unsigned morning = start + 86400;
      World next;
      next.storage() = held;
      if (fresh) {
        auto& m = next.storage();
        Picture art{91, Motif::Whale, 1, 0, morning};
        m.paintings[m.completed++ % kAlbum] = art;
        m.journal.collect(art, date + 1);
      }
      next.begin({morning}, 42);
      expect(until(next, morning, [&]() { return next.action() == Activity::Window; }) &&
          until(next, morning, [&]() { return next.action() != Activity::Window; }),
          "a new day reaches the first choice after looking outside");
      const auto& choice = next.memory().growth.project;
      if (result == Step::Shelved) {
        expect(choice.attempts == 3 && !choice.outcome &&
            (fresh ? choice.step == Step::Fold && choice.source == 91 : choice.step == Step::Shelved),
            "only a suitable new picture can resume the shelved project on the next morning");
      } else {
        expect((choice.aim != Aim::Skies || choice.step == Step::Dropped) && !choice.outcome,
            "a discarded plan does not automatically return with a new date or picture");
      }
    }
  }

  Growth habits;
  for (int i = 0; i < 3; ++i) {
    habits.newDay(1);
    habits.chose(Activity::Tea);
    habits.chose(Activity::Shell);
    habits.colors.back() = 3;
    expect(habits.preference(Activity::Tea) == (i == 2) && !habits.preference(Activity::Shell) &&
        habits.favoritePalette() == (i == 2 ? 2 : -1), "only distinct days can form a preference");
  }
  habits.newDay(14);
  expect(!habits.preference(Activity::Tea) && habits.favoritePalette() == -1, "old habits fade over unpowered days");
  auto invited = setup(false);
  invited.invite(Activity::Sketch);
  expect(!invited.memory().growth.colors.back() && !invited.memory().growth.own_draft &&
      !night.memory().growth.colors.back(), "an invitation and a forced night palette are not preferences");

  auto idea = setup(true, true);
  auto& g = idea.storage().growth;
  g.experience(Material::Boat, start);
  Change request;
  request.kind = Change::Kind::Idea;
  request.at = start;
  request.expected = g.change;
  request.idea.need = Need::Travel;
  request.idea.experiment = Aim::Starlight;
  std::strcpy(request.idea.title.data(), "坐纸船去找海的另一头");
  SD_MMC = {};
  LifeStore card;
  card.load(idea, true);
  card.checkpoint(idea, 1000, true);
  auto distant = request;
  distant.idea.experiment = Aim::None;
  Memory wishOnly;
  expect(idea.prepare(wishOnly, distant), "a dream need not come with an achievable experiment");
  wishOnly.seal();
  expect(wishOnly.valid(), "a dream without a next step survives a restart");
  World waiting;
  waiting.storage() = wishOnly;
  waiting.begin({start}, 31);
  unsigned morning = start;
  const auto& wish = waiting.memory().growth;
  expect(until(waiting, morning, [&]() { return waiting.memory().past.boats == 4; }) &&
      wish.dream.title == distant.idea.title && !wish.dream.explored && !wish.dream.reconsidered &&
      wish.project.why != Reason::Idea && !waiting.reconsider(Need::Compose),
      "ordinary projects continue without granting a capability or claiming a distant dream");
  auto stale = request;
  stale.expected = 0;
  auto unsafe = request;
  std::strcpy(unsafe.idea.title.data(), "海船\nURL");
  expect(!card.apply(idea, unsafe, 2000, true) && !card.apply(idea, stale, 2000, true) &&
      card.apply(idea, request, 2000, true) && !card.apply(idea, request, 2100, true) &&
      g.dream_origin == Material::Boat && g.dreamed_at == start && g.change == 1,
      "a timely bounded proposal can be persisted once without generating a second event");
  World dreaming;
  LifeStore restored;
  restored.load(dreaming, true);
  dreaming.begin({start}, 31);
  now = start;
  const auto& dream = dreaming.memory().growth;
  expect(until(dreaming, now, [&]() { return dream.dream.explored; }) &&
      dream.project.step == Step::Done && dream.project.why == Reason::Idea &&
      dreaming.memory().past.boat()->source.stars && !dream.dream.reconsidered &&
      dream.change == 1 && dream.dream.title == request.idea.title, "a real starry boat does not count as a voyage");
  expect(!dreaming.reconsider(Need::Build) && dreaming.reconsider(Need::Travel) &&
      !dreaming.reconsider(Need::Travel) && dream.change == 2 && dream.material == Material::Capability,
      "only the actual new capability can reopen a dream, once");
  auto incomplete = dreaming.memory();
  incomplete.growth.dream.title[5] = 0;
  incomplete.seal();
  expect(!incomplete.valid(), "malformed UTF-8 dream cannot be restored");
}

void testGcmChunks() {
  codex::GcmChunkBuffers buffers;
  for (const std::size_t size : {1U, 15U, 16U, 17U, 4095U, 4096U, 4097U, 8193U, 524288U}) {
    std::vector<std::uint8_t> input(size), output(size + 1U, 0xa5);
    for (std::size_t i = 0; i < size; ++i) input[i] = static_cast<std::uint8_t>(i);
    std::vector<std::size_t> chunks;
    bool internal_only = true;
    int result = 0;
    const auto ok = codex::transformGcmChunks(input.data(), size, output.data(), buffers,
        [&](const std::uint8_t* in, std::size_t count, std::uint8_t* out,
            std::size_t capacity, std::size_t& written) {
          internal_only = internal_only && in == buffers.input.data() &&
              out == buffers.output.data() && capacity >= count;
          chunks.push_back(count);
          for (std::size_t i = 0; i < count; ++i) out[i] = in[i] ^ 0x5a;
          written = count;
          return 0;
        },
        [](std::uint8_t*, std::size_t, std::size_t& written) {
          written = 0;
          return 0;
        }, result);
    bool matches = output[size] == 0xa5;
    for (std::size_t i = 0; i < size; ++i) matches = matches && output[i] == (input[i] ^ 0x5a);
    for (std::size_t i = 0; i + 1U < chunks.size(); ++i) {
      internal_only = internal_only && chunks[i] == 4096U;
    }
    expect(ok && result == 0 && matches && internal_only && chunks.back() <= 4096U,
        "GCM chunks preserve bytes and bounded internal buffers at size " + std::to_string(size));
  }
  std::array<std::uint8_t, 17> input{}, output{};
  int result = 0;
  bool finished = false;
  auto finish = [&](std::uint8_t*, std::size_t, std::size_t& written) {
    finished = true;
    written = 0;
    return 0;
  };
  expect(!codex::transformGcmChunks(input.data(), input.size(), output.data(), buffers,
      [](const std::uint8_t*, std::size_t, std::uint8_t*, std::size_t, std::size_t&) {
        return -1;
      }, finish, result) && result == -1 && !finished,
      "GCM update error is preserved and does not finish a failed message");
  expect(!codex::transformGcmChunks(input.data(), input.size(), output.data(), buffers,
      [](const std::uint8_t*, std::size_t, std::uint8_t*, std::size_t capacity, std::size_t& written) {
        written = capacity + 1U;
        return 0;
      }, finish, result) && !finished,
      "GCM rejects oversized engine output before copying");
  auto update = [](const std::uint8_t* in, std::size_t count, std::uint8_t* out,
      std::size_t, std::size_t& written) {
    written = count - 1U;
    std::memcpy(out, in, written);
    return 0;
  };
  expect(codex::transformGcmChunks(input.data(), input.size(), output.data(), buffers,
      update, [](std::uint8_t* out, std::size_t, std::size_t& written) {
        out[0] = 7;
        written = 1;
        return 0;
      }, result) && output.back() == 7,
      "GCM accepts engine buffering until finish");
  expect(!codex::transformGcmChunks(input.data(), input.size(), output.data(), buffers,
      update, finish, result), "GCM rejects truncated output");
  expect(!codex::transformGcmChunks(input.data(), input.size(), output.data(), buffers,
      update, [](std::uint8_t*, std::size_t, std::size_t&) { return -9; }, result) && result == -9,
      "GCM preserves finish errors");
  expect(!codex::transformGcmChunks(nullptr, input.size(), output.data(), buffers,
      update, finish, result), "GCM rejects null input");
  expect(!codex::transformGcmChunks(input.data(), 0, output.data(), buffers,
      update, finish, result), "GCM rejects empty messages");
}

void testAgentReadinessAndToolLeases() {
  codex::AgentTurnGeneration turns;
  const auto older_turn = turns.next();
  const auto newer_turn = turns.next();
  expect(older_turn != turns.current() && newer_turn == turns.current(),
      "accepting a new turn invalidates an unconsumed old outcome");
  turns.next();
  expect(newer_turn != turns.current(), "hang-up invalidates the current turn");
  using codex::AgentReadiness;
  expect(codex::agentReadiness(false, false, false, false, false) == AgentReadiness::Disabled,
      "disabled mode preserves Bridge behavior");
  expect(codex::agentReadiness(true, false, true, true, true) == AgentReadiness::Starting,
      "a failed worker cannot appear ready");
  expect(codex::agentReadiness(true, true, true, false, true) == AgentReadiness::NeedsKeys,
      "speech key is required for free voice conversation");
  expect(codex::agentReadiness(true, true, true, true, false) == AgentReadiness::NeedsWifi,
      "standalone network availability is separate from Bridge availability");
  const auto ready = codex::agentReadiness(true, true, true, true, true);
  expect(ready == AgentReadiness::Ready, "configured Wi-Fi board is independently ready");
  expect(std::string(codex::agentStatusText(ready, false, false, false, "")) == "独立助手待命",
      "ready standalone board does not say device offline");
  expect(std::string(codex::agentStatusText(ready, true, false, true, "old-error")) == "通话中 · 我在听",
      "new recording takes precedence over an old failure");
  expect(std::string(codex::agentStatusText(ready, false, true, false, "")) == "通话中 · 播放回复",
      "local playback is visible without a Bridge");
  expect(std::string(codex::agentErrorText("DEEPSEEK_HTTP_401")) == "对话密钥无效，请检查配置",
      "authentication failure has a human-readable explanation");
  expect(std::string(codex::agentErrorText("SPEECH_HTTP_429")) == "请求较多，请稍后重试",
      "speech throttling is distinguished from authentication failure");
  expect(std::string(codex::agentErrorText("untrusted-server-secret")) == "暂时无法回答，请稍后重试",
      "unknown diagnostic strings are not exposed on the board");
  codex::AgentToolLease lease;
  lease.publish(2);
  expect(!lease.claim(1), "stale queued command cannot execute");
  expect(lease.claim(2), "stale command cannot erase a newer tool lease");
  expect(!lease.claim(2), "each lease executes once");
  lease.publish(4);
  lease.retire(3);
  expect(lease.claim(4), "an old timeout cannot retire a newer tool lease");
  lease.publish(5);
  lease.retire(5);
  expect(!lease.claim(5), "timed-out tool cannot execute later");
  lease.publish(6);
  lease.clear();
  expect(!lease.claim(6), "hang-up cancels queued tool execution");
  expect(!lease.claim(0), "zero is never a valid tool lease");
}

void testAnimations() {
  const std::vector<codex::Animation> animations{
      codex::Animation::Idle,
      codex::Animation::RunningRight,
      codex::Animation::RunningLeft,
      codex::Animation::Waving,
      codex::Animation::Jumping,
      codex::Animation::Failed,
      codex::Animation::Waiting,
      codex::Animation::Running,
      codex::Animation::Review,
  };
  for (std::size_t index = 0; index < animations.size(); ++index) {
    const auto& spec = codex::animationSpec(animations[index]);
    expect(spec.row == index, "animation row matches the PC Pet contract");
    expect(spec.frame_count >= 4 && spec.frame_count <= 8, "frame count is bounded");
    std::uint32_t loop_duration = 0;
    for (std::size_t frame = 0; frame < spec.frame_count; ++frame) {
      loop_duration += spec.durations_ms[frame];
    }
    expect(loop_duration >= 2'200, "animation loops keep a relaxed cadence");
  }
  expect(
      codex::animationSpec(codex::Animation::Idle).durations_ms[0] >= 2'500 &&
          codex::animationSpec(codex::Animation::Idle).durations_ms[5] >= 2'500,
      "idle animation rests before repeating its blink");
  expect(codex::lookDirectionIndex(359.0F) == 0, "359 degrees wraps to zero");
  expect(codex::lookDirectionIndex(22.6F) == 1, "look angle snaps to 22.5 degrees");

  codex::AnimationPlayer player;
  player.set(codex::Animation::Waving, 100);
  expect(player.frame(399) == 0, "animation keeps the first frame for its duration");
  expect(player.frame(400) == 1, "animation advances at the exact frame boundary");
}

void testDeskThemes() {
  using codex::DeskTheme;
  expect(
      codex::themeForLocalHour(-1) == DeskTheme::Standby &&
          codex::themeForLocalHour(0) == DeskTheme::Standby &&
          codex::themeForLocalHour(9) == DeskTheme::Standby,
      "hours before ten use the standby theme");
  expect(
      codex::themeForLocalHour(10) == DeskTheme::TidalSanctuary &&
          codex::themeForLocalHour(13) == DeskTheme::TidalSanctuary,
      "ten through thirteen use the tidal sanctuary theme");
  expect(
      codex::themeForLocalHour(14) == DeskTheme::CrimsonTheater &&
          codex::themeForLocalHour(17) == DeskTheme::CrimsonTheater,
      "fourteen through seventeen use the crimson theater theme");
  expect(
      codex::themeForLocalHour(18) == DeskTheme::AbyssalHunt &&
          codex::themeForLocalHour(23) == DeskTheme::AbyssalHunt,
      "eighteen through twenty-three use the abyssal hunt theme");
  expect(
      codex::themeForLocalHour(24) == DeskTheme::Standby &&
          std::string(codex::themeName(DeskTheme::CrimsonTheater)) == "绯红剧场",
      "invalid hours fail closed and theme labels remain stable");
}

void testAudioPlans() {
  const std::vector<codex::PresentationState> states{
      codex::PresentationState::Ready,
      codex::PresentationState::Running,
      codex::PresentationState::NeedsInput,
      codex::PresentationState::Reviewing,
      codex::PresentationState::Completed,
      codex::PresentationState::Blocked,
  };
  for (const auto state : states) {
    const auto& plan = codex::audioPlan(codex::audioCueForState(state));
    expect(
        plan.chinese_phrase != nullptr && std::strlen(plan.chinese_phrase) > 0,
        "every Codex state has an offline Chinese phrase");
    expect(
        plan.tone_count > 0 && plan.tone_count <= plan.fallback_tones.size(),
        "every Codex state has a bounded fallback tone plan");
  }
  expect(
      codex::audioPlan(codex::AudioCue::NeedsInput).tone_count == 2,
      "approval prompt keeps its distinctive double tone");
  expect(
      codex::audioPlan(codex::AudioCue::PetInstalled).chinese_phrase != nullptr,
      "Pet installation has an offline Chinese phrase");
}

void testVoiceActivity() {
  std::vector<std::int16_t> silence(640, 0);
  std::vector<std::int16_t> speech(640, 2'000);
  codex::VoiceActivityDetector detector;
  detector.begin(1'000, 20'000);
  expect(
      detector.observe(silence.data(), silence.size(), 20'999) ==
          codex::VoiceActivityResult::Listening,
      "automatic listening stays quiet before its maximum duration");
  expect(
      detector.observe(silence.data(), silence.size(), 21'000) ==
          codex::VoiceActivityResult::NoSpeechTimeout,
      "automatic listening exits quietly after twenty seconds without speech");

  detector.begin(30'000, 20'000);
  expect(
      detector.observe(speech.data(), speech.size(), 31'000) ==
          codex::VoiceActivityResult::Listening &&
          detector.heardSpeech(),
      "voice activity marks the first spoken chunk");
  expect(
      detector.observe(silence.data(), silence.size(), 33'499) ==
          codex::VoiceActivityResult::Listening,
      "voice activity waits for the full silence tail");
  expect(
      detector.observe(silence.data(), silence.size(), 33'500) ==
          codex::VoiceActivityResult::SpeechEnded,
      "voice activity ends after two and a half seconds of silence");

  detector.begin(40'000, 20'000, 1'000);
  expect(
      detector.observe(speech.data(), speech.size(), 41'000) ==
          codex::VoiceActivityResult::Listening,
      "phone voice activity begins with speech");
  expect(
      detector.observe(silence.data(), silence.size(), 41'999) ==
          codex::VoiceActivityResult::Listening,
      "phone voice activity preserves a short natural pause");
  expect(
      detector.observe(silence.data(), silence.size(), 42'000) ==
          codex::VoiceActivityResult::SpeechEnded,
      "phone voice activity returns after one second of silence");
}

void testModel() {
  codex::DeskModel model;
  codex::Snapshot first;
  first.revision = 2;
  first.bridge_connected = true;
  first.task_title = "最近运行任务";
  expect(model.applySnapshot(first), "first snapshot is accepted");
  expect(!model.applySnapshot(first), "duplicate revision is rejected");
  codex::Snapshot stale = first;
  stale.revision = 1;
  expect(!model.applySnapshot(stale), "stale snapshot is rejected");
  model.beginSnapshotSession();
  expect(model.hasSnapshot() && model.snapshot().revision == 2,
      "reconnecting preserves the visible snapshot until fresh data arrives");
  stale.task_title = "重启后的任务";
  expect(model.applySnapshot(stale), "new bridge session accepts a restarted revision counter");
  expect(model.snapshot().task_title == stale.task_title,
      "new session replaces the displayed task");
  expect(!model.applySnapshot(stale), "new session still rejects duplicate snapshots");
  auto older = stale;
  older.revision = 0;
  expect(!model.applySnapshot(older), "new session still rejects out-of-order snapshots");
  model.markOffline();
  expect(!model.snapshot().bridge_connected, "offline state is explicit");
  model.selectPetLocally("desk-fox");
  expect(model.snapshot().selected_pet_id == "desk-fox", "local Pet selection is immediate");
  codex::Telemetry telemetry;
  telemetry.battery_percent = 42;
  telemetry.transport = codex::TransportKind::Wifi;
  model.updateTelemetryLocally(telemetry);
  expect(
      model.snapshot().telemetry.battery_percent == 42 &&
          model.snapshot().telemetry.transport == codex::TransportKind::Wifi,
      "local hardware telemetry updates before the Bridge echoes a snapshot");
}

void testInput() {
  expect(
      !codex::touchMovedBeyondSlop({100, 100}, {104, 104}, 8),
      "small diagonal touch jitter remains a tap");
  expect(
      codex::touchMovedBeyondSlop({100, 100}, {106, 106}, 8),
      "diagonal drag exceeds the circular tap slop");
  expect(
      codex::touchMovedBeyondSlop({100, 100}, {109, 100}, 8),
      "horizontal drag is never treated as a task tap");
  expect(
      codex::touchMovedBeyondSlop({100, 100}, {100, 109}, 8),
      "vertical drag is never treated as a task tap");

  codex::InputController input;
  auto action = input.onTouch(
      codex::TouchPhase::Pressed, {240, 180}, 100, true, true);
  expect(action.type == codex::ActionType::None, "approval executes on release only");
  action = input.onTouch(
      codex::TouchPhase::Released, {240, 180}, 150, true, true);
  expect(action.type == codex::ActionType::None, "too-fast approval tap is rejected");

  input.onTouch(codex::TouchPhase::Pressed, {240, 180}, 1'000, true, true);
  action = input.onTouch(
      codex::TouchPhase::Released, {240, 180}, 1'120, true, true);
  expect(action.type == codex::ActionType::AcceptApproval, "safe press-release accepts once");
  input.onTouch(codex::TouchPhase::Pressed, {240, 180}, 1'200, true, true);
  action = input.onTouch(
      codex::TouchPhase::Released, {240, 180}, 1'320, true, true);
  expect(action.type == codex::ActionType::None, "approval cooldown prevents duplicates");

  input.onTouch(codex::TouchPhase::Pressed, {250, 100}, 3'000, false, false);
  action = input.onTouch(
      codex::TouchPhase::Released, {100, 100}, 3'300, false, false);
  expect(action.type == codex::ActionType::NextPet, "left swipe selects the next Pet");
  action = input.onButton(codex::ButtonId::Left, true, false);
  expect(action.type == codex::ActionType::DeclineApproval, "left button declines");
  action = input.onButton(codex::ButtonId::Right, true, false);
  expect(action.type == codex::ActionType::None, "unsafe approval cannot be accepted");

  codex::InputController tab5_input({
      {48, 104, 448, 496},
      {540, 554, 292, 104},
      {864, 554, 356, 104},
      {272, 352},
      96,
  });
  tab5_input.onTouch(codex::TouchPhase::Pressed, {1'000, 600}, 4'000, true, true);
  action = tab5_input.onTouch(
      codex::TouchPhase::Released, {1'000, 600}, 4'120, true, true);
  expect(
      action.type == codex::ActionType::AcceptApproval,
      "Tab5 approval layout keeps confirmation inside its large visible button");
  tab5_input.onTouch(codex::TouchPhase::Pressed, {420, 350}, 5'000, false, false);
  action = tab5_input.onTouch(
      codex::TouchPhase::Released, {180, 350}, 5'300, false, false);
  expect(
      action.type == codex::ActionType::NextPet,
      "Tab5 pet area preserves the wide swipe interaction");
}

void testPetSelectionGuard() {
  codex::PetSelectionGuard guard;
  expect(
      guard.accept("pet-a", "pet-b", 1, 1'000),
      "first Pet selection is accepted");
  expect(
      !guard.accept("pet-b", "pet-a", 1, 4'000),
      "same-direction two-Pet bounce is rejected");
  expect(
      guard.accept("pet-b", "pet-a", -1, 4'100),
      "opposite-direction selection remains immediately available");

  codex::PetSelectionGuard multi_pet_guard;
  expect(
      multi_pet_guard.accept("pet-a", "pet-b", 1, 10'000),
      "multi-Pet traversal accepts its first step");
  expect(
      multi_pet_guard.accept("pet-b", "pet-c", 1, 10'100),
      "multi-Pet traversal accepts a distinct next target");

  codex::PetSelectionGuard timeout_guard;
  expect(
      timeout_guard.accept("pet-a", "pet-b", 1, 20'000),
      "repeat timeout starts from an accepted selection");
  expect(
      timeout_guard.accept("pet-b", "pet-a", 1, 26'000),
      "same-direction return is accepted after the repeat window");
}

void testReconnectAndSequence() {
  codex::HeartbeatAttemptGate heartbeat;
  expect(!heartbeat.due(999, 0, 1000), "heartbeat waits for idle interval");
  expect(heartbeat.due(1000, 0, 1000), "first idle heartbeat attempts a send");
  bool bounded = true;
  for (std::size_t i = 0; i < 100000; ++i) {
    bounded = bounded && !heartbeat.due(1001 + i % 999, 0, 1000);
  }
  expect(bounded, "100,000 failed-send polls cannot create a heartbeat retry flood");
  expect(heartbeat.due(2000, 0, 1000), "failed heartbeat retries at the next interval");
  expect(!heartbeat.due(2500, 2400, 1000), "normal outgoing traffic suppresses a heartbeat");
  expect(heartbeat.due(3400, 2400, 1000), "heartbeat resumes after recent traffic becomes idle");
  heartbeat.reset();
  expect(heartbeat.due(1000, 0, 1000), "new session resets heartbeat attempt pacing");

  codex::ReconnectSchedule reconnect;
  const std::vector<std::uint32_t> expected{
      1'000, 2'000, 4'000, 8'000, 16'000, 30'000, 30'000};
  for (const auto delay : expected) {
    expect(reconnect.nextDelayMs() == delay, "reconnect delay follows the bounded schedule");
  }
  reconnect.reset();
  expect(reconnect.nextDelayMs() == 1'000, "reconnect schedule resets after success");

  codex::SequenceWindow window;
  expect(
      window.observe(1, false).status == codex::SequenceStatus::Accepted,
      "first sequence is accepted");
  expect(
      window.observe(1, false).status == codex::SequenceStatus::Duplicate,
      "duplicate sequence is detected");
  expect(
      window.observe(3, false).status == codex::SequenceStatus::Gap,
      "incremental gap is rejected");
  expect(
      window.observe(3, true).status == codex::SequenceStatus::Accepted,
      "snapshot crosses a gap");

  codex::CommandDeduplicator dedupe(2);
  expect(dedupe.accept("one"), "first command executes");
  expect(!dedupe.accept("one"), "duplicate command does not execute");
  expect(dedupe.accept("two") && dedupe.accept("three"), "bounded history accepts new commands");
  expect(dedupe.accept("one"), "evicted command can be accepted in a later session window");
}

void testResources() {
  codex::PointerSlotState first_pointer{true, 1};
  codex::PointerSlotState second_pointer;
  expect(
      codex::newestPointerSlot(first_pointer, second_pointer) == 0 &&
          codex::nextPointerWriteSlot(first_pointer, second_pointer) == 1,
      "second pointer slot is updated while the first remains recoverable");
  second_pointer = {true, 2};
  expect(
      codex::newestPointerSlot(first_pointer, second_pointer) == 1 &&
          codex::nextPointerWriteSlot(first_pointer, second_pointer) == 0,
      "newest generation wins and the older slot becomes the next target");
  first_pointer = {false, 0};
  expect(
      codex::newestPointerSlot(first_pointer, second_pointer) == 1,
      "power loss while replacing one slot preserves the other active pointer");

  codex::DevicePetManifest v2;
  v2.pet_id = "desk-fox";
  v2.sprite_version = 2;
  v2.frame_count = 88;
  v2.payload_bytes = 88U * codex::kPetFrameBytes;
  expect(codex::validateDevicePetManifest(v2), "v2 RGB565 frame package is valid");
  v2.frame_count = 87;
  expect(!codex::validateDevicePetManifest(v2), "wrong frame count is rejected");

  codex::ResourceTransferTracker tracker;
  expect(tracker.begin("desk-fox", 1'000), "resource transfer starts");
  expect(tracker.accept(400, 200), "out-of-order chunk is accepted");
  expect(tracker.contains(400, 200), "exact duplicate range is detectable before writing");
  expect(!tracker.contains(400, 199), "different range is not treated as an exact duplicate");
  expect(tracker.accept(0, 400), "leading chunk is accepted");
  expect(!tracker.accept(300, 200), "overlapping chunk is rejected");
  auto missing = tracker.missingRanges();
  expect(
      missing.size() == 1 && missing[0].offset == 600 && missing[0].length == 400,
      "missing range supports resume");
  expect(tracker.accept(600, 400) && tracker.complete(), "resource completes exactly once");

  codex::ResourceTransferTracker restored;
  expect(
      restored.restore("desk-fox", 1'000, {{0, 400}, {600, 400}}),
      "persisted resource ranges restore after reboot");
  const auto restored_missing = restored.missingRanges();
  expect(
      restored_missing.size() == 1 && restored_missing[0].offset == 400 &&
          restored_missing[0].length == 200,
      "restored resource reports the exact resume gap");
  expect(
      !restored.restore("desk-fox", 1'000, {{0, 500}, {400, 100}}),
      "overlapping persisted ranges are rejected");

  codex::ResourceTransferTracker v2_transfer;
  constexpr auto v2_bytes = 88U * codex::kPetFrameBytes;
  expect(v2_transfer.begin("v2-pet", v2_bytes), "V2 resource transfer starts");
  bool v2_chunks_accepted = true;
  for (std::uint32_t offset = 0; offset < v2_bytes; offset += 3U * 1024U) {
    const auto length = std::min<std::uint32_t>(3U * 1024U, v2_bytes - offset);
    v2_chunks_accepted = v2_chunks_accepted && v2_transfer.accept(offset, length);
  }
  expect(
      v2_chunks_accepted && v2_transfer.complete(),
      "V2 resource transfer accepts sequential USB chunks without re-sorting every range");
}

std::uint32_t nextRandom(std::uint32_t& state) {
  state = (state * 1'664'525U) + 1'013'904'223U;
  return state;
}

void testStressCycles() {
  std::uint32_t random_state = 0x5eedc0deU;
  codex::PointerSlotState slots[2]{{true, 1}, {false, 0}};
  std::uint32_t generation = 1;
  bool pointer_invariant = true;
  for (std::size_t cycle = 0; cycle < 50'000; ++cycle) {
    const auto previous = codex::newestPointerSlot(slots[0], slots[1]);
    const auto target = codex::nextPointerWriteSlot(slots[0], slots[1]);
    pointer_invariant =
        pointer_invariant && previous >= 0 && target >= 0 && previous != target;
    const auto next_generation = generation + 1;
    if ((nextRandom(random_state) % 5U) == 0U) {
      slots[target] = {false, next_generation};
      pointer_invariant =
          pointer_invariant &&
          codex::newestPointerSlot(slots[0], slots[1]) == previous;
    } else {
      generation = next_generation;
      slots[target] = {true, generation};
      pointer_invariant =
          pointer_invariant &&
          codex::newestPointerSlot(slots[0], slots[1]) == target;
    }
  }
  expect(
      pointer_invariant,
      "50,000 simulated pointer writes preserve one valid active slot");

  bool transfer_invariant = true;
  for (std::size_t cycle = 0; cycle < 10'000; ++cycle) {
    codex::ResourceTransferTracker tracker;
    transfer_invariant =
        transfer_invariant && tracker.begin("stress-pet", 4'096);
    const auto first = (nextRandom(random_state) % 4U) * 1'024U;
    for (std::size_t offset_index = 0; offset_index < 4; ++offset_index) {
      const auto offset =
          ((first / 1'024U + offset_index) % 4U) * 1'024U;
      transfer_invariant =
          transfer_invariant && tracker.accept(offset, 1'024);
    }
    transfer_invariant =
        transfer_invariant && tracker.complete() &&
        !tracker.accept(512, 1'024);
  }
  expect(
      transfer_invariant,
      "10,000 out-of-order resource transfers complete without overlap");

  codex::SequenceWindow window;
  bool sequence_invariant = true;
  std::uint64_t sequence = 0;
  for (std::size_t cycle = 0; cycle < 50'000; ++cycle) {
    ++sequence;
    sequence_invariant =
        sequence_invariant &&
        window.observe(sequence, false).status ==
            codex::SequenceStatus::Accepted &&
        window.observe(sequence, false).status ==
            codex::SequenceStatus::Duplicate;
    if ((cycle % 97U) == 0U) {
      sequence += 2;
      sequence_invariant =
          sequence_invariant &&
          window.observe(sequence, true).status ==
              codex::SequenceStatus::Accepted;
    }
  }
  expect(
      sequence_invariant,
      "50,000 sequence cycles preserve duplicate and snapshot-resync rules");
}

}  // namespace

int main() {
  testUsbBackpressure();
  testLife();
  testFriendInspiration();
  testLifeStore();
  testLifeJournal();
  testShellGame();
  testPastimes();
  testLifeAgreement();
  testLifeGoals();
  testGcmChunks();
  testAgentReadinessAndToolLeases();
  testAnimations();
  testDeskThemes();
  testAudioPlans();
  testVoiceActivity();
  testModel();
  testInput();
  testPetSelectionGuard();
  testReconnectAndSequence();
  testResources();
  testStressCycles();
  if (failures != 0) {
    std::cerr << failures << " firmware core assertion(s) failed\n";
    return EXIT_FAILURE;
  }
  std::cout << "Firmware core checks passed\n";
  return EXIT_SUCCESS;
}
