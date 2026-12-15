#include "life_room.hpp"

#include <cassert>
#include <cstring>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <vector>

using namespace codex;
using namespace codex::firmware;

int main() {
  M5Canvas canvas;
  canvas.setPsram(true);
  canvas.setColorDepth(16);
  assert(canvas.createSprite(1280, 720));
  LifeRoom room;
  assert(room.begin(true));
  unsigned now = 0, epoch = 2'000'000'000, frames = 0, checks = 0;
  std::vector<unsigned char> rgb(1280 * 720 * 3);
  std::vector<unsigned short> lcd(1280 * 720);
  const auto run = [&](unsigned ms, bool music = false) {
    for (unsigned i = 0; i < ms; i += 100, now += 100) {
      room.update(now, {epoch + now / 1000}, music, false, true, false);
      const auto r = room.draw(canvas, now, now == 0);
      if (!r.width) continue;
      const auto* pixels = static_cast<unsigned short*>(canvas.getBuffer());
      assert(r.x >= 0 && r.y >= 0 && r.x + r.width <= 1280 && r.y + r.height <= 720);
      for (int y = r.y; y < r.y + r.height; ++y) {
        const int offset = y * 1280 + r.x;
        std::memcpy(lcd.data() + offset, pixels + offset, r.width * 2);
      }
      if (std::memcmp(lcd.data(), pixels, lcd.size() * 2)) {
        std::cerr << "Undrawn pixels at " << now << " ms (" << r.x << ", " << r.y
                  << ", " << r.width << ", " << r.height << ")\n";
        std::exit(1);
      }
      ++frames;
    }
  };
  const auto tap = [&](short x, short y) {
    room.touch({x, y}, TouchPhase::Pressed, now);
    run(100);
    room.touch({x, y}, TouchPhase::Released, now);
    run(200);
  };
  const auto shot = [&](const char* name) {
    canvas.readRectRGB(0, 0, 1280, 720, rgb.data());
    for (std::size_t i = 0; i < rgb.size(); i += 3) {
      // The transparent key must never appear as an opaque magenta pixel.
      assert(rgb[i] < 248 || rgb[i + 1] >= 4 || rgb[i + 2] < 248);
    }
    std::ofstream file(std::string(name) + ".rgb", std::ios::binary);
    file.write(reinterpret_cast<const char*>(rgb.data()), rgb.size());
    assert(file.good());
    ++checks;
  };
  run(1000); shot("hello");
  run(6300); shot("window");
  run(10500); shot("painting");
  run(26000); shot("draft");
  run(13800); shot("show");
  run(15000); shot("build");
  run(16000); shot("home");
  assert(room.world().memory().completed == 1 && room.world().memory().clock_minutes);
  tap(948, 45); shot("diary");
  tap(420, 576); shot("events");
  tap(643, 575); shot("album");
  tap(870, 570); shot("sea1");
  tap(1075, 145);
  tap(813, 49); shot("visit");
  tap(830, 44); shot("return");
  assert(room.world().action() == life::Activity::Window);
  tap(794, 380);
  run(2500); shot("reading");
  assert(room.world().action() == life::Activity::Read);
  run(46000, true); shot("music");
  epoch += 43200;
  run(1200); shot("sleep");
  assert(room.world().action() == life::Activity::Sleep);
  room.callFailed("先把语音连好再来找我聊天吧。现在可以摸摸头哦。");
  run(5500);
  epoch += 43200;
  run(8000); tap(1112, 400); run(41000);
  epoch += 86400;
  run(16000); tap(1112, 400); run(54500);
  assert(room.world().action() == life::Activity::Gallery);
  shot("loft");
  tap(951, 39); tap(872, 574); shot("sea3");
  JsonDocument status;
  room.describe(status.to<JsonObject>());
  assert(status["lifeView"] == 3 && status["lifeDecodeErrors"] == 0);
  tap(1060, 134);
  const auto until = [&](life::Activity activity, unsigned timeout) {
    for (unsigned i = 0; i < timeout && room.world().action() != activity; ++i) run(1000);
    assert(room.world().action() == activity);
  };
  until(life::Activity::Fold, 600);
  run(19000); shot("fold");
  run(35000); shot("finished");
  run(9800); shot("sill");
  const auto& past = room.world().memory().past;
  assert(past.boat() && !past.boat()->signed_star);
  tap(655, 390); shot("boat");
  tap(780, 427); shot("signed");
  assert(past.boat()->signed_star);
  tap(1060, 134);
  tap(948, 45); shot("today");
  tap(306, 394);
  room.describe(status.to<JsonObject>());
  assert(status["lifeView"] == 5);
  tap(1060, 134);
  tap(271, 282);
  run(2600); shot("shells");
  tap(378, 500);
  assert(past.shells.shared && past.shells.first == 0);
  tap(483, 500); shot("turned");
  for (int i = 0; i < 100 && !past.shells.won(); ++i) run(1000);
  assert(past.shells.won());
  shot("together");
  until(life::Activity::Write, 300);
  run(3400); shot("writing");
  run(78000);
  tap(948, 45); shot("journal");
  tap(1060, 134);
  tap(1190, 378); run(3500); shot("tea");
  tap(665, 145); run(3000); shot("spyglass");
  assert(room.world().action() == life::Activity::Watch);
  room.describe(status.to<JsonObject>());
  assert(status["lifeView"] == 0 && status["lifeDecodeErrors"] == 0);
  std::cout << frames << " updates match the canvas, " << checks << " previews verified\n";
}
