#include "codex_core/life.hpp"

#include <algorithm>
#include <type_traits>

namespace codex::life {
namespace {
using A = Activity;
constexpr unsigned kActivities = static_cast<unsigned>(A::Count);
constexpr unsigned kFinished = kActivities;
constexpr unsigned kMadeClock = kFinished + 1;
constexpr unsigned kTimerDone = kMadeClock + 1;
constexpr unsigned kTouch = kTimerDone + 1;
constexpr unsigned kPat = kTouch + 1;
constexpr const char* actions[] = {
    "打招呼", "看海", "画画", "欣赏新画", "读书", "听歌", "打盹", "睡觉", "伸懒腰", "做小钟"};
static_assert(sizeof(actions) / sizeof(*actions) == kActivities);

std::uint32_t crc(const Memory& mem) {
  static_assert(std::is_trivially_copyable_v<Memory>);
  static_assert(sizeof(Memory) == (14 + 5 * (kAlbum + 1) + 2 * kHistory + 1) * 4);
  const auto* bytes = reinterpret_cast<const unsigned char*>(&mem);
  std::uint32_t sum = ~0U;
  for (std::size_t i = 0; i < offsetof(Memory, checksum); ++i) {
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
    "退潮以后，沙滩上全是逗号。"};
  return book[page % 6];
}

const char* eventName(const Event& e) {
  if (e.code < kActivities) return actions[e.code];
  switch (e.code) {
    case kFinished: return "完成了一幅画";
    case kMadeClock: return "做好了自己的小钟";
    case kTimerDone: return "专注计时结束";
    case kTouch: return "你来打了个招呼";
    case kPat: return "你摸了摸我的头";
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

void Memory::seal() {
  ++generation;
  checksum = crc(*this);
}

bool Memory::valid() const {
  if (format != 0x3146494c || !generation || !random || crc(*this) != checksum ||
      work_ms >= kPaintingMs || (work_ms && !draft.seed) ||
      clock_palette >= 4 || (clock_minutes && clock_minutes != 15 && clock_minutes != 25) ||
      drawn_today > completed || music > 1) return false;
  const auto safe = [](const Picture& p) {
    return p.motif < Motif::Count && p.palette < 4 && p.stars <= 1;
  };
  if (!safe(draft)) return false;
  for (unsigned i = 0; const auto* p = latest(i); ++i)
    if (!safe(*p) || !p->seed) return false;
  for (const auto& e : history) if (e.code > kPat) return false;
  return true;
}

std::uint32_t World::roll() {
  auto& x = memory_.random;
  x ^= x << 13;
  x ^= x >> 17;
  x ^= x << 5;
  return x;
}

void World::note(unsigned code) {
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
        if (action_ == A::Window) return "看那片云，像不像鲸鱼？";
        if (action_ == A::Listen) return "要分你一只耳机吗？";
        return "嗯？我在呀。";
    }
  }
  return speech_ms_ ? line_ : "";
}

void World::begin(Time time, std::uint32_t entropy) {
  time_ = time;
  if (!memory_.random) memory_.random = entropy ? entropy : 1;
  if (!memory_.birthday && time.known()) memory_.birthday = time.epoch;
  enter(time.bedtime() ? A::Sleep : A::Hello);
}

bool World::inStudio() const {
  return action_ == A::Sketch || action_ == A::Exhibit || action_ == A::Build;
}

void World::enter(A next) {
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
          memory_.completed ? "你来啦。画室里还挂着我的画。" :
          "嗨，我是大肥鱼。陪我看看海吧。", 5'500);
      break;
    case A::Window:
      duration_ = memory_.completed ? 38'000 + roll() % 65'000 : 10'000;
      say(memory_.completed ? "海面一闪一闪的。" : "这片海，我想画下来。");
      break;
    case A::Sketch: {
      auto& draft = memory_.draft;
      if (!draft.seed) {
        draft.seed = roll();
        draft.motif = !memory_.completed ? Motif::Whale :
            static_cast<Motif>((static_cast<unsigned>(memory_.latest()->motif) + 1 + roll() % 2) % 3);
        draft.palette = time_.known() && time_.hour() >= 19 ? 2 : roll() % 4;
        draft.stars = memory_.music || draft.palette == 2;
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
      say("画完啦！点画框可以放大看。", 6'000);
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
      say("让我醒醒……");
      break;
    case A::Build:
      duration_ = 18'000;
      say("想用画里的颜色做个小钟。", 6'000);
      break;
    case A::Count: return;
  }
  note(static_cast<unsigned>(next));
}

void World::touch(bool pat) {
  if (pat || !reaction_ms_) note(pat ? kPat : kTouch);
  taps_ = pat ? 0 : reaction_ms_ ? std::min<std::uint32_t>(3U, taps_ + 1) : 1;
  reaction_ = sleeping() ? Reaction::Sleepy : pat ? Reaction::Pat :
      taps_ == 1 ? Reaction::Wave : taps_ == 2 ? Reaction::Ouch : Reaction::Pout;
  reaction_ms_ = sleeping() ? 5'000 : 3'200;
}

void World::invite(A next) {
  if (time_.bedtime()) return touch();
  if (next == A::Listen && !music_playing_) {
    say("等你在电脑放首歌，我就一起听。");
    return;
  }
  if (next != A::Window && next != A::Sketch && next != A::Read &&
      next != A::Listen && next != A::Rest) return;
  if (next == action_) return touch();
  enter(next);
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
  if (action_ == A::Hello || action_ == A::Wake)
    return enter(memory_.draft.seed ? A::Sketch : A::Window);
  if (action_ == A::Sketch) {
    auto& work = memory_.draft;
    work.finished = time_.epoch;
    memory_.paintings[memory_.completed++ % kAlbum] = work;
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
  if (action_ == A::Read) ++memory_.page;
  if (memory_.completed && !memory_.clock_minutes) return enter(A::Build);
  if (!energy_) return enter(A::Rest);
  --energy_;
  if (memory_.draft.seed || memory_.completed == 0 ||
      (memory_.drawn_today < 3 && action_ == A::Window &&
       (memory_.drawn_today == 0 || memory_.music || roll() % 8 == 0)))
    return enter(A::Sketch);
  if (music_playing_ && action_ != A::Listen && roll() % 2) return enter(A::Listen);
  if (action_ == A::Window) return enter(A::Read);
  if (action_ == A::Read && roll() % 5 == 0) return enter(A::Rest);
  enter(A::Window);
}

void World::tick(std::uint32_t elapsed, Time time, bool playing, bool interrupted) {
  time_ = time;
  if (!memory_.birthday && time.known()) {
    memory_.birthday = time.epoch;
    dirty_ = true;
  }
  const auto day = time.local() / 86400;
  if (day > memory_.today) {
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
  if (time.bedtime() && action_ != A::Sleep) return enter(A::Sleep);
  if (time.known() && !time.bedtime() && action_ == A::Sleep) {
    energy_ = 8;
    return enter(A::Wake);
  }
  if (interrupted) return;
  if (reaction_ms_) {
    reaction_ms_ -= std::min<std::uint32_t>(reaction_ms_, elapsed);
    if (!reaction_ms_) reaction_ = Reaction::None;
    return;
  }
  speech_ms_ -= std::min<std::uint32_t>(speech_ms_, elapsed);
  if (action_ == A::Sleep) return;
  if (action_ == A::Listen && !playing) return enter(memory_.draft.seed ? A::Sketch : A::Window);
  if (new_music && (action_ == A::Read || action_ == A::Window || action_ == A::Sketch))
    return enter(A::Listen);
  // Never simulate a missed day on resume. A delayed update can make at most one transition.
  elapsed = std::min<std::uint32_t>(elapsed, 1'000U);
  const auto prior = age_;
  age_ += elapsed;
  if (action_ == A::Sketch) {
    const auto before = strokes() / 8;
    memory_.work_ms += elapsed;
    if (before != strokes() / 8) dirty_ = true;
  }
  if (action_ == A::Read && prior / 18'000 != age_ / 18'000) {
    ++memory_.page;
    say(pageText(memory_.page), 7'000);
    dirty_ = true;
  }
  if (age_ >= duration_) decide();
}

}  // namespace codex::life
