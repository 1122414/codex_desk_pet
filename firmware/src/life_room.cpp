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
constexpr Rect loft_button{646, 18, 114, 58};
constexpr Rect room_button{770, 18, 114, 58};
constexpr Rect diary_button{894, 18, 114, 58};
constexpr Rect call_button{1018, 18, 114, 58};
constexpr Rect tool_button{1142, 18, 114, 58};
constexpr Rect close_button{1004, 106, 132, 60};
constexpr Rect previous{160, 545, 148, 64};
constexpr Rect next{972, 545, 148, 64};
constexpr Rect book_tab{526, 548, 228, 58};
constexpr Rect events_tab{326, 548, 180, 58};
constexpr Rect sea_tab{774, 548, 180, 58};
constexpr Rect pin{129, 235, 89, 89};
constexpr Rect paper{596, 335, 116, 95};
constexpr Rect shell{232, 240, 86, 80};
constexpr Rect sign_button{638, 400, 276, 64};
constexpr Rect paper_button{215, 365, 174, 62};
constexpr Rect project_button{458, 110, 192, 55};
constexpr Rect later_button{130, 466, 168, 66};
constexpr Rect release_button{130, 557, 168, 66};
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
constexpr Rect tile(unsigned i) {
  return {static_cast<std::int16_t>(333 + i % 4 * 103),
          static_cast<std::int16_t>(456 + i / 4 * 99), 94, 90};
}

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

void paperBoat(M5Canvas& c, const life::Boat& boat, int x, int y, int half) {
  const auto sky = life::skyColor(boat.source);
  const int bow = half * 2 / 3;
  const int rim = y - half / 2;
  const int top = y - half * 6 / 5;
  c.fillEllipse(x, y + 2, bow + 3, 4, ink);
  c.fillTriangle(x - half, rim, x + half, rim, x, y - half / 4, wood);
  c.fillTriangle(x - bow, rim + 5, x, top, x + bow, rim + 5, ivory);
  c.fillTriangle(x, top, x, y, x + bow, rim + 5, 0xf677);
  c.drawTriangle(x - bow, rim + 5, x, top, x + bow, rim + 5, ink);
  c.fillTriangle(x - half, rim - 4, x + bow, y, x - bow, y, sky);
  c.fillTriangle(x + half, rim - 4, x - bow, y, x + bow, y, sky);
  c.drawTriangle(x - half, rim - 4, x + bow, y, x - bow, y, ink);
  c.drawTriangle(x + half, rim - 4, x - bow, y, x + bow, y, ink);
  if (boat.signed_star) {
    const int cy = y - half * 2 / 3;
    const int r = half / 5;
    c.fillCircle(x, cy, r + 1, ink);
    c.fillTriangle(x, cy - r, x - r / 3, cy + 1, x + r / 3, cy + 1, 0xff03);
    c.fillTriangle(x, cy + r, x - r / 3, cy - 1, x + r / 3, cy - 1, 0xff03);
    c.fillTriangle(x - r, cy, x + r, cy, x, cy - r / 3, 0xff03);
    c.fillTriangle(x - r, cy, x + r, cy, x, cy + r / 3, 0xff03);
  }
}

