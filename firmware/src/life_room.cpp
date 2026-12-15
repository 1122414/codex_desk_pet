#include "life_room.hpp"

#include <algorithm>
#include <cstring>
#include <ctime>
#include <esp_heap_caps.h>
#include <esp_random.h>
#include <lgfx/utility/lgfx_miniz.h>

#if __has_include("../../assets/gemin-local/room/room.hpp")
#include "../../assets/gemin-local/room/room.hpp"
#define CODEX_HAS_ROOM_ART 1
#endif

namespace codex::firmware {
namespace {
using A = life::Activity;
using R = life::Reaction;
constexpr Rect screen{0, 0, 1280, 720};
constexpr Rect clock_button{20, 18, 196, 58};
constexpr Rect room_button{770, 18, 114, 58};
constexpr Rect diary_button{894, 18, 114, 58};
constexpr Rect call_button{1018, 18, 114, 58};
constexpr Rect tool_button{1142, 18, 114, 58};
constexpr Rect close_button{1004, 106, 132, 60};
constexpr Rect previous{160, 545, 148, 64};
constexpr Rect next{972, 545, 148, 64};
constexpr Rect book_tab{526, 548, 228, 58};
constexpr Rect frame{307, 162, 180, 180};
constexpr int frame_step = 245;
constexpr std::uint16_t ink = 0x21c9;
constexpr std::uint16_t ivory = 0xff78;
constexpr std::uint16_t wood = 0x9326;
constexpr std::uint16_t teal = 0x244e;
constexpr std::uint16_t clock_colors[] = {0x1b31, 0x724d, 0x314d, 0x19ea};
constexpr int side = 256;
constexpr int area = side * side;
constexpr size_t room_bytes = 1280 * 720 * 2;

void label(M5Canvas& c, int x, int y, const String& text, std::uint16_t color, bool small = false) {
  c.setFont(small ? &fonts::efontCN_16 : &fonts::efontCN_24);
  c.setTextDatum(middle_center);
  c.setTextColor(color);
  c.drawString(text, x, y);
}

void button(M5Canvas& c, Rect r, const String& text, std::uint16_t bg = ink, std::uint16_t fg = ivory) {
  c.fillRoundRect(r.x, r.y + 3, r.width, r.height, 20, 0x1966);
  c.fillRoundRect(r.x, r.y, r.width, r.height, 20, bg);
  c.drawRoundRect(r.x + 2, r.y + 2, r.width - 4, r.height - 4, 18, 0x948f);
  label(c, r.x + r.width / 2, r.y + r.height / 2, text, fg);
}

String dateText(unsigned epoch, int offset, bool full) {
  if (epoch < 1'700'000'000) return "--:--";
  const std::time_t local = epoch + offset * 60;
  std::tm tm{};
  gmtime_r(&local, &tm);
  char text[28];
  std::strftime(text, sizeof(text), full ? "%m/%d  %H:%M" : "%H:%M", &tm);
  return text;
}

int poseFor(const life::World& world, bool walking, unsigned now) {
  switch (world.reaction()) {
    case R::Sleepy: return 15;
    case R::Ouch: return 7;
    case R::Pout: return 8;
    case R::Pat: case R::Wave: return 0;
    default: break;
  }
  if (walking) {
    constexpr int steps[] = {1, 9, 10, 11};
    return steps[now / 145 % 4];
  }
  switch (world.action()) {
    case A::Sleep: case A::Rest: return 6;
    case A::Wake: return 15;
    case A::Window: return 2;
    case A::Listen: return now / 1900 % 2 ? 3 : 12;
    case A::Sketch: case A::Build: return now / 1100 % 2 ? 4 : 13;
    case A::Read: return now % 7200 < 1200 ? 17 : 16;
    case A::Exhibit: {
      const auto* art = world.memory().latest();
      if (art && art->motif == life::Motif::Whale) return art->stars ? 14 : 5;
      return 0;
    }
    default: return 0;
  }
}
}  // namespace

bool LifeRoom::begin(bool mounted) {
#if defined(CODEX_HAS_ROOM_ART)
  const auto allocate = [](size_t bytes) {
    return static_cast<std::uint16_t*>(heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  };
  background_ = allocate(room_bytes);
  sprites_ = allocate(sizeof(room_art::poses) / sizeof(room_art::Blob) * area * 2);
  mirror_ = allocate(area * 2);
  auto* inflater = static_cast<lgfx_tinfl_decompressor*>(malloc(sizeof(lgfx_tinfl_decompressor)));
  bool ok = background_ && sprites_ && mirror_ && inflater;
  unsigned index = 0;
  for (auto pose : room_art::poses) {
    if (!ok) break;
    auto* base = reinterpret_cast<std::uint8_t*>(sprites_ + index++ * area);
    lgfx_tinfl_init(inflater);
    size_t input = pose.size, output = area * 2;
    ok = lgfx_tinfl_decompress(inflater, pose.data, &input, base, base, &output,
        TINFL_FLAG_PARSE_ZLIB_HEADER | TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF) == TINFL_STATUS_DONE &&
        output == area * 2;
  }
  free(inflater);
  if (!ok) {
    free(background_);
    free(sprites_);
    free(mirror_);
    background_ = sprites_ = mirror_ = nullptr;
    return false;
  }
  store_.load(world_, mounted);
  return true;
#else
  (void)mounted;
  return false;
#endif
}

void LifeRoom::update(std::uint32_t now, life::Time time, bool music, bool interrupted, bool can_save) {
  if (!available()) return;
  time_ = time;
  if (!started_) {
    world_.begin(time, esp_random());
    started_ = true;
    last_tick_ = now;
  }
  const auto elapsed = now - last_tick_;
  last_tick_ = now;
  if (interrupted) pressed_ = person_pressed_ = false;
  if (pressed_ && person_pressed_ && now - down_at_ >= 550) {
    world_.touch(true);
    person_pressed_ = false;
  }
  hint_ms_ -= std::min(hint_ms_, elapsed);
  const auto was_saved = store_.writable();
  world_.tick(elapsed, time, music, interrupted || person_pressed_ || view_ != View::Room);
  if (!interrupted) store_.checkpoint(world_, now, can_save);
  if (was_saved != store_.writable()) redraw_ = true;
  if (!time.bedtime()) visiting_ = false;
}

void LifeRoom::showHint(const char* text) {
  hint_ = text;
  hint_ms_ = 4'000;
}

RoomAction LifeRoom::touch(Point point, TouchPhase phase, std::uint32_t now) {
  if (phase == TouchPhase::Released || phase == TouchPhase::Cancelled) {
    if (phase == TouchPhase::Released && person_pressed_) world_.touch(now - down_at_ >= 550);
    pressed_ = person_pressed_ = false;
    return RoomAction::None;
  }
  if (phase != TouchPhase::Pressed) return RoomAction::None;
  pressed_ = true;
  person_pressed_ = false;
  down_at_ = now;
  hint_ms_ = 0;
  if (view_ != View::Room) {
    redraw_ = true;
    const auto total = view_ == View::Album ? std::min<unsigned>(world_.memory().completed, life::kAlbum) :
        (std::min<unsigned>(world_.memory().events, life::kHistory) + 5) / 6;
    if (close_button.contains(point)) view_ = View::Room;
    else if (book_tab.contains(point)) {
      view_ = view_ == View::Album ? View::Diary : View::Album;
      index_ = 0;
    } else if (previous.contains(point) && index_ + 1 < total) ++index_;
    else if (next.contains(point) && index_) --index_;
    return RoomAction::None;
  }
  if (tool_button.contains(point)) return RoomAction::Tools;
  if (call_button.contains(point)) return RoomAction::Call;
  if (clock_button.contains(point)) {
    if (!world_.memory().clock_minutes) showHint("小钟还没做好，先去画室看看吧。");
    else world_.toggleTimer();
  } else if (diary_button.contains(point)) {
    view_ = View::Diary;
    index_ = 0;
    redraw_ = true;
  } else if (room_button.contains(point)) {
    if (time_.bedtime()) visiting_ = !visiting_;
    else world_.invite(world_.inStudio() ? A::Window : A::Sketch);
    redraw_ = true;
  } else if (!visiting_ && std::abs(point.x - x_) < 119 &&
             point.y >= y_ - 246 && point.y < y_ + 10) {
    person_pressed_ = true;
  } else if (world_.inStudio() || visiting_) {
    for (unsigned i = 0; i < 3; ++i) {
      if (std::abs(point.x - (frame.x + static_cast<int>(i) * frame_step + 90)) < 108 &&
          point.y > 140 && point.y < 360) {
        if (i < world_.memory().completed) {
          index_ = i;
          view_ = View::Album;
          redraw_ = true;
        } else showHint("这里留给下一幅画。");
        return RoomAction::None;
      }
    }
    if (!visiting_) world_.invite(A::Sketch);
  } else if (point.x < 305 && point.y > 315) world_.invite(A::Rest);
  else if (point.x > 925 && point.x < 1030 && point.y > 310 && point.y < 425) world_.invite(A::Listen);
  else if (point.x > 1030 && point.y > 300) world_.invite(A::Sketch);
  else if (point.x >= 698 && point.x < 830 && point.y > 330 && point.y < 445) world_.invite(A::Read);
  else if (point.x > 415 && point.x < 855 && point.y < 440) world_.invite(A::Window);
  else showHint("摸摸头，或点窗户、床、书和画本。");
  return RoomAction::None;
}

void LifeRoom::updatePosition(std::uint32_t now) {
  int tx = 640, ty = 638;
  switch (world_.action()) {
    case A::Window: tx = 630; ty = 523; break;
    case A::Sketch: case A::Build: tx = 846; ty = 666; break;
    case A::Read: tx = 423; ty = 625; break;
    case A::Sleep: case A::Rest: case A::Wake: tx = 138; ty = 475; break;
    case A::Listen: tx = 876; ty = 626; break;
    case A::Exhibit: ty = 669; break;
    default: break;
  }
  if (last_pose_ < 0 || last_activity_ == A::Count || (world_.sleeping() && time_.bedtime())) {
    x_ = tx;
    y_ = ty;
  }
  if (world_.reaction() != R::None || person_pressed_) return;
  const auto distance = std::max(std::abs(tx - x_), std::abs(ty - y_));
  const int step = std::clamp<int>((now - last_frame_) / 4, 2, 54);
  walking_ = distance > step;
  if (tx != x_) facing_ = tx > x_ ? 1 : -1;
  if (walking_) {
    x_ += (tx - x_) * step / distance;
    y_ += (ty - y_) * step / distance;
  } else {
    x_ = tx;
    y_ = ty;
  }
}

bool LifeRoom::sprite(M5Canvas& c, int pose, int x, int y, bool left) {
  if (!available()) return false;
  auto* data = sprites_ + pose * area;
  if (left) {
    for (int i = 0; i < side; ++i)
      std::reverse_copy(data + i * side, data + (i + 1) * side, mirror_ + i * side);
    data = mirror_;
  }
  c.setSwapBytes(true);
  c.pushImage(x, y, side, side, data, 0xf81f);
  c.setSwapBytes(false);
  return true;
}

bool LifeRoom::drawPortrait(M5Canvas& c, int x, int y) {
  return sprite(c, 0, x, y, false);
}

void LifeRoom::artwork(M5Canvas& c, const life::Picture& art, int x, int y, int scale, unsigned rows) {
  life::paint(art, rows, pixels_);
  for (int row = 0; row < 32; ++row) {
    for (int col = 0; col < 32; ++col)
      c.fillRect(x + col * scale, y + row * scale, scale, scale, pixels_[row * 32 + col]);
  }
}

void LifeRoom::drawFrames(M5Canvas& c) {
  const auto& mem = world_.memory();
  if (world_.inStudio() || visiting_) {
    for (int i = 0; i < 3; ++i) {
      if (const auto* picture = mem.latest(i))
        artwork(c, *picture, frame.x + frame_step * i + 10, frame.y + 10, 5);
    }
    if (world_.action() == A::Sketch) {
      c.fillRoundRect(401, 407, 192, 212, 9, wood);
      c.fillRoundRect(405, 411, 184, 204, 6, ivory);
      artwork(c, mem.draft, 417, 422, 5, world_.strokes());
      label(c, 497, 600, title(mem.draft), ink, true);
    }
  } else if (const auto* latest = mem.latest()) {
    artwork(c, *latest, 141, 247, 2);
  }
}

void LifeRoom::drawBar(M5Canvas& c) {
  const auto& m = world_.memory();
  String text = dateText(time_.epoch, time_.offset_minutes, false);
  if (world_.timerMs()) {
    const auto left = (world_.timerMs() + 999) / 1000;
    char count[32];
    snprintf(count, sizeof(count), "专注  %02u:%02u", static_cast<unsigned>(left / 60), static_cast<unsigned>(left % 60));
    text = count;
  } else if (m.clock_minutes) {
    text += "  |  " + String(m.clock_minutes) + "分";
  }
  button(c, clock_button, text, m.clock_minutes ? clock_colors[m.clock_palette] : ink);
  button(c, room_button, world_.inStudio() || visiting_ ? "卧室" : "画室", ivory, ink);
  button(c, diary_button, "手记");
  button(c, call_button, "聊聊");
  button(c, tool_button, "工具");
  if (!store_.writable()) button(c, {230,18,152,58}, "临时生活", wood);
}

void LifeRoom::drawBook(M5Canvas& c) {
  const auto& m = world_.memory();
  const bool album = view_ == View::Album;
  c.fillRoundRect(114, 96, 1052, 552, 32, ink);
  c.fillRoundRect(120, 95, 1040, 544, 28, ivory);
  label(c, 322, 138, album ? "大肥鱼的画册" : "大肥鱼的手记", ink);
  button(c, close_button, "合上");
  c.drawFastHLine(164, 177, 952, 0xdc72);
  const auto total = album ? std::min<unsigned>(m.completed, life::kAlbum) :
      (std::min<unsigned>(m.events, life::kHistory) + 5) / 6;
  if (album) {
    if (const auto* art = m.latest(index_)) {
      artwork(c, *art, 298, 215, 10);
      label(c, 842, 280, String("《") + title(*art) + "》", ink);
      label(c, 842, 342, dateText(art->finished, time_.offset_minutes, true), wood);
      label(c, 842, 414, String("第 ") + (m.completed - index_) + " 幅", teal);
    } else label(c, 640, 350, "第一张画还在路上。", ink);
  } else {
    label(c, 800, 138, String("初见  ") + dateText(m.birthday, time_.offset_minutes, true), wood, true);
    for (unsigned i = 0; i < 6; ++i) {
      if (const auto* event = m.recent(index_ * 6 + i)) {
        const int y = 209 + 56 * i;
        label(c, 351, y, dateText(event->at, time_.offset_minutes, true), wood);
        label(c, 721, y, eventName(*event), ink);
        c.drawFastHLine(212, y + 25, 848, 0xe5f4);
      }
    }
  }
  if (index_ + 1 < total) button(c, previous, "更早");
  if (index_) button(c, next, "更新");
  button(c, book_tab, album ? "看手记" : String("看画册  ") + m.completed, teal);
}

void LifeRoom::drawActor(M5Canvas& c, int pose, bool left, int bob) {
  if (!visiting_) {
    c.fillEllipse(x_, y_ - 8, 76, 10, cached_room_ == 1 ? ink : 0xb3ea);
    sprite(c, pose, x_ - 128, y_ - 248 - bob, left);
    if (world_.reaction() == R::Pat) {
      const int x = x_ + 75, y = y_ - 213 - bob;
      c.fillCircle(x - 7, y, 9, 0xf30d);
      c.fillCircle(x + 7, y, 9, 0xf30d);
      c.fillTriangle(x - 15, y + 4, x + 15, y + 4, x, y + 20, 0xf30d);
    }
    if (pose == 6) label(c, x_ + 68, y_ - 180 - bob, "z Z", ivory);
    if (pose == 3 || pose == 12) {
      const int x = x_ + 83, y = y_ - 206 - bob * 3;
      c.fillEllipse(x, y, 8, 5, ink);
      c.fillRect(x + 5, y - 26, 4, 26, ink);
      c.fillTriangle(x + 7, y - 26, x + 7, y - 15, x + 19, y - 12, ink);
    }
  }
  const char* line = hint_ms_ ? hint_ : visiting_ ? "" : world_.bubble();
  if (!*line) return;
  c.setFont(&fonts::efontCN_24);
  const int width = std::clamp<int>(c.textWidth(line) + 52, 168, 670);
  const int x = std::clamp(x_ - width / 2, 14, 1266 - width);
  const int y = y_ - 320;
  c.fillRoundRect(x, y + 3, width, 56, 20, wood);
  c.fillRoundRect(x, y, width, 56, 20, ivory);
  c.fillTriangle(x_ - 10, y + 54, x_ + 10, y + 54, x_, y + 66, ivory);
  label(c, x + width / 2, y + 28, line, ink);
}

Rect LifeRoom::draw(M5Canvas& c, std::uint32_t now, bool full) {
#if defined(CODEX_HAS_ROOM_ART)
  const int room = visiting_ || world_.inStudio() ? 2 : time_.known() &&
      (time_.hour() >= 19 || time_.hour() < 6) ? 1 : 0;
  const unsigned minute = time_.epoch / 60;
  const unsigned timer = (world_.timerMs() + 999) / 1000;
  full = full || redraw_ || room != cached_room_ || minute != last_minute_ ||
         world_.action() != last_activity_ || timer != last_timer_ || last_strokes_ != world_.strokes();
  if (!full && (view_ != View::Room || now - last_frame_ < 80)) return {};
  updatePosition(now);
  const int pose = poseFor(world_, walking_, now);
  const int bob = walking_ ? (now / 80 % 2) * 3 : std::abs(static_cast<int>(now / 360 % 6) - 3);
  const auto* line = hint_ms_ ? hint_ : world_.bubble();
  if (!full && last_x_ == x_ && last_y_ == y_ && last_pose_ == pose && last_bob_ == bob &&
      last_line_ == line) return {};
  last_frame_ = now;
  auto* surface = static_cast<std::uint16_t*>(c.getBuffer());
  if (room != cached_room_) {
    const auto& art = room_art::rooms[room];
    if (!c.drawJpg(art.data, art.size, 0, 0)) {
      ++decode_errors_;
      c.fillScreen(teal);
    }
    std::memcpy(background_, surface, room_bytes);
    cached_room_ = room;
  }
  const int margin = *line || last_line_.length() ? 342 : 130;
  const int x = std::max(0, std::min(last_x_, x_) - margin);
  const int y = std::max(0, std::min(last_y_, y_) - 326);
  const int w = std::min(1280, std::max(last_x_, x_) + margin) - x;
  const int h = std::min(720, std::max(last_y_, y_) + 16) - y;
  // Both buffers hold native 16-bit pixels with a 1280-pixel stride.
  if (full) std::memcpy(surface, background_, room_bytes);
  else for (int row = y; row < y + h; ++row) {
    const int start = row * 1280 + x;
    std::memcpy(surface + start, background_ + start, w * 2);
  }
  c.setTextSize(1);
  drawFrames(c);
  if (full) drawBar(c);
  drawActor(c, pose, walking_ && facing_ < 0, bob);
  if (view_ != View::Room) drawBook(c);
  c.setFont(&fonts::efontCN_16);
  c.setTextDatum(top_left);
  ++frames_;
  redraw_ = false;
  last_x_ = x_;
  last_y_ = y_;
  last_pose_ = pose;
  last_bob_ = bob;
  last_line_ = line;
  last_strokes_ = world_.strokes();
  last_minute_ = minute;
  last_timer_ = timer;
  last_activity_ = world_.action();
  if (full) return screen;
  return {static_cast<std::int16_t>(x), static_cast<std::int16_t>(y),
          static_cast<std::int16_t>(w), static_cast<std::int16_t>(h)};
#else
  return {};
#endif
}

void LifeRoom::describe(JsonObject result) const {
  result["lifeDecodeErrors"] = decode_errors_;
  result["lifeHour"] = time_.known() ? time_.hour() : 24;
  result["lifeReady"] = available() && started_;
  result["lifeSaved"] = store_.writable() && !world_.dirty() && store_.exported() == world_.memory().completed;
  result["lifeStoreError"] = static_cast<unsigned>(store_.error());
  result["lifeCommitted"] = store_.committed();
  result["lifeDmaBlock"] = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT);
  result["lifeActivity"] = life::activityName(world_.action());
  result["lifeArt"] = world_.memory().completed;
  result["lifeExported"] = store_.exported();
  result["lifeRows"] = world_.strokes();
  result["lifeGeneration"] = world_.memory().generation;
  result["lifeFrames"] = frames_;
  result["lifePose"] = last_pose_;
  result["lifeRoom"] = cached_room_;
  result["lifeView"] = static_cast<unsigned>(view_);
  result["lifeClock"] = world_.memory().clock_minutes;
  result["lifeTimer"] = (world_.timerMs() + 999) / 1000;
  result["lifeX"] = x_;
  result["lifeY"] = y_;
}

}  // namespace codex::firmware
