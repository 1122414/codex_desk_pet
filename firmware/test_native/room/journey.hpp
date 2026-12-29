#pragma once

#include <SD_MMC.h>
#include <iostream>
#include <memory>
#include <string>

#include "life_commands.hpp"

// Optional integration fixture. The host drives only the clock, two taps on
// the actual room and the authenticated command payload. The card is in RAM.
inline int runJourney() {
  using namespace codex;
  using namespace codex::firmware;
  std::unique_ptr<LifeRoom> room;
  unsigned epoch = 1797296400, now = 0;
  const auto update = [&] { room->update(now, {epoch}, false, false, true, false); };
  const auto boot = [&] {
    room = std::make_unique<LifeRoom>();
    if (!room->begin(true)) return false;
    now = 1000;
    update();
    return true;
  };
  if (!boot()) return 1;
  std::string line;
  while (std::getline(std::cin, line)) {
    JsonDocument input, result;
    if (line.size() > 2048 || deserializeJson(input, line)) return 2;
    JsonObject out = result.to<JsonObject>();
    if (input["command"].is<const char*>()) {
      if (!lifeCommand(*room, input["command"].as<const char*>(), input.as<JsonObjectConst>(), out, now)) return 3;
    } else {
      if (input["boot"] == true && !boot()) return 4;
      if (input["jump"].is<unsigned>()) {
        const unsigned jump = input["jump"].as<unsigned>();
        if (jump > 86400) return 5;
        epoch += jump;
        now += jump * 1000;
        update();
      }
      const unsigned count = input["tick"] | 0U;
      if (count > 86400) return 6;
      for (unsigned i = 0; i < count; ++i) {
        ++epoch;
        now += 1000;
        update();
        const auto& m = room->world().memory();
        if (input["park"] == true && room->agreement().parked() && m.growth.agreement.parked()) break;
        if (input["clear"] == true && !m.past.shells.active() && !room->world().sleeping()) break;
      }
      if (input["look"].is<unsigned>()) {
        const auto tap = [&](short x, short y) {
          room->touch({x, y}, TouchPhase::Pressed, now);
          room->touch({x, y}, TouchPhase::Released, now);
        };
        const auto& game = room->world().memory().past.shells;
        if (!room->agreement().parked()) return 7;
        tap(271, 282);
        unsigned left = input["look"].as<unsigned>();
        for (unsigned i = 0; left && i < life::kShells; ++i) {
          if (game.visible(i)) continue;
          tap(378 + i % 4 * 103, 500 + i / 4 * 99);
          --left;
        }
      }
      room->describe(out);
      const auto& m = room->world().memory();
      out["epoch"] = epoch;
      out["joint"] = m.growth.last_joint_day;
      out["deadline"] = room->agreement().until;
      out["stars"] = m.past.boat() && m.past.boat()->source.stars;
      out["source"] = m.past.boat() ? m.past.boat()->source.seed : 0;
      out["tried"] = m.growth.dream.explored != 0;
    }
    std::string encoded;
    serializeJson(result, encoded);
    std::cout << encoded << std::endl;
  }
  return 0;
}