void shellBoard(M5Canvas& c, const life::ShellGame& game, unsigned guest) {
  c.fillRoundRect(316, 440, 439, 226, 23, wood);
  c.fillRoundRect(319, 442, 433, 217, 21, ink);
  for (unsigned i = 0; i < life::kShells; ++i) {
    const auto r = tile(i);
    const int x = r.x + 47, y = r.y + 45;
    const bool up = game.visible(i) || guest == i;
    const bool pair = (game.matched & (1U << i)) != 0;
    c.fillRoundRect(r.x, r.y, r.width, r.height, 16, pair ? 0xbfb6 : up ? ivory : 0x232b);
    c.drawRoundRect(r.x + 3, r.y + 3, 88, 84, 14, up ? wood : 0xedf1);
    if (!up) {
      c.drawCircle(x, y, 20, 0xf674);
      c.fillCircle(x, y, 4, 0xf674);
      c.drawCircle(x, y, 15, 0x7cf1);
    } else if (game.tiles[i] == 1) {
      c.fillTriangle(x + 4, y + 1, x + 29, y - 14, x + 29, y + 16, teal);
      c.fillEllipse(x - 5, y, 21, 15, teal);
      c.fillCircle(x - 15, y - 3, 3, ivory);
    } else if (game.tiles[i] == 2) {
      for (int j = -2; j <= 2; ++j) {
        const int cx = x + j * 10, cy = y - 14 + j * j * 3;
        c.fillTriangle(x, y + 21, cx - 7, cy, cx + 7, cy, 0xec4b);
        c.fillCircle(cx, cy, 8, 0xec4b);
        c.drawLine(x, y + 21, cx, cy, 0xfed4);
      }
    } else if (game.tiles[i] == 3) {
      c.fillCircle(x, y, 24, 0xfc04);
      c.fillCircle(x + 10, y - 10, 19, pair ? 0xbfb6 : ivory);
    } else {
      c.fillTriangle(x - 3, y - 25, x - 3, y + 9, x - 24, y + 9, ink);
      c.fillTriangle(x + 2, y - 17, x + 2, y + 9, x + 19, y + 9, 0x9475);
      c.fillTriangle(x - 27, y + 13, x + 27, y + 13, x, y + 25, wood);
    }
  }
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
    case A::Window: case A::Gallery: return 2;
    case A::Listen: return now / 1900 % 2 ? 3 : 12;
    case A::Sketch: case A::Build: return now / 1100 % 2 ? 4 : 13;
    case A::Read: return now % 7200 < 1200 ? 17 : 16;
    case A::Tea: return now % 9500 < 1750 ? 19 : 18;
    case A::Watch: return now % 16500 < 2300 ? 2 : 20;
    case A::Fold: return world.memory().past.folding_ms >= life::kFoldMs - 8000 ? 22 : 21;
    case A::Play: return world.memory().past.shells.won() ? 24 : 23;
    case A::Write: return 26;
    case A::Shell: return 25;
    case A::Exhibit: {
      const auto* art = world.memory().latest();
      if (art) return art->stars ? 14 : 5;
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

bool LifeRoom::apply(const life::Change& change, std::uint32_t now) {
  if (change.kind == life::Change::Kind::Idea && !quiet(now)) return false;
  if (!available() || !started_ || !can_save_ || now - last_tick_ > 2'000 ||
      !store_.apply(world_, change, now, true)) return false;
  redraw_ = true;
  return true;
}

void LifeRoom::update(std::uint32_t now, life::Time time, bool music, bool interrupted,
                      bool can_save, bool low_battery) {
  if (!available()) return;
  time_ = time;
  can_save_ = can_save && !interrupted && !low_battery;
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
  const auto& mem = world_.memory();
  const auto before = mem.completed;
  const auto boats = mem.past.boats;
  const auto days = mem.journal.days;
  const auto state = mem.growth.agreement.state;
  const auto step = mem.growth.project.step;
  if (interrupted && mem.growth.agreement.parked()) world_.leaveTable();
  world_.tick(elapsed, time, music, interrupted || person_pressed_, low_battery);
  if (state != mem.growth.agreement.state || step != mem.growth.project.step) redraw_ = true;
  if ((view_ == View::Album && before && before != mem.completed) ||
      (view_ == View::Boat && boats != mem.past.boats) ||
      (view_ == View::Diary && index_ && days != mem.journal.days)) {
    // Keep the open page still when she finishes something in the background.
    if (index_ + 1 < pages()) ++index_;
    redraw_ = true;
  }
  if (!interrupted) store_.checkpoint(world_, now, can_save);
  if (was_saved != store_.writable()) redraw_ = true;
  if (visit_ == location()) visit(Visit::None);
}

LifeRoom::Visit LifeRoom::location() const {
  if (world_.action() == A::Gallery) return Visit::Gallery;
  return world_.inStudio() ? Visit::Studio : Visit::Bedroom;
}

void LifeRoom::visit(Visit room) {
  visit_ = room == location() ? Visit::None : room;
  hint_ms_ = 0;
  redraw_ = true;
  if (!visiting()) return;
  if (world_.sleeping()) showHint("她在休息，房间里静悄悄的。");
  else if (room == Visit::Studio) showHint("她在别处。点画架，可以邀她来画画。");
  else if (room == Visit::Gallery) showHint("点长卷，看看它是哪几天画的。");
  else showHint("她正忙着呢。点「找她」去看看。");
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
    if (close_button.contains(point)) view_ = View::Room;
    else if (project_button.contains(point) && (view_ == View::Diary || view_ == View::Project)) {
      view_ = view_ == View::Diary ? View::Project : View::Diary;
      index_ = 0;
    }
    else if (view_ == View::Boat && sign_button.contains(point)) world_.sign(index_);
    else if (view_ == View::Diary && paper_button.contains(point)) {
      const auto& mem = world_.memory();
      const auto* notes = mem.notes(index_);
      if (notes && notes->boat && mem.past.boat(mem.past.boats - notes->boat)) {
        view_ = View::Boat;
        index_ = mem.past.boats - notes->boat;
      }
    }
    else if (book_tab.contains(point) || events_tab.contains(point) || sea_tab.contains(point)) {
      const auto target = book_tab.contains(point) ? View::Album :
          events_tab.contains(point) ? View::Events : View::Sea;
      view_ = view_ == target ? View::Diary : target;
      index_ = 0;
    } else if (previous.contains(point) && index_ + 1 < pages()) ++index_;
    else if (next.contains(point) && index_) --index_;
    return RoomAction::None;
  }
  if (!visiting() && world_.action() == A::Play) {
    for (unsigned i = 0; i < life::kShells; ++i) {
      if (!tile(i).contains(point)) continue;
      if (world_.flip(i)) redraw_ = true;
      return RoomAction::None;
    }
    if (world_.memory().growth.agreement.parked()) {
      const bool release = release_button.contains(point);
      world_.leaveTable(release);
      redraw_ = true;
      if (release || later_button.contains(point)) return RoomAction::None;
    }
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
    visit(visiting() ? Visit::None : studio() ? Visit::Bedroom : Visit::Studio);
  } else if (world_.hasGallery() && loft_button.contains(point)) {
    visit(gallery() ? Visit::Bedroom : Visit::Gallery);
  } else if (!gallery() && !studio() && pin.contains(point) &&
             world_.memory().journal.selections) {
    view_ = View::Sea;
    index_ = 0;
    redraw_ = true;
  } else if (!gallery() && !studio() && paper.contains(point) && world_.memory().past.boats) {
    view_ = View::Boat;
    index_ = 0;
    redraw_ = true;
  } else if (!gallery() && !studio() && shell.contains(point)) {
    world_.invite(A::Play);
    if (world_.action() == A::Play) visit(Visit::None);
  } else if (!visiting() && std::abs(point.x - x_) < 119 &&
             point.y >= y_ - 246 && point.y < y_ + 10) {
    person_pressed_ = true;
  } else if (gallery()) {
    view_ = View::Sea;
    index_ = world_.memory().journal.panels() == 3 ? 0 : 1;
    redraw_ = true;
  } else if (studio()) {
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
    if (point.x > 1020 && point.y > 304) {
      if (world_.sleeping()) showHint("等她醒来再画吧。");
      else world_.invite(A::Sketch);
    } else showHint("点墙上的画框，或者右边的画架。");
  } else if (point.x < 305 && point.y > 315) world_.invite(A::Rest);
  else if (point.x > 925 && point.x < 1030 && point.y > 310 && point.y < 425) world_.invite(A::Listen);
  else if (point.x >= 1155 && point.x < 1215 && point.y > 313 && point.y < 413) world_.invite(A::Tea);
  else if (point.x > 1030 && point.y > 300) world_.invite(A::Sketch);
  else if (point.x >= 698 && point.x < 830 && point.y > 330 && point.y < 445) world_.invite(A::Read);
  else if (point.x > 472 && point.x < 788 && point.y < 254) world_.invite(A::Watch);
  else if (point.x > 415 && point.x < 855 && point.y < 440) world_.invite(A::Window);
  else showHint("点墙上的贝壳玩一局，或点窗台上的书。");
  if (visit_ == location()) visit(Visit::None);
  return RoomAction::None;
}

void LifeRoom::updatePosition(std::uint32_t now) {
  int tx = 640, ty = 638;
  switch (world_.action()) {
    case A::Window: tx = world_.memory().past.boats ? 507 : 630; ty = 523; break;
    case A::Sketch: case A::Build: case A::Fold: tx = 730; ty = 666; break;
    case A::Read: tx = 423; ty = 625; break;
    case A::Watch: tx = 500; ty = 549; break;
    case A::Play: tx = 859; ty = 643; break;
    case A::Write: tx = 933; ty = 624; break;
    case A::Shell: tx = 361; ty = 605; break;
    case A::Sleep: case A::Rest: case A::Wake: tx = 138; ty = 475; break;
    case A::Listen: tx = 876; ty = 626; break;
    case A::Exhibit: ty = 669; break;
    case A::Gallery: tx = 638; ty = 660; break;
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
  // A plain int selects M5GFX's RGB888 conversion instead of the RGB565 key.
  c.pushImage(x, y, side, side, data, std::uint16_t{0xf81f});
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
  if (gallery()) {
    const auto volume = mem.journal.panels() == 3 ? 0 : 1;
    for (unsigned i = 0; i < 3; ++i) {
      if (const auto* piece = mem.journal.panel(i, volume))
        artwork(c, *piece, 357 + 206 * i, 200, 5);
    }
  } else if (studio()) {
    for (int i = 0; i < 3; ++i) {
      if (const auto* picture = mem.latest(i))
        artwork(c, *picture, frame.x + frame_step * i + 10, frame.y + 10, 5);
    }
    if (!visiting() && world_.action() == A::Sketch) {
      c.fillEllipse(497, 649, 110, 11, 0x9b67);
      c.fillTriangle(424, 602, 445, 602, 414, 653, wood);
      c.fillTriangle(549, 602, 570, 602, 580, 653, wood);
      c.fillRoundRect(401, 407, 192, 212, 9, wood);
      c.fillRoundRect(405, 411, 184, 204, 6, ivory);
      artwork(c, mem.draft, 417, 422, 5, world_.strokes());
      label(c, 497, 600, title(mem.draft), ink, true);
    } else if (world_.action() == A::Fold) {
      const auto& past = mem.past;
      const auto sky = life::skyColor(past.folding.source);
      const int step = past.folding_ms / 15'000;
      if (step == 3) paperBoat(c, past.folding, 490, 635, 93);
      else {
        c.fillTriangle(408, 570, 490, 491, 572, 570, ivory);
        c.fillTriangle(408, 570, 490, 649, 572, 570, sky);
        if (step) c.fillTriangle(408, 570, 490, 560, 490, 491, 0xf654);
        if (step > 1) c.fillTriangle(572, 570, 490, 560, 490, 491, 0xf624);
        c.drawLine(408, 570, 572, 570, ink);
        c.drawLine(490, 491, 490, 649, ink);
      }
    } else if (world_.action() == A::Build) {
      const auto* art = mem.latest();
      c.fillCircle(493, 540, 86, wood);
      c.fillCircle(493, 540, 77, clock_colors[art->palette]);
      c.fillCircle(493, 540, 65, ivory);
      c.fillRect(489, 494, 8, 49, ink);
      c.fillRect(491, 536, 36, 8, ink);
      c.fillCircle(493, 540, 8, wood);
      for (unsigned i = 0; i < 12 && i <= world_.age() / 1500; ++i) {
        static constexpr int dx[] = {0,28,48,55,48,28,0,-28,-48,-55,-48,-28};
        c.fillCircle(493 + dx[i], 540 - dx[(i + 3) % 12], 3, teal);
      }
    }
  } else {
    if (const auto* pinned = mem.journal.pick()) artwork(c, *pinned, 141, 247, 2);
    if (const auto* boat = mem.past.boat()) paperBoat(c, *boat, 654, 410, 49);
    const auto& agreement = mem.growth.agreement;
    if (agreement.parked()) {
      c.fillRoundRect(211, 324, 130, 35, 14, teal);
      label(c, 276, 342, "留着一对", ivory, true);
    }
    if (!visiting() && world_.action() == A::Play) {
      shellBoard(c, mem.past.shells, world_.guestCard());
      if (agreement.parked()) {
        button(c, later_button, "先放着", teal);
        button(c, release_button, "让她收尾", ivory, ink);
      }
    }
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
  if (world_.hasGallery()) button(c, loft_button, gallery() ? "卧室" : "阁楼", wood);
  button(c, room_button, visiting() ? "找她" : studio() ? "卧室" : "画室", ivory, ink);
  button(c, diary_button, "手记");
  button(c, call_button, "聊聊");
  button(c, tool_button, "工具");
  if (!store_.writable()) button(c, {230,18,152,58}, "临时生活", wood);
}

unsigned LifeRoom::pages() const {
  const auto& mem = world_.memory();
  switch (view_) {
    case View::Album: return std::min<unsigned>(mem.completed, life::kAlbum);
    case View::Diary: return std::min<unsigned>(mem.journal.days, life::kDiaryDays);
    case View::Sea: return std::min<unsigned>((mem.journal.selections + 2) / 3, life::kPicks / 3);
    case View::Events: return (std::min<unsigned>(mem.events, life::kHistory) + 5) / 6;
    case View::Boat: return std::min<unsigned>(mem.past.boats, mem.past.shelf.size());
    default: return 0;
  }
}

void LifeRoom::drawDay(M5Canvas& c) {
  const auto& mem = world_.memory();
  const auto* day = mem.journal.entry(index_);
  if (!day) {
    label(c, 640, 340, "等时钟对好，再记下今天的事。", ink);
    return;
  }
  const auto date = dateText(day->date * 86400, 0, true).substring(0, 5);
  label(c, 302, 242, date, wood);
  label(c, 302, 286, String("第 ") + (mem.journal.days - index_) + " 页", teal);
  c.drawFastVLine(422, 216, 288, 0xdc72);
  const life::Picture* chosen = nullptr;
  for (unsigned i = 0; const auto* p = mem.journal.pick(i); ++i) {
    if (life::Time{p->finished, time_.offset_minutes}.local() / 86400 == day->date) {
      chosen = p;
      break;
    }
  }
  const auto* notes = mem.notes(index_);
  const bool has_boat = notes && notes->boat && mem.past.boat(mem.past.boats - notes->boat);
  if (has_boat) {
    button(c, paper_button, "打开纸船", teal);
  } else if (chosen) {
    artwork(c, *chosen, 238, 336, 4);
    label(c, 302, 487, title(*chosen), ink, true);
  }
  int y = 216;
  const auto write = [&](const String& text) {
    label(c, 774, y, text, ink);
    c.drawFastHLine(480, y + 21, 588, 0xe5f4);
    y += 44;
  };
  if (day->paintings) {
    write(String("画了 ") + day->paintings + " 幅画。");
    if (chosen) write(String("留给长卷的是《") + title(*chosen) + "》。");
  } else if (!index_ && mem.draft.seed) write("画还没画完，我把草稿收好了。");
  if (day->pages) write(String("在窗边翻了 ") + day->pages + " 页小诗。");
  if (day->listens) write("听歌的时候，想到了星星。");
  if (notes && notes->boat) write(String("第 ") + notes->boat + " 艘纸船，停在窗台。");
  if (day->date == mem.growth.last_joint_day) write("留着的最后一对，是你翻开的。");
  else if (notes && notes->together) write("今天，你也来翻了贝壳。");
  else if (notes && notes->games) write("地毯上的贝壳，一对也没剩。");
  else if (day->visits) write("你也来过我的房间。");
  else if (day->naps) write("在床上打了个盹。");
  if (notes && notes->written) {
    write(notes->together ? "想记住一起翻贝壳的时候。" :
          notes->boat ? "要是有一天，纸船也能出海呢？" : "今天的海，就收在这里吧。");
  }
  if (y == 216) write("这一页还空着。");
}

void LifeRoom::drawProject(M5Canvas& c) {
  const auto& m = world_.memory();
  const auto& p = m.growth.project;
  const auto& dream = m.growth.dream;
  label(c, 722, 224, life::goalName(p.aim), ink);
  label(c, 722, 277, life::stepName(p.step), teal);
  if (p.source) {
    const life::Picture* source = nullptr;
    for (unsigned i = 0; const auto* art = m.latest(i); ++i) if (art->seed == p.source) source = art;
    if (!source && p.outcome) {
      if (const auto* boat = m.past.boat(m.past.boats - p.outcome)) source = &boat->source;
    }
    if (source) {
      artwork(c, *source, 223, 205, 6);
      label(c, 319, 422, title(*source), wood, true);
    }
  }
  if (p.outcome) label(c, 722, 328, String("做成了第 ") + p.outcome + " 艘纸船", wood, true);
  else if (p.attempts) label(c, 722, 328, String("试过 ") + p.attempts + " 回", wood, true);
  else if (p.why == life::Reason::SameColor) label(c, 722, 328, "窗台上的船有两艘撞色了。", wood, true);
  else if (p.why == life::Reason::Starlight) label(c, 722, 328, "刚画的星星还没搭过船呢。", wood, true);
  else if (p.why == life::Reason::Poem) label(c, 722, 328, "上次那句诗，已经跟着船走了。", wood, true);
  if (dream.title[0]) {
    label(c, 722, 391, String("我想") + dream.title.data(), ink);
    label(c, 722, 435, dream.reconsidered ? "这个念头可以再想想了。" :
        dream.need == life::Need::None ? "想从手边的事开始。" : "现在还做不到，先把它收好。", wood, true);
  }
  const auto& a = m.growth.agreement;
  if (a.pending()) label(c, 640, 495, String(a.parked() ? "相框里留了一对，等到 " : "下一局留一对，等到 ") +
      dateText(a.until, time_.offset_minutes, true), teal, true);
}

void LifeRoom::drawBoat(M5Canvas& c) {
  const auto& past = world_.memory().past;
  const auto* boat = past.boat(index_);
  if (!boat) return;
  label(c, 793, 136, dateText(boat->finished, time_.offset_minutes, true), wood, true);
  artwork(c, boat->source, 236, 212, 6);
  paperBoat(c, *boat, 332, 517, 78);
  label(c, 776, 232, String("第 ") + (past.boats - index_) + " 艘纸船", wood);
  label(c, 776, 287, String("纸的颜色来自《") + title(boat->source) + "》。", ink);
  label(c, 776, 345, life::pageText(boat->verse), teal);
  if (!boat->signed_star) {
    button(c, sign_button, "画上一颗星", teal);
    label(c, 776, 495, "下一幅新画里，也会有星星。", wood, true);
  } else label(c, 776, 436, "船上多了你画的星星。", wood);
}

void LifeRoom::drawSea(M5Canvas& c) {
  const auto& book = world_.memory().journal;
  const auto count = book.panels(index_);
  if (count) label(c, 783, 137, String("第 ") + ((book.selections + 2) / 3 - index_) + " 卷", wood);
  for (unsigned i = 0; i < 3; ++i) {
    const int x = 228 + 300 * i;
    c.fillRoundRect(x - 8, 206, 240, 240, 8, 0xe5f4);
    if (const auto* p = book.panel(i, index_)) {
      artwork(c, *p, x, 214, 7);
      label(c, x + 112, 470, String(title(*p)) + "  " +
          dateText(p->finished, time_.offset_minutes, true).substring(0, 5), ink);
    } else {
      c.drawRoundRect(x, 214, 224, 224, 8, 0xc4ca);
      label(c, x + 112, 327, i ? "留给另一天" : "等第一幅画", wood);
    }
  }
  label(c, 640, 512, count == 3 ? "三次落笔，三天的海。" : "每天的第一幅画，我想留在这里。", teal);
}

void LifeRoom::drawBook(M5Canvas& c) {
  const auto& m = world_.memory();
  const bool album = view_ == View::Album;
  c.fillRoundRect(114, 96, 1052, 552, 32, ink);
  c.fillRoundRect(120, 95, 1040, 544, 28, ivory);
  label(c, 322, 138, album ? "大肥鱼的画册" : view_ == View::Boat ? "折进船里的诗" :
      view_ == View::Sea ? "三天的海" : view_ == View::Events ? "最近的事" :
      view_ == View::Project ? "我的打算" : "大肥鱼的手记", ink);
  button(c, close_button, "合上");
  c.drawFastHLine(164, 177, 952, 0xdc72);
  const auto total = pages();
  if (view_ == View::Diary) {
    button(c, project_button, "我的打算", teal);
    label(c, 800, 138, String("生日  ") + dateText(m.birthday, time_.offset_minutes, true), wood, true);
    drawDay(c);
  } else if (view_ == View::Project) {
    button(c, project_button, "看手记", teal);
    drawProject(c);
  } else if (view_ == View::Sea) {
    drawSea(c);
  } else if (view_ == View::Boat) {
    drawBoat(c);
  } else if (album) {
    if (const auto* art = m.latest(index_)) {
      artwork(c, *art, 298, 215, 10);
      label(c, 842, 280, String("《") + title(*art) + "》", ink);
      label(c, 842, 342, dateText(art->finished, time_.offset_minutes, true), wood);
      label(c, 842, 414, String("第 ") + (m.completed - index_) + " 幅", teal);
    } else label(c, 640, 350, "第一张画还在路上。", ink);
  } else {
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
  button(c, events_tab, view_ == View::Events ? "看手记" : "最近的事", wood);
  button(c, book_tab, album ? "看手记" : String("看画册  ") + m.completed, teal);
  button(c, sea_tab, view_ == View::Sea ? "看手记" : "三天的海", teal);
}

void LifeRoom::drawActor(M5Canvas& c, int pose, bool left, int bob) {
  if (!visiting()) {
    c.fillEllipse(x_, y_ - 8, 76, 10, cached_room_ == 1 ? ink : 0xb3ea);
    sprite(c, pose, x_ - 128, y_ - 248 - bob, left);
    if ((pose == 5 || pose == 14) && world_.memory().latest()) {
      // Let her hold up the picture that actually reached the album.
      life::paint(*world_.memory().latest(), life::kSide, pixels_);
      const int y = y_ - 112 - bob;
      c.fillRect(x_ - 24, y, 56, 44, 0xffde);
      for (int row = 0; row < 44; ++row) {
        for (int col = 0; col < 44; ++col) {
          const auto pixel = pixels_[row * 32 / 44 * 32 + col * 32 / 44];
          c.drawPixel(x_ - 18 + col, y + row, pixel);
        }
      }
    }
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
  const char* line = hint_ms_ ? hint_ : visiting() ? "" : world_.bubble();
  if (!*line) return;
  c.setFont(&fonts::efontCN_24);
  if (c.textWidth(line) > 618) line = "没接通。点「工具」看看连接情况吧。";
  const int width = std::clamp<int>(c.textWidth(line) + 52, 168, 670);
  const int x = visiting() ? (1280 - width) / 2 : std::clamp(x_ - width / 2, 14, 1266 - width);
  const int y = visiting() ? 626 : y_ - 320;
  c.fillRoundRect(x, y + 3, width, 56, 20, wood);
  c.fillRoundRect(x, y, width, 56, 20, ivory);
  if (!visiting()) c.fillTriangle(x_ - 10, y + 54, x_ + 10, y + 54, x_, y + 66, ivory);
  label(c, x + width / 2, y + 28, line, ink);
}

Rect LifeRoom::draw(M5Canvas& c, std::uint32_t now, bool full) {
#if defined(CODEX_HAS_ROOM_ART)
  const int room = gallery() ? 3 : studio() ? 2 : time_.known() &&
      (time_.hour() >= 19 || time_.hour() < 6) ? 1 : 0;
  static_assert(sizeof(room_art::rooms) / sizeof(room_art::Blob) == 4 &&
                sizeof(room_art::poses) / sizeof(room_art::Blob) == 27,
                "Regenerate the local room pack using scripts/build-life-room.mjs");
  const auto& past = world_.memory().past;
  const auto& game = past.shells;
  const unsigned tiles = game.first | (game.second << 4) | (game.matched << 8);
  const unsigned dial = world_.action() == A::Build ? world_.age() / 1500 : past.folding_ms / 15'000;
  const unsigned minute = time_.epoch / 60;
  const unsigned timer = (world_.timerMs() + 999) / 1000;
  full = full || redraw_ || tiles != last_tiles_ || past.boats != last_boats_ ||
         dial != last_dial_ || room != cached_room_ || minute != last_minute_ ||
         world_.action() != last_activity_ || timer != last_timer_ || last_strokes_ != world_.strokes();
  if (!full && (view_ != View::Room || now - last_frame_ < 80)) return {};
  updatePosition(now);
  const int pose = poseFor(world_, walking_, now);
  const int bob = walking_ ? (now / 80 % 2) * 3 : std::abs(static_cast<int>(now / 360 % 6) - 3);
  const auto* line = hint_ms_ ? hint_ : visiting() ? "" : world_.bubble();
  if (visiting() && last_line_ != line) full = true;
  if (visiting() && !full) return {};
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
  // At the bed a wide bubble shifts toward the centre to stay on screen.
  // Include that shift both when drawing the text and when erasing it.
  const int x = std::clamp(std::min(last_x_, x_) - margin, 0, 1280 - margin * 2);
  const int y = std::max(0, std::min(last_y_, y_) - 326);
  const int w = std::clamp(std::max(last_x_, x_) + margin, margin * 2, 1280) - x;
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
  last_dial_ = dial;
  last_tiles_ = tiles;
  last_boats_ = past.boats;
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
  result["lifeSaved"] = store_.writable() && !world_.dirty() && store_.caughtUp(world_.memory());
  result["lifeStoreError"] = static_cast<unsigned>(store_.error());
  result["lifeCommitted"] = store_.committed();
  result["lifeBackup"] = store_.backupGeneration();
  result["lifeDmaBlock"] = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT);
  result["lifeActivity"] = life::activityName(world_.action());
  const auto& journal = world_.memory().journal;
  result["lifeAway"] = visiting();
  result["lifeDays"] = journal.days;
  result["lifeSelections"] = journal.selections;
  result["lifeSeries"] = store_.series();
  result["lifePage"] = index_;
  result["lifeRead"] = world_.memory().page;
  result["lifeInspiration"] = true;
  const auto& past = world_.memory().past;
  const auto& growth = world_.memory().growth;
  result["lifeApi"] = 1;
  result["lifeUptimeMs"] = last_tick_;
  result["lifeQuiet"] = quiet(last_tick_);
  result["lifeCanSave"] = can_save_ && durable() && time_.known() && !world_.sleeping();
  result["lifeRevision"] = store_.agreement().revision;
  result["lifeAgreement"] = static_cast<unsigned>(store_.agreement().state);
  result["lifeReason"] = static_cast<unsigned>(growth.project.why);
  result["lifeGoal"] = static_cast<unsigned>(growth.project.aim);
  result["lifeStep"] = static_cast<unsigned>(growth.project.step);
  result["lifeAttempts"] = growth.project.attempts;
  result["lifeOutcome"] = growth.project.outcome;
  result["lifeSource"] = growth.project.source;
  result["lifeChange"] = growth.change;
  result["lifeChangedAt"] = growth.changed_at;
  result["lifeMaterial"] = static_cast<unsigned>(growth.material);
  result["lifeOpenIdea"] = growth.change > growth.considered &&
      (!growth.dream.title[0] || growth.dream.reconsidered);
  if (growth.dream.title[0]) {
    result["lifeDream"] = growth.dream.title.data();
    result["lifeOrigin"] = static_cast<unsigned>(growth.dream_origin);
    result["lifeReconsidered"] = growth.dream.reconsidered != 0;
    result["lifeNeed"] = static_cast<unsigned>(growth.dream.need);
  }
  unsigned skies = 0;
  for (unsigned i = 0; const auto* boat = past.boat(i); ++i) skies |= (boat->source.palette + 1) << (i * 4);
  result["lifeSkies"] = skies;
  result["lifeBoats"] = past.boats;
  result["lifeFold"] = past.folding_ms / 1000;
  result["lifePairs"] = __builtin_popcount(past.shells.matched) / 2;
  result["lifeGames"] = world_.memory().notes() ? world_.memory().notes()->games : 0;
  if (const auto* first = journal.panel(0)) {
    auto art = result["lifePanel"].to<JsonObject>();
    art["seed"] = first->seed;
    art["motif"] = static_cast<unsigned>(first->motif);
    art["palette"] = first->palette;
    art["stars"] = first->stars;
    art["finished"] = first->finished;
  }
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
