#pragma once

#include "life_room.hpp"
#include <cstring>

namespace codex::firmware {

// The authenticated USB dispatcher supplies command + commandId. This port never
// takes a filename, a shell instruction, an arbitrary tool name or a transcript.
inline bool lifeCommand(LifeRoom& room, const String& command, JsonObjectConst payload,
                        JsonObject result, std::uint32_t now) {
  using Kind = life::Change::Kind;
  const bool idea = command == "life.idea";
  const bool query = command == "life.query";
  if ((!idea && !query && command != "life.reserve" && command != "life.release") ||
      payload.size() != (query ? 4U : idea ? 8U : 6U) ||
      !payload["version"].is<unsigned>() || payload["version"].as<unsigned>() != 1) return false;
  life::Change change;
  if (!query) {
    if (!payload["at"].is<std::uint32_t>() || !payload["expected"].is<std::uint32_t>()) return false;
    change.expected = payload["expected"].as<std::uint32_t>();
    change.at = payload["at"].as<std::uint32_t>();
  }
  if (idea) {
    const auto title = payload["title"].as<JsonString>();
    if (!title || title.size() > 48 || !payload["need"].is<unsigned>() || !payload["aim"].is<unsigned>()) return false;
    change.kind = Kind::Idea;
    std::memcpy(change.idea.title.data(), title.c_str(), title.size());
    change.idea.need = static_cast<life::Need>(payload["need"].as<unsigned>());
    change.idea.experiment = static_cast<life::Aim>(payload["aim"].as<unsigned>());
    if (std::strlen(title.c_str()) != title.size() || !life::validTitle(change.idea.title) || change.idea.need > life::Need::Compose ||
        change.idea.experiment > life::Aim::Verse) return false;
  } else {
    const auto event = payload["event"].as<JsonString>();
    if (!event || event.size() != 32) return false;
    for (unsigned i = 0; i < event.size(); ++i) {
      const char c = event.c_str()[i];
      if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
      change.event[i] = c;
    }
    change.kind = command == "life.release" ? Kind::Release : Kind::Reserve;
  }
  const bool wrote = !query && room.apply(change, now);
  const auto& agreement = room.agreement();
  const bool matched = !idea && room.durable() && agreement.event == change.event;
  result["version"] = 1;
  result["saved"] = wrote;
  result["generation"] = room.generation();
  if (!idea) {
    result["matched"] = matched;
    result["revision"] = agreement.revision;
    if (matched) {
      result["event"] = agreement.event.data();
      result["state"] = static_cast<unsigned>(agreement.state);
      result["until"] = agreement.until;
    }
  }
  return true;
}

}  // namespace codex::firmware
