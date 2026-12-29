#include "journey.hpp"

#include <cassert>
#include <cstring>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <vector>

using namespace codex;
using namespace codex::firmware;

int main(int argc, char** argv) {
  if (argc == 2 && !std::strcmp(argv[1], "--journey")) return runJourney();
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
  const auto propose = [&](const char* title, bool extra) {
    JsonDocument request, response;
    request["command"] = "life.idea";
    request["commandId"] = "fixture-idea";
    request["version"] = 1;
    request["expected"] = room.world().memory().growth.change;
    request["at"] = epoch + now / 1000;
    request["need"] = static_cast<unsigned>(life::Need::Travel);
    request["aim"] = 0;
    request["title"] = title;
    if (extra) request["tool"] = "open";
    return lifeCommand(room, "life.idea", request.as<JsonObjectConst>(), response.to<JsonObject>(), now) &&
        response["saved"] == true;
  };
  assert(!propose("到海那边看看", true));
  assert(!propose("海/船", false));
  assert(propose("去看看海的另一边", false));
  assert(!propose("去看看海的另一边", false));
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
  // Move to the actual closing hour selected from today's painting. No pages
  // or activities are interpolated across this gap.
  const auto writing_hour = 14 + room.world().memory().journal.pick()->seed % 7;
  const auto current_hour = life::Time{epoch + now / 1000}.hour();
  assert(current_hour < writing_hour && !room.world().memory().notes()->written);
  epoch += (writing_hour - current_hour) * 3600;
  until(life::Activity::Write, 300);
  run(3400); shot("writing");
  run(78000);
  tap(948, 45); shot("journal");
  tap(1060, 134);
  tap(1190, 378); run(3500); shot("tea");
  tap(665, 145); run(3000); shot("spyglass");
  assert(room.world().action() == life::Activity::Watch);
  const auto ask = [&](const char* op, const char* event, unsigned version = 1) {
    JsonDocument request, response;
    request["command"] = op;
    request["commandId"] = "fixture-action";
    request["version"] = version;
    request["event"] = event;
    if (std::strcmp(op, "life.query") != 0) {
      request["expected"] = 0;
      request["at"] = epoch + now / 1000;
    }
    if (!lifeCommand(room, op, request.as<JsonObjectConst>(), response.to<JsonObject>(), now))
      response["rejected"] = true;
    return response;
  };
  const char* id = "0123456789abcdef0123456789abcdef";
  assert(ask("life.reserve", "no")["rejected"] == true);
  assert(ask("life.reserve", id, 2)["rejected"] == true);
  assert(ask("life.reserve", id)["saved"] == true);
  assert(ask("life.reserve", id)["saved"] == false);
  assert(ask("life.query", id)["state"] == static_cast<unsigned>(life::Promise::NextDeal));
  assert(ask("life.query", "1123456789abcdef0123456789abcdef")["matched"] == false);
  tap(271, 282);
  for (int i = 0; i < 120 && !room.world().memory().growth.agreement.parked(); ++i) run(1000);
  assert(room.world().memory().growth.agreement.parked());
  run(3500); shot("reserved");
  assert(ask("life.query", id)["state"] == static_cast<unsigned>(life::Promise::Waiting));
  const auto layout = past.shells.tiles;
  std::vector<unsigned> left;
  for (unsigned i = 0; i < 8; ++i) if (!past.shells.visible(i)) left.push_back(i);
  assert(left.size() == 2);
  const auto turn = [&](unsigned i) { tap(378 + i % 4 * 103, 500 + i / 4 * 99); };
  tap(271, 282); run(3700); shot("reserved-open");
  turn(left[0]); run(5200); shot("reserved-one");
  assert(room.world().guestCard() == left[0] && !past.shells.shared);
  tap(206, 493); run(500);
  assert(room.world().guestCard() == life::kShells && !past.shells.shared);
  tap(271, 282);
  assert(layout == past.shells.tiles);
  turn(left[1]); turn(left[0]);
  run(3000); shot("reserved-kept");
  assert(ask("life.query", id)["state"] == static_cast<unsigned>(life::Promise::Kept));
  tap(948, 45); shot("shared-day");
  tap(534, 137); shot("project");
  tap(1075, 145);
  room.describe(status.to<JsonObject>());
  assert(status["lifeView"] == 0 && status["lifeDecodeErrors"] == 0);
  assert(status["lifeQuiet"] == false && status["lifeUptimeMs"] == now - 100);
  std::cout << frames << " updates match the canvas, " << checks << " previews verified\n";
}
