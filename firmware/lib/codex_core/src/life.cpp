#include "codex_core/life.hpp"

#include <algorithm>
#include <type_traits>

namespace codex::life {
namespace {
using A = Activity;
constexpr unsigned kActivities = static_cast<unsigned>(A::Count);
// LIF1 stored event codes 10–14. Keep these stable when adding activities.
constexpr unsigned kFinished = 10;
constexpr unsigned kMadeClock = kFinished + 1;
constexpr unsigned kTimerDone = kMadeClock + 1;
constexpr unsigned kTouch = kTimerDone + 1;
constexpr unsigned kPat = kTouch + 1;
constexpr unsigned kGallery = kPat + 1;
constexpr unsigned kFinishedBoat = 22;
static_assert(kGallery + kActivities - static_cast<unsigned>(A::Gallery) == kFinishedBoat);
constexpr unsigned kPlayed = kFinishedBoat + 1;
constexpr unsigned kTogether = kPlayed + 1;
constexpr unsigned kSigned = kTogether + 1;
constexpr const char* actions[] = {
    "打招呼", "看海", "画画", "欣赏新画", "读书", "听歌", "打盹", "睡觉", "伸懒腰", "做小钟", "看展",
    "喝茶", "眺望", "翻贝壳", "折纸船", "写手记", "听海螺"};
static_assert(sizeof(actions) / sizeof(*actions) == kActivities);

std::uint32_t crc(const Memory& mem, std::size_t size = offsetof(Memory, checksum)) {
  static_assert(std::is_trivially_copyable_v<Memory>);
  static_assert(offsetof(Memory, journal) + 4 == kLegacySize);
  static_assert(offsetof(Memory, past) + 4 == kJournalSize);
  static_assert(offsetof(Memory, growth) + 4 == kPastimesSize);
  static_assert(sizeof(Memory) == offsetof(Memory, checksum) + 4);
  const auto* bytes = reinterpret_cast<const unsigned char*>(&mem);
  std::uint32_t sum = ~0U;
  for (std::size_t i = 0; i < size; ++i) {
    sum ^= bytes[i];
    for (int bit = 0; bit < 8; ++bit)
      sum = (sum >> 1) ^ ((sum & 1U) ? 0xedb88320U : 0U);
  }
  return ~sum;
}
}  // namespace

const char* activityName(A action) {
  return action < A::Count ? actions[static_cast<unsigned>(action)] : "";
}

const char* pageText(std::uint32_t page) {
  constexpr const char* book[] = {
    "海在信封上，贴了一枚贝壳。",
    "小船把晚霞装进空口袋。",
    "鲸鱼浮出水面，换了一口月光。",
    "灯塔眨一下眼，小岛就近了一点。",
    "星星落水了。捞起来，是一尾鱼。",
    "退潮以后，沙滩上全是逗号。",
    "寄给海的信，我没写地址。",
    "我把它折成了一条船。",
    "潮水把小船推回我手边。",
    "拆开一看，多了一粒细沙。",
    "原来海回信这么快。",
    "我把回信收进了玻璃瓶。",
    "灯塔今天给自己放了假。",
    "它请月亮替它值一晚班。",
    "月亮说，好呀，可我有点弯。",
    "那就只照回家的那一半吧。",
    "另一半海，留给鲸鱼做梦。",
    "天亮时，鲸鱼吹了一声汽笛。"};
  return book[page % (sizeof(book) / sizeof(*book))];
}

const char* eventName(const Event& e) {
  if (e.code < kFinished) return actions[e.code];
  if (e.code > kGallery && e.code < kFinishedBoat)
    return actions[static_cast<unsigned>(A::Gallery) + e.code - kGallery];
  switch (e.code) {
    case kFinished: return "完成了一幅画";
    case kMadeClock: return "做好了自己的小钟";
    case kTimerDone: return "专注计时结束";
    case kTouch: return "你来打了个招呼";
    case kPat: return "你摸了摸我的头";
    case kGallery: return "在阁楼看展";
    case kFinishedBoat: return "把纸船放上窗台";
    case kPlayed: return "自己翻完了一局贝壳";
    case kTogether: return "一起翻完了一局贝壳";
    case kSigned: return "你在纸船上画了一颗星";
    default: return "";
  }
}

const Picture* Memory::latest(unsigned ago) const {
  if (ago >= completed || ago >= kAlbum) return nullptr;
  return &paintings[(completed - 1 - ago) % kAlbum];
}

const Event* Memory::recent(unsigned ago) const {
  if (ago >= events || ago >= kHistory) return nullptr;
  return &history[(events - 1 - ago) % kHistory];
}

bool Memory::restore(std::size_t size) {
  // Each extension starts where the preceding record stored its CRC.
  if (size == kLegacySize || size == kJournalSize || size == kPastimesSize) {
    const auto version = size == kLegacySize ? 1U : size == kJournalSize ? 2U : 3U;
    const auto original = version == 1 ? journal.days : version == 2 ? past.boats : growth.agreement.revision;
    if (format != 0x3046494cU + (version << 24) || original != crc(*this, size - 4)) return false;
    if (version == 1) journal = {};
    if (version <= 2) past = {};
    growth = {};
    format = 0x3446494c;
    checksum = crc(*this);
  } else if (size != sizeof(*this)) return false;
  return valid();
}

void Memory::seal() {
  ++generation;
  checksum = crc(*this);
}

bool Memory::valid() const {
  if (format != 0x3446494c || !generation || !random || crc(*this) != checksum || !growth.valid(past) ||
      work_ms >= kPaintingMs || (work_ms && !draft.seed) ||
      clock_palette >= 4 || (clock_minutes && clock_minutes != 15 && clock_minutes != 25) ||
      drawn_today > completed || music > 1) return false;
  const auto safe = [](const Picture& p) {
    return p.motif < Motif::Count && p.palette < 4 && p.stars <= 1;
  };
  if (!safe(draft)) return false;
  for (unsigned i = 0; const auto* p = latest(i); ++i)
    if (!safe(*p) || !p->seed) return false;
  if (journal.selections > completed || journal.selections > journal.days ||
      (journal.selections && !journal.selected_day)) return false;
  for (unsigned i = 0; const auto* p = journal.pick(i); ++i)
    if (!safe(*p) || !p->seed || !p->finished) return false;
  for (unsigned i = 0; const auto* day = journal.entry(i); ++i) {
    if (!day->date || day->date > 50'000 || day->paintings > completed ||
        (i && day->date >= journal.entry(i - 1)->date)) return false;
  }
  if (!past.shells.valid() || past.pending_star > 1 || past.folding_ms >= kFoldMs ||
      (past.folding_ms && !past.folding.source.seed) || !safe(past.folding.source) ||
      past.folding.finished || past.folding.signed_star || past.boats > journal.days) return false;
  for (unsigned i = 0; const auto* b = past.boat(i); ++i)
    if (!safe(b->source) || !b->source.seed || !b->finished || b->signed_star > 1) return false;
  for (const auto& n : past.log)
    if (n.together > n.games || n.boat > past.boats || n.written > 1) return false;
  for (const auto& e : history) if (e.code > kSigned) return false;
  return true;
}

std::uint32_t World::roll() {
  auto& x = memory_.random;
  x ^= x << 13;
  x ^= x >> 17;
  x ^= x << 5;
  return x;
}

void World::turnPage() {
  ++memory_.page;
  memory_.past.last_read = time_.epoch;
  if (auto* date = memory_.journal.open(time_.local() / 86400)) ++date->pages;
  dirty_ = true;
}

void World::note(unsigned code) {
  if (auto* day = memory_.journal.open(time_.local() / 86400)) {
    if (code == kPat || code == kTouch) ++day->visits;
    if (code == static_cast<unsigned>(A::Listen)) ++day->listens;
    if (code == static_cast<unsigned>(A::Rest)) ++day->naps;
  }
  memory_.history[memory_.events++ % kHistory] = {time_.epoch, code};
  dirty_ = true;
}

void World::say(const char* text, unsigned duration) {
  line_ = text;
  speech_ms_ = duration;
}

const char* World::bubble() const {
  if (reaction_ms_) {
    switch (reaction_) {
      case Reaction::Pat: return "嗯，好舒服……";
      case Reaction::Ouch: return "欸，碰到呆毛了！";
      case Reaction::Pout: return "哼，头发都乱啦。";
      case Reaction::Sleepy: return "唔……再睡五分钟。";
      default:
        if (action_ == A::Sketch) return "这笔先留着，等会儿接着画。";
        if (action_ == A::Read) return "我先把这一页夹好。";
        if (action_ == A::Window) return time_.hour() >= 19 ? "你看，灯塔在月亮下面。" : "看那片云，像不像鲸鱼？";
        if (action_ == A::Tea) return "我给你留了窗边的位置。";
        if (action_ == A::Watch) return "想借我的望远镜吗？";
        if (action_ == A::Play) return "来，帮我翻一张。";
        if (action_ == A::Fold) return "嘘，船头就差一点点。";
        if (action_ == A::Shell) return "把它贴在耳边，听。";
        if (action_ == A::Write) return "让我想想，今天最想记住什么。";
        if (action_ == A::Listen) return "要分你一只耳机吗？";
        return "嗯？我在呀。";
    }
  }
  return speech_ms_ ? line_ : "";
}

void World::begin(Time time, std::uint32_t entropy) {
  time_ = time;
  inspiration_ = Inspiration::None;
  if (!memory_.random) memory_.random = entropy ? entropy : 1;
  if (!memory_.journal.days && memory_.completed) {
    // Reconstruct only dated works actually retained by LIF1.
    for (auto i = std::min<unsigned>(memory_.completed, kAlbum); i > 0; --i) {
      const auto& art = *memory_.latest(i - 1);
      memory_.journal.collect(art, Time{art.finished, time.offset_minutes}.local() / 86400);
    }
  }
  if (!memory_.birthday && time.known()) memory_.birthday = time.epoch;
  enter(time.bedtime() ? A::Sleep : A::Hello);
}

bool World::inStudio() const {
  return action_ == A::Sketch || action_ == A::Exhibit || action_ == A::Build || action_ == A::Fold;
}

bool World::inspire(std::uint32_t after, Inspiration idea) {
  if (idea <= Inspiration::None || idea > Inspiration::Beacon || inspiration_ != Inspiration::None ||
      !after || after != memory_.completed || memory_.draft.seed || sleeping()) return false;
  // A friend's spontaneous suggestion still waits for just one sketch in RAM.
  inspiration_ = idea;
  return true;
}

Motif World::chooseMotif() {
  if (!memory_.completed) return Motif::Whale;
  const auto& diary = memory_.journal;
  const unsigned pending = time_.local() / 86400 > diary.selected_day ? diary.selections % 3 : 0;
  auto start = static_cast<unsigned>(memory_.latest()->motif) + 1 + roll() % 2;
  if (inspiration_ == Inspiration::Whale) start = static_cast<unsigned>(Motif::Whale);
  if (inspiration_ == Inspiration::Sail) start = static_cast<unsigned>(Motif::Sail);
  if (inspiration_ == Inspiration::Beacon) start = static_cast<unsigned>(Motif::Beacon);
  for (unsigned i = 0; i < 3; ++i) {
    const auto candidate = static_cast<Motif>((start + i) % 3);
    bool used = false;
    for (unsigned j = 0; j < pending; ++j) used |= diary.pick(j)->motif == candidate;
    if (!used) return candidate;
  }
  return Motif::Whale;
}

void World::enter(A next) {
  if (next != A::Play) guest_card_ = kShells;
  action_ = next;
  age_ = 0;
  reaction_ms_ = 0;
  reaction_ = Reaction::None;
  speech_ms_ = 0;
  duration_ = 0;
  switch (next) {
    case A::Hello:
      duration_ = 6'000;
      say(memory_.draft.seed ? "我的画还差几笔，接着来。" :
          memory_.past.folding.source.seed ? "那艘纸船，我还没折完呢。" :
          memory_.growth.agreement.parked() ? "相框里有我们留的那一对。" :
          memory_.past.shells.active() ? "地毯上还有一局贝壳。" :
          memory_.completed ? "你来啦。画室里还挂着我的画。" :
          "嗨，我是大肥鱼。陪我看看海吧。", 5'500);
      break;
    case A::Window:
      duration_ = memory_.completed ? 52'000 + roll() % 109'000 : 10'000;
      if (!memory_.completed) say("这片海，我想画下来。");
      else if (!memory_.drawn_today && memory_.journal.selections % 3 == 2)
        say("今天把那幅长卷的最后一格画完吧。");
      else if (roll() % 8 == 0)
        say(time_.hour() >= 19 ? "灯塔亮了。小船该回家了。" : "这朵云好像一条鱼。");
      break;
    case A::Sketch: {
      auto& draft = memory_.draft;
      if (!draft.seed) {
        auto& growth = memory_.growth;
        growth.own_draft = !invited_ && !memory_.past.pending_star && inspiration_ == Inspiration::None;
        draft.seed = roll();
        draft.motif = chooseMotif();
        const auto favorite = growth.favoritePalette();
        draft.palette = time_.known() && time_.hour() >= 19 ? 2 :
            favorite >= 0 && roll() % 3 == 0 ? static_cast<unsigned>(favorite) : roll() % 4;
        const auto& project = growth.project;
        if (growth.own_draft && project.step == Step::Paint && project.aim == Aim::Skies &&
            time_.hour() < 19 && project.attempts) {
          const auto* first = memory_.past.boat();
          const auto* second = memory_.past.boat(1);
          for (int i = 0; i < 4 && ((first && skyColor(draft) == skyColor(first->source)) ||
              (second && skyColor(draft) == skyColor(second->source))); ++i) draft.palette = (draft.palette + 1) % 4;
        }
        if (growth.own_draft && time_.known() && time_.local() / 86400 == memory_.today &&
            time_.hour() < 19 && project.step != Step::Paint && !growth.colors.back())
          growth.colors.back() = draft.palette + 1;
        draft.stars = memory_.music || draft.palette == 2 || memory_.past.pending_star ||
                      (growth.own_draft && project.step == Step::Paint && project.aim == Aim::Starlight) ||
                      inspiration_ == Inspiration::Star;
        inspiration_ = Inspiration::None;
        memory_.past.pending_star = 0;
        memory_.music = 0;
        memory_.started_day = time_.local() / 86400;
      }
      duration_ = kPaintingMs - memory_.work_ms;
      say(memory_.work_ms ? "接着上次的画。" :
          draft.stars ? "这张想添几颗星。" : "从天空开始，一点一点画。");
      break;
    }
    case A::Exhibit:
      duration_ = 12'000;
      if (memory_.drawn_today == 1 && memory_.journal.panels() == 3)
        say("三天的海拼好了，藏在手记里。", 7'000);
      else if (memory_.drawn_today == 1 && memory_.journal.panels() == 1)
        say("这幅先留下，想把三天的海拼在一起。", 7'000);
      else say("画完啦！点画框可以放大看。", 6'000);
      break;
    case A::Read:
      duration_ = 48'000 + roll() % 72'000;
      say(pageText(memory_.page), 7'000);
      break;
    case A::Listen:
      duration_ = 40'000 + roll() % 50'000;
      memory_.music = 1;
      say("这段旋律，让我想到星星。");
      break;
    case A::Rest: duration_ = 45'000 + roll() % 85'000; break;
    case A::Sleep: break;
    case A::Wake:
      duration_ = 6'000;
      if (energy_ == 8 && time_.hour() == 9) say("早呀。让我醒醒……");
      break;
    case A::Build:
      duration_ = 18'000;
      say("想用画里的颜色做个小钟。", 6'000);
      break;
    case A::Gallery:
      duration_ = 75'000 + roll() % 90'000;
      if (memory_.journal.panels() == 3 && memory_.journal.pick()->seed == memory_.latest()->seed)
        say("挂在这里，刚好能看见三天的海。", 5'000);
      break;
    case A::Tea:
      duration_ = 90'000 + roll() % 155'000;
      if (roll() % 9 == 0) say("杯子暖暖的。");
      break;
    case A::Watch:
      duration_ = 68'000 + roll() % 97'000;
      if (roll() % 6 == 0) say(time_.hour() >= 19 ? "望远镜里，月亮有点歪。" : "远处的帆，大概有指甲那么小。");
      break;
    case A::Play: {
      auto& agreement = memory_.growth.agreement;
      if (!memory_.past.shells.active()) {
        memory_.past.shells.deal(roll());
        if (agreement.state == Promise::NextDeal) agreement.state = Promise::Playing;
      }
      flip_ms_ = 4'500;
      if (agreement.parked()) say(time_.known() ? "剩下的两张，交给你啦。" : "时钟还没对好，先不翻牌。", 6'000);
      else if (!memory_.past.last_game) say("翻两张，找一对。你也可以翻哦。", 7'000);
      break;
    }
    case A::Fold: {
      auto& past = memory_.past;
      if (!past.folding.source.seed) {
        const auto* choice = memory_.growth.project.step == Step::Fold ? materialForBoat() : nullptr;
        if (!choice) choice = memory_.latest();
        past.folding = {*choice, memory_.page - 1};
        say(choice != memory_.latest() ? "翻到一张旧画，正好缺这片天色。" :
            "把书里的这句诗，折进一艘纸船里。", 6'000);
      }
      duration_ = kFoldMs - past.folding_ms;
      break;
    }
    case A::Write:
      duration_ = 78'000;
      say("该挑一件今天的事，写进手记了。");
      break;
    case A::Shell:
      duration_ = 46'000 + roll() % 66'000;
      if (roll() % 11 == 0) say("海螺里的浪，比窗外慢一点。");
      break;
    case A::Count: return;
  }
  note(static_cast<unsigned>(next) + (next >= A::Gallery ? kGallery - static_cast<unsigned>(A::Gallery) : 0));
}

void World::touch(bool pat) {
  if (pat || !reaction_ms_) note(pat ? kPat : kTouch);
  taps_ = pat ? 0 : reaction_ms_ ? std::min<std::uint32_t>(3U, taps_ + 1) : 1;
  reaction_ = sleeping() ? Reaction::Sleepy : pat ? Reaction::Pat :
      taps_ == 1 ? Reaction::Wave : taps_ == 2 ? Reaction::Ouch : Reaction::Pout;
  reaction_ms_ = sleeping() ? 5'000 : 3'200;
}

void World::invite(A next) {
  if (time_.bedtime() || conserving_) return touch();
  if (next == A::Play && memory_.growth.agreement.parked() && sleeping()) return;
  if (next == A::Listen && !music_playing_) {
    say("等你在电脑放首歌，我就一起听。");
    return;
  }
  if (next != A::Window && next != A::Sketch && next != A::Read && next != A::Play &&
      next != A::Tea && next != A::Watch &&
      next != A::Listen && next != A::Rest && !(next == A::Gallery && hasGallery())) return;
  if (next == action_) return touch();
  invited_ = true;
  enter(next);
  invited_ = false;
}

bool World::flip(unsigned index) {
  if (action_ != A::Play || index >= kShells) return false;
  auto& game = memory_.past.shells;
  auto& agreement = memory_.growth.agreement;
  if (agreement.parked()) {
    if (!time_.known() || time_.epoch >= agreement.until || game.visible(index) || guest_card_ == index) return false;
    age_ = 0;
    if (guest_card_ == kShells) {
      // A single look belongs to this visit only. Leaving or restoring conceals the card again.
      guest_card_ = index;
      return true;
    }
    if (!game.reveal(guest_card_, true) || !game.reveal(index, true)) return false;
    guest_card_ = kShells;
    game.resolve();
    agreement.state = Promise::Kept;
    memory_.growth.last_joint_day = time_.local() / 86400;
    finishGame(true);
    return true;
  }
  if (!game.reveal(index, true)) return false;
  flip_ms_ = memory_.past.shells.second < kShells ? 1'500 : 4'500;
  dirty_ = true;
  return true;
}

bool World::leaveTable(bool release) {
  auto& agreement = memory_.growth.agreement;
  if (!agreement.parked() || action_ != A::Play) return false;
  if (release) agreement.state = Promise::Released;
  enter(A::Window);
  say(release ? "好，等会儿我来收尾。" : "这两张先放在相框里。");
  return true;
}

bool World::sign(unsigned ago) {
  auto& past = memory_.past;
  const auto* boat = past.boat(ago);
  if (!boat || boat->signed_star) return false;
  past.shelf[(past.boats - 1 - ago) % past.shelf.size()].signed_star = 1;
  past.pending_star = 1;
  note(kSigned);
  return true;
}

void World::play(unsigned elapsed) {
  auto& agreement = memory_.growth.agreement;
  if (agreement.parked()) {
    if (age_ >= 30'000) leaveTable();
    return;
  }
  flip_ms_ -= std::min(flip_ms_, elapsed);
  if (flip_ms_) return;
  auto& past = memory_.past;
  auto& game = past.shells;
  if (game.won()) {
    game = {};
    return decide();
  }
  if (game.second == kShells) {
    game.reveal(game.choose(roll()), false);
    flip_ms_ = game.second == kShells ? 3'600 : 1'800;
    return;
  }
  game.resolve();
  dirty_ = true;
  flip_ms_ = 3'800;
  if (agreement.state == Promise::Playing && __builtin_popcount(game.matched) == 6) {
    agreement.state = Promise::Waiting;
    leaveTable();
    return;
  }
  if (!game.won()) return;
  finishGame();
}

void World::finishGame(bool final_pair) {
  auto& past = memory_.past;
  const auto& game = past.shells;
  past.last_game = time_.epoch;
  if (auto* today = todayNotes()) {
    ++today->games;
    if (game.shared) ++today->together;
  }
  note(game.shared ? kTogether : kPlayed);
  if (game.shared) {
    memory_.growth.shared_at = time_.epoch;
    say(final_pair ?
        "这最后一对，是你翻出来的！" : "这局有你帮忙呢。", 5'500);
  }
  flip_ms_ = 6'000;
}

void World::toggleTimer() {
  if (!memory_.clock_minutes) return;
  timer_ms_ = timer_ms_ ? 0 : memory_.clock_minutes * 60'000;
  if (!sleeping()) say(timer_ms_ ? "小钟走起来啦。" : "好，先停在这里。");
}

void World::decide() {
  if (action_ == A::Rest) {
    energy_ = 8;
    return enter(A::Wake);
  }
  if (action_ == A::Hello || action_ == A::Wake) {
    if (memory_.draft.seed) return enter(A::Sketch);
    if (memory_.past.folding.source.seed && time_.known()) return enter(A::Fold);
    if (memory_.past.shells.active() && !memory_.growth.agreement.parked()) return enter(A::Play);
    return enter(A::Window);
  }
  if (action_ == A::Sketch) {
    auto& work = memory_.draft;
    work.finished = time_.epoch;
    memory_.paintings[memory_.completed++ % kAlbum] = work;
    memory_.journal.collect(work, time_.local() / 86400);
    learnedFromPicture(work);
    memory_.work_ms = 0;
    work = {};
    ++memory_.drawn_today;
    note(kFinished);
    return enter(A::Exhibit);
  }
  if (action_ == A::Build) {
    const auto& art = *memory_.latest();
    memory_.clock_minutes = art.stars ? 15 : 25;
    memory_.clock_palette = art.palette;
    note(kMadeClock);
    enter(A::Window);
    say("小钟做好了。点左上角试试？", 6'000);
    return;
  }
  if (action_ == A::Exhibit && memory_.journal.panels() == 3 &&
      memory_.journal.pick()->seed == memory_.latest()->seed) return enter(A::Gallery);
  if (action_ == A::Read) turnPage();
  if (action_ == A::Fold) {
    auto& past = memory_.past;
    auto* today = todayNotes();
    if (!today) {
      past.folding_ms = kFoldMs - 1;
      return enter(A::Window);
    }
    past.folding.finished = time_.epoch;
    past.shelf[past.boats % past.shelf.size()] = past.folding;
    today->boat = ++past.boats;
    learnedFromBoat(past.folding);
    past.folding = {};
    past.folding_ms = 0;
    note(kFinishedBoat);
    enter(A::Window);
    say("纸船停在窗台了。点开看看里面的诗吧。", 8'000);
    return;
  }
  if (action_ == A::Write) {
    if (auto* today = todayNotes()) today->written = 1;
    dirty_ = true;
  }
  if (memory_.completed && !memory_.clock_minutes) return enter(A::Build);
  if (!energy_) return enter(A::Rest);
  --energy_;
  if (memory_.draft.seed || !memory_.completed) return enter(A::Sketch);
  if (action_ == A::Window && memory_.drawn_today < 3) {
    const auto last = memory_.latest()->finished;
    const auto since = last && time_.epoch > last ? time_.epoch - last : 0;
    // Keep the urge to revisit today's picture stable across naps and resets.
    // A real song can still interrupt a quiet day with another idea.
    const auto* piece = memory_.journal.pick();
    const auto appetite = piece ? 1U + (piece->seed >> 12) % 3 : 1U;
    if ((!memory_.drawn_today && !memory_.past.boats) || (memory_.music && since >= 1'200) ||
        (memory_.drawn_today < appetite && since >= 3 * 3600 && roll() % 8 == 0))
      return enter(A::Sketch);
  }
  chooseBreak();
}

void World::tick(std::uint32_t elapsed, Time time, bool playing, bool interrupted, bool low_battery) {
  time_ = time;
  if (!memory_.birthday && time.known()) {
    memory_.birthday = time.epoch;
    dirty_ = true;
  }
  const auto day = time.local() / 86400;
  auto& agreement = memory_.growth.agreement;
  if (agreement.pending() && time.known() && time.epoch >= agreement.until) {
    agreement.state = Promise::Expired;
    guest_card_ = kShells;
    dirty_ = true;
  }
  if (day > memory_.today) {
    memory_.growth.newDay(day - memory_.today);
    memory_.today = day;
    memory_.drawn_today = 0;
    dirty_ = true;
  }
  if (timer_ms_) {
    timer_ms_ -= std::min<std::uint32_t>(timer_ms_, elapsed);
    if (!timer_ms_) {
      note(kTimerDone);
      if (!sleeping()) say("到时间了，看看远处吧。", 8'000);
    }
  }
  const bool new_music = playing && !music_playing_;
  music_playing_ = playing;
  if (time.bedtime() && action_ != A::Sleep) {
    conserving_ = false;
    return enter(A::Sleep);
  }
  if (time.known() && !time.bedtime() && action_ == A::Sleep) {
    energy_ = 8;
    return enter(A::Wake);
  }
  if (action_ != A::Sleep && conserving_ != low_battery) {
    conserving_ = low_battery;
    if (conserving_) {
      enter(A::Rest);
      say("电量有点低，先歇一会儿。", 6'000);
    } else {
      energy_ = 8;
      enter(A::Wake);
    }
  }
  if (interrupted) return;
  if (reaction_ms_) {
    reaction_ms_ -= std::min<std::uint32_t>(reaction_ms_, elapsed);
    if (!reaction_ms_) reaction_ = Reaction::None;
    return;
  }
  speech_ms_ -= std::min<std::uint32_t>(speech_ms_, elapsed);
  if (action_ == A::Sleep || conserving_) return;
  if (action_ == A::Listen && !playing) return enter(memory_.draft.seed ? A::Sketch : A::Window);
  if (new_music && (action_ == A::Read || action_ == A::Window || action_ == A::Sketch))
    return enter(A::Listen);
  // Never simulate a missed day on resume. A delayed update can make at most one transition.
  elapsed = std::min<std::uint32_t>(elapsed, 1'000U);
  age_ += elapsed;
  if (action_ == A::Play) return play(elapsed);
  if (action_ == A::Fold) {
    auto& progress = memory_.past.folding_ms;
    const auto before = progress / 15'000;
    progress += elapsed;
    if (before != progress / 15'000) dirty_ = true;
  }
  if (action_ == A::Sketch) {
    const auto before = strokes() / 8;
    memory_.work_ms += elapsed;
    if (before != strokes() / 8) dirty_ = true;
  }
  if (age_ >= duration_) decide();
}

}  // namespace codex::life
