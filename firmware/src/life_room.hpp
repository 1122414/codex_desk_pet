#pragma once

#include <ArduinoJson.h>
#include <M5Unified.h>

#include "codex_core/input.hpp"
#include "life_store.hpp"

namespace codex::firmware {

enum class RoomAction { None, Tools, Call };

class LifeRoom {
 public:
  bool begin(bool mounted);
  void update(std::uint32_t now, life::Time time, bool music, bool interrupted,
              bool can_save, bool low_battery);
  Rect draw(M5Canvas& canvas, std::uint32_t now, bool full);
  RoomAction touch(Point point, TouchPhase phase, std::uint32_t now);
  bool drawPortrait(M5Canvas& canvas, int x, int y);
  void describe(JsonObject result) const;
  bool apply(const life::Change& change, std::uint32_t now);
  const life::Agreement& agreement() const { return store_.agreement(); }
  bool durable() const { return store_.writable() && store_.committed() != 0; }
  unsigned generation() const { return store_.committed(); }
  const life::World& world() const { return world_; }
  bool inspire(std::uint32_t after, life::Inspiration idea) {
    return available() && started_ && world_.inspire(after, idea);
  }
  void callFailed(const String& detail) {
    error_ = detail;
    showHint(error_.c_str());
  }
  bool available() const { return background_ != nullptr; }

 private:
  enum class View { Room, Diary, Album, Sea, Events, Boat, Project };
  void drawProject(M5Canvas& canvas);
  void drawBar(M5Canvas& canvas);
  void drawFrames(M5Canvas& canvas);
  unsigned pages() const;
  void drawBook(M5Canvas& canvas);
  void drawDay(M5Canvas& canvas);
  void drawSea(M5Canvas& canvas);
  void drawBoat(M5Canvas& canvas);
  void drawActor(M5Canvas& canvas, int pose, bool left, int bob);
  void updatePosition(std::uint32_t now);
  bool sprite(M5Canvas& canvas, int pose, int x, int y, bool left);
  void artwork(M5Canvas& canvas, const life::Picture& p, int x, int y, int scale, unsigned rows = 32);
  void showHint(const char* text);

  life::World world_;
  LifeStore store_;
  life::Time time_;
  life::Pixels pixels_{};
  std::uint16_t* background_ = nullptr;
  std::uint16_t* sprites_ = nullptr;
  std::uint16_t* mirror_ = nullptr;
  bool started_ = false;
  bool can_save_ = false;
  bool redraw_ = true;
  bool pressed_ = false;
  bool person_pressed_ = false;
  enum class Visit { None, Bedroom, Studio, Gallery };
  Visit visit_ = Visit::None;
  bool visiting() const { return visit_ != Visit::None; }
  bool quiet(std::uint32_t now) const {
    return view_ == View::Room && !visiting() && !pressed_ &&
        (!down_at_ || now - down_at_ >= 120'000) && !world_.timerMs();
  }
  Visit location() const;
  Visit visibleRoom() const { return visiting() ? visit_ : location(); }
  bool gallery() const { return visibleRoom() == Visit::Gallery; }
  bool studio() const { return visibleRoom() == Visit::Studio; }
  void visit(Visit room);
  bool walking_ = false;
  int facing_ = 1;
  int x_ = 640;
  int y_ = 640;
  std::uint32_t down_at_ = 0;
  std::uint32_t last_tick_ = 0;
  std::uint32_t last_frame_ = 0;
  unsigned decode_errors_ = 0;
  std::uint32_t frames_ = 0;
  std::uint32_t hint_ms_ = 0;
  String error_;
  const char* hint_ = "";
  View view_ = View::Room;
  unsigned index_ = 0;
  int cached_room_ = -1;
  int last_x_ = 640;
  int last_y_ = 640;
  int last_pose_ = -1;
  int last_bob_ = 0;
  unsigned last_strokes_ = 0;
  unsigned last_dial_ = 0;
  unsigned last_tiles_ = 0;
  unsigned last_boats_ = 0;
  unsigned last_minute_ = 0;
  unsigned last_timer_ = 0;
  String last_line_;
  life::Activity last_activity_ = life::Activity::Count;
};

}  // namespace codex::firmware
