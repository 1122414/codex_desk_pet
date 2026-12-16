#pragma once

#include <array>
#include <cstddef>
#include <cstdint>

namespace codex::life {

enum class Activity : std::uint8_t {
  Hello, Window, Sketch, Exhibit, Read, Listen, Rest, Sleep, Wake, Build, Gallery,
  Tea, Watch, Play, Fold, Write, Shell, Count
};
enum class Reaction : std::uint8_t { None, Wave, Ouch, Pout, Pat, Sleepy };
enum class Motif : std::uint32_t { Whale, Sail, Beacon, Count };
enum class Inspiration : std::uint8_t { None, Star, Whale, Sail, Beacon };

constexpr int kSide = 32;
constexpr unsigned kLayers = 4;
constexpr std::uint32_t kStrokeMs = 1'250;
constexpr std::uint32_t kPaintingMs = kLayers * 8 * kStrokeMs;
constexpr std::size_t kHistory = 24;
constexpr std::size_t kAlbum = 48;
constexpr std::size_t kDiaryDays = 30;
constexpr std::size_t kPicks = 18;
constexpr std::size_t kLegacySize = 1232;
constexpr std::size_t kJournalSize = 2324;
constexpr std::uint32_t kFoldMs = 60'000;
constexpr unsigned kShells = 8;

struct Picture {
  std::uint32_t seed = 0;
  Motif motif = Motif::Whale;
  std::uint32_t palette = 0;
  std::uint32_t stars = 0;
  std::uint32_t finished = 0;
};
using Pixels = std::array<std::uint16_t, kSide * kSide>;
void paint(const Picture& picture, unsigned strokes, Pixels& pixels);
std::uint16_t skyColor(const Picture& picture);
const char* title(const Picture& picture);
const char* activityName(Activity action);
const char* pageText(std::uint32_t page);

struct Event {
  std::uint32_t at = 0;
  std::uint32_t code = 0;
};

struct Day {
  std::uint32_t date = 0;
  std::uint32_t paintings = 0;
  std::uint32_t pages = 0;
  std::uint32_t listens = 0;
  std::uint32_t naps = 0;
  std::uint32_t visits = 0;
};

struct Journal {
  std::uint32_t days = 0;
  std::uint32_t selections = 0;
  std::uint32_t selected_day = 0;
  std::array<Day, kDiaryDays> entries{};
  std::array<Picture, kPicks> picks{};

  Day* open(std::uint32_t date);
  const Day* entry(unsigned ago = 0) const;
  void collect(const Picture& art, std::uint32_t date);
  const Picture* pick(unsigned ago = 0) const;
  unsigned panels(unsigned volume_ago = 0) const;
  const Picture* panel(unsigned index, unsigned volume_ago = 0) const;
  int favoritePalette() const;
};

struct ShellGame {
  std::array<std::uint8_t, kShells> tiles{};
  std::uint32_t seen = 0;
  std::uint32_t matched = 0;
  std::uint32_t first = kShells;
  std::uint32_t second = kShells;
  std::uint32_t shared = 0;

  void deal(std::uint32_t seed);
  bool active() const { return tiles[0] != 0; }
  bool won() const { return matched == (1U << kShells) - 1; }
  bool valid() const;
  bool reveal(unsigned index, bool guest);
  bool visible(unsigned index) const;
  unsigned choose(std::uint32_t random) const;
  void resolve();
};

struct Boat {
  Picture source{};
  std::uint32_t verse = 0;
  std::uint32_t finished = 0;
  std::uint32_t signed_star = 0;
};

struct DayNotes {
  std::uint32_t date = 0;
  std::uint32_t games = 0;
  std::uint32_t together = 0;
  std::uint32_t boat = 0;
  std::uint32_t written = 0;
};

struct Pastimes {
  std::uint32_t boats = 0;
  std::uint32_t folding_ms = 0;
  std::uint32_t last_read = 0;
  std::uint32_t last_game = 0;
  std::uint32_t pending_star = 0;
  Boat folding{};
  std::array<Boat, 3> shelf{};
  ShellGame shells{};
  std::array<DayNotes, kDiaryDays> log{};
  const Boat* boat(unsigned ago = 0) const;
};

// Fixed-width, little-endian on Tab5. Increment the format before changing fields.
// Recipes, not paths or executable code, travel with the resident.
struct Memory {
  std::uint32_t format = 0x3346494c;  // LIF3
  std::uint32_t generation = 0;
  std::uint32_t random = 0;
  std::uint32_t birthday = 0;
  std::uint32_t started_day = 0;
  std::uint32_t today = 0;
  std::uint32_t drawn_today = 0;
  std::uint32_t completed = 0;
  std::uint32_t work_ms = 0;
  std::uint32_t page = 0;
  std::uint32_t music = 0;
  std::uint32_t clock_minutes = 0;
  std::uint32_t clock_palette = 0;
  std::uint32_t events = 0;
  Picture draft{};
  std::array<Picture, kAlbum> paintings{};
  std::array<Event, kHistory> history{};
  Journal journal{};
  Pastimes past{};
  std::uint32_t checksum = 0;

  bool restore(std::size_t size);
  void seal();
  bool valid() const;
  const Picture* latest(unsigned ago = 0) const;
  const Event* recent(unsigned ago = 0) const;
  const DayNotes* notes(unsigned ago = 0) const;
};
const char* eventName(const Event& event);

struct Time {
  std::uint32_t epoch = 0;
  int offset_minutes = 480;
  bool known() const { return epoch > 1'700'000'000; }
  std::uint32_t local() const { return known() ? epoch + offset_minutes * 60 : 0; }
  unsigned hour() const { return local() / 3600 % 24; }
  bool bedtime() const { return known() && (hour() >= 23 || hour() < 9); }
};

class World {
 public:
  void begin(Time time, std::uint32_t entropy);
  void tick(std::uint32_t elapsed_ms, Time time, bool music_playing, bool interrupted,
            bool low_battery = false);
  void touch(bool pat = false);
  void invite(Activity action);
  bool flip(unsigned index);
  bool sign(unsigned ago);
  bool inspire(std::uint32_t after, Inspiration idea);
  void toggleTimer();
  const Memory& memory() const { return memory_; }
  Memory& storage() { return memory_; }
  Activity action() const { return action_; }
  Reaction reaction() const { return reaction_; }
  std::uint32_t age() const { return age_; }
  std::uint32_t timerMs() const { return timer_ms_; }
  unsigned strokes() const { return memory_.work_ms / kStrokeMs; }
  bool dirty() const { return dirty_; }
  void saved() { dirty_ = false; }
  const char* bubble() const;
  bool inStudio() const;
  bool hasGallery() const { return memory_.journal.selections >= 3; }
  bool sleeping() const { return action_ == Activity::Sleep || action_ == Activity::Rest; }

 private:
  void enter(Activity next);
  void decide();
  void turnPage();
  DayNotes* todayNotes();
  void chooseBreak();
  void play(unsigned elapsed);
  unsigned flip_ms_ = 0;
  Motif chooseMotif();
  void note(unsigned code);
  std::uint32_t roll();
  void say(const char* line, unsigned duration = 4'500);

  Memory memory_{};
  Inspiration inspiration_ = Inspiration::None;
  Time time_{};
  Activity action_ = Activity::Hello;
  Reaction reaction_ = Reaction::None;
  unsigned taps_ = 0;
  unsigned age_ = 0;
  unsigned duration_ = 0;
  unsigned reaction_ms_ = 0;
  unsigned speech_ms_ = 0;
  unsigned timer_ms_ = 0;
  unsigned energy_ = 8;
  const char* line_ = "";
  bool music_playing_ = false;
  bool conserving_ = false;
  bool dirty_ = false;
};

}  // namespace codex::life
