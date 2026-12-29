#include "codex_core/life.hpp"

#include <algorithm>

namespace codex::life {
namespace {
constexpr unsigned day = 86400;

bool validId(const EventId& event) {
  for (unsigned i = 0; i < event.size(); ++i) {
    const char c = event[i];
    if (i >= 32 ? c != 0 : !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  }
  return true;
}

bool threeSkies(const Pastimes& past) {
  const auto* a = past.boat(), *b = past.boat(1), *c = past.boat(2);
  return c && skyColor(a->source) != skyColor(b->source) && skyColor(a->source) != skyColor(c->source) &&
      skyColor(b->source) != skyColor(c->source);
}
}  // namespace

bool validTitle(const DreamTitle& title) {
  // Only plain U+4E00 .. U+9FFF text. No controls, paths, markup or trailing data.
  unsigned n = 0;
  while (n < 48 && title[n]) {
    const auto* p = reinterpret_cast<const unsigned char*>(&title[n]);
    if ((p[0] & 0xf0) != 0xe0 || (p[1] & 0xc0) != 0x80 || (p[2] & 0xc0) != 0x80) return false;
    const unsigned cp = ((p[0] & 15) << 12) | ((p[1] & 63) << 6) | (p[2] & 63);
    if (cp < 0x4e00 || cp > 0x9fff) return false;
    n += 3;
  }
  return n >= 6 && std::all_of(title.begin() + n, title.end(), [](char c) { return !c; });
}

bool Agreement::valid(const ShellGame& game) const {
  if (state == Promise::Empty) return !revision && !until && event == EventId{};
  if (state > Promise::Expired || !revision || until <= 1'700'000'000 || !validId(event)) return false;
  const auto pairs = __builtin_popcount(game.matched);
  if (state == Promise::Playing) return game.active() && pairs < 6;
  return !parked() || (game.active() && pairs == 6 && game.first == kShells && game.second == kShells);
}

bool Growth::valid(const Pastimes& past) const {
  if (!agreement.valid(past.shells) || own_draft > 1 || last_joint_day > 50'000 ||
      considered > change || material > Material::Capability || (!change != (material == Material::None)) ||
      (change && !Time{changed_at}.known())) return false;
  for (auto choice : choices) if (choice >= static_cast<unsigned>(Activity::Count)) return false;
  for (auto color : colors) if (color > 4) return false;
  if (project.aim > Aim::Verse || project.why > Reason::Idea || project.step > Step::Dropped ||
      project.attempts > 8 || project.outcome > past.boats ||
      ((project.aim == Aim::None) != (project.step == Step::Idle)) ||
      (project.aim != Aim::None && (!project.since || project.why == Reason::None))) return false;
  if (dream.need > Need::Compose || dream.experiment > Aim::Verse || dream.explored > 1 ||
      dream.reconsidered > 1) return false;
  return dream.title[0] ? validTitle(dream.title) && considered && dream_origin > Material::None &&
      dream_origin <= Material::Capability && Time{dreamed_at}.known() && dreamed_at <= changed_at &&
      (dream.need != Need::None || dream.experiment != Aim::None) :
      !dreamed_at && dream_origin == Material::None && dream.title == DreamTitle{} && dream.need == Need::None && dream.experiment == Aim::None &&
      !dream.explored && !dream.reconsidered;
}

void Growth::experience(Material kind, std::uint32_t epoch) {
  if (!Time{epoch}.known() || epoch < changed_at || change == UINT32_MAX) return;
  ++change;
  material = kind;
  changed_at = epoch;
}

// Sample at most one voluntary activity and one freely chosen palette per local date.
void Growth::newDay(unsigned elapsed) {
  for (auto* history : {&choices, &colors}) {
    const auto shift = std::min<std::size_t>(elapsed, history->size());
    if (!shift) return;
    std::move(history->begin() + shift, history->end(), history->begin());
    std::fill(history->end() - shift, history->end(), 0);
  }
}

void Growth::chose(Activity action) {
  if (!choices.back()) choices.back() = static_cast<unsigned>(action);
}

int Growth::preference(Activity action) const {
  return action != Activity::Hello &&
      std::count(choices.begin(), choices.end(), static_cast<unsigned>(action)) >= 3 ? 1 : 0;
}

int Growth::favoritePalette() const {
  unsigned votes[4]{};
  for (auto color : colors) if (color && color <= 4) ++votes[color - 1];
  const auto* best = std::max_element(votes, votes + 4);
  if (*best < 3 || std::count(votes, votes + 4, *best) != 1) return -1;
  return static_cast<int>(best - votes);
}

bool World::prepare(Memory& copy, const Change& change) const {
  if (sleeping() || !time_.known() || time_.bedtime() || time_.local() / day < memory_.today ||
      (change.at > time_.epoch ? change.at - time_.epoch > 15 : time_.epoch - change.at > 90)) return false;
  copy = memory_;
  auto& growth = copy.growth;
  auto& agreement = growth.agreement;
  if (change.kind == Change::Kind::Idea) {
    const auto& idea = change.idea;
    if (!growth.change || change.expected != growth.change || growth.considered >= growth.change ||
        growth.changed_at > time_.epoch || time_.epoch - growth.changed_at > 180 ||
        !validTitle(idea.title) || idea.explored || idea.reconsidered || idea.experiment > Aim::Verse ||
        idea.need > Need::Compose || (idea.need == Need::None && idea.experiment == Aim::None) ||
        (growth.dream.title[0] && !growth.dream.reconsidered)) return false;
    growth.considered = growth.change;
    growth.dream_origin = growth.material;
    growth.dreamed_at = growth.changed_at;
    growth.dream = idea;
    return true;
  }
  if (!validId(change.event) || change.expected != agreement.revision) return false;
  if (change.kind == Change::Kind::Release) {
    if (!agreement.pending() || agreement.event != change.event || time_.epoch >= agreement.until) return false;
    agreement.state = Promise::Released;
    return true;
  }
  if (change.kind != Change::Kind::Reserve || agreement.pending() || agreement.event == change.event ||
      agreement.revision == UINT32_MAX) return false;
  const auto until = (time_.local() / day + 1) * day + 22 * 3600 - time_.offset_minutes * 60;
  agreement = {agreement.revision + 1, Promise::NextDeal, until, change.event};
  return true;
}

void World::committed(const Memory& saved) {
  const bool released = memory_.growth.agreement.parked() && !saved.growth.agreement.parked();
  memory_ = saved;
  dirty_ = false;
  if (released) {
    guest_card_ = kShells;
    flip_ms_ = 4'500;
  }
}

bool World::reconsider(Need available) {
  auto& g = memory_.growth;
  if (!time_.known() || sleeping() || time_.epoch < g.changed_at || available == Need::None ||
      available != g.dream.need || g.dream.reconsidered ||
      (g.project.active() && g.project.why == Reason::Idea)) return false;
  g.dream.reconsidered = 1;
  g.experience(Material::Capability, time_.epoch);
  dirty_ = true;
  return true;
}

const char* goalName(Aim aim) {
  switch (aim) {
    case Aim::Skies: return "让三艘船带上不同的天色";
    case Aim::Starlight: return "把画里的星光折进纸船";
    case Aim::Verse: return "给下一艘船换一句诗";
    default: return "今天还没想好做什么";
  }
}

const char* stepName(Step step) {
  switch (step) {
    case Step::Look: return "先翻翻旧画";
    case Step::Paint: return "没找到合适的，想重画一张";
    case Step::Read: return "去书里找一句新诗";
    case Step::Fold: return "选好纸了，留给下一艘船";
    case Step::Daylight: return "等白天再试试颜色";
    case Step::Done: return "这一步已经做到了";
    case Step::Shelved: return "先放一放，等有了新材料再说";
    case Step::Dropped: return "试过几回，想换个主意";
    default: return "先看看海吧";
  }
}

const Picture* World::materialForBoat() const {
  const auto& m = memory_;
  const auto& p = m.growth.project;
  const auto* a = m.past.boat(), *b = m.past.boat(1);
  for (unsigned i = 0; const auto* art = m.latest(i); ++i) {
    if ((!p.active() && p.step != Step::Shelved) || p.aim == Aim::Verse) return art;
    if (p.aim == Aim::Starlight && art->stars) return art;
    if (p.aim == Aim::Skies && (!a || skyColor(*art) != skyColor(a->source)) &&
        (!b || skyColor(*art) != skyColor(b->source))) return art;
  }
  return nullptr;
}

void World::considerProject() {
  auto& m = memory_;
  auto& g = m.growth;
  auto& p = g.project;
  const auto* boat = m.past.boat();
  if (!time_.known() || !m.completed || m.past.folding.source.seed || time_.local() / day < m.today) return;
  if (!p.active()) {
    const bool idea = g.dream.title[0] && !g.dream.explored && g.dream.experiment != Aim::None;
    if (!idea && p.step != Step::Idle && p.last_try >= m.today) return;
    if (idea) p = {g.dream.experiment, Reason::Idea, Step::Look, m.today};
    else if (p.step == Step::Shelved) {
      // Only a suitable new material, not a reboot or a date change, can reopen a shelved attempt.
      if (!materialForBoat()) return;
      p.step = Step::Look;
    } else if (!(p.step == Step::Dropped && p.aim == Aim::Skies) &&
        m.past.boat(1) && !threeSkies(m.past) &&
        (skyColor(boat->source) == skyColor(m.past.boat(1)->source) || m.past.boat(2))) {
      p = {Aim::Skies, Reason::SameColor, Step::Look, m.today};
    } else if (boat && !boat->source.stars && m.latest()->stars) {
      p = {Aim::Starlight, Reason::Starlight, Step::Look, m.today};
    } else if (boat && m.page && boat->verse == m.page - 1) {
      p = {Aim::Verse, Reason::Poem, Step::Read, m.today};
    } else return;
    dirty_ = true;
  }
  const auto* material = materialForBoat();
  if (p.step == Step::Daylight && time_.hour() >= 19 && !material) return;
  const bool need_page = !m.page || (p.aim == Aim::Verse && boat && boat->verse == m.page - 1);
  const auto next = !material ? Step::Paint : need_page ? Step::Read : Step::Fold;
  const auto seed = material ? material->seed : 0;
  if (p.step != next || p.source != seed) {
    p.step = next;
    p.source = seed;
    dirty_ = true;
  }
}

void World::learnedFromPicture(const Picture& art) {
  auto& g = memory_.growth;
  auto& p = g.project;
  const bool owned = g.own_draft;
  g.own_draft = 0;
  const bool prompted = p.active() && p.why == Reason::Idea;
  if (!owned) return;
  if (p.step != Step::Paint) {
    if (!prompted) g.experience(Material::Picture, art.finished);
    return;
  }
  p.last_try = memory_.today;
  const auto* choice = materialForBoat();
  if (choice) {
    if (!prompted) g.experience(Material::Picture, art.finished);
    p.source = choice->seed;
    p.step = Step::Fold;
    return;
  }
  ++p.attempts;
  if (!prompted) g.experience(Material::Setback, art.finished);
  p.step = p.attempts >= 4 ? Step::Dropped : p.attempts >= 3 ? Step::Shelved :
      time_.hour() >= 19 ? Step::Daylight : Step::Look;
  if (prompted && (p.step == Step::Dropped || p.step == Step::Shelved)) {
    g.dream.explored = 1;
    if (g.dream.need == Need::None) g.dream.reconsidered = 1;
  }
}

void World::learnedFromBoat(const Boat& boat) {
  auto& g = memory_.growth;
  auto& p = g.project;
  if (p.step != Step::Fold || p.source != boat.source.seed) {
    // A normal evening fold can happen while she waits for daylight. It is not a failed trial.
    g.experience(Material::Boat, boat.finished);
    return;
  }
  p.last_try = memory_.today;
  p.source = boat.source.seed;
  ++p.attempts;
  const auto* older = memory_.past.boat(1);
  const bool done = p.aim == Aim::Skies ? threeSkies(memory_.past) : p.aim == Aim::Starlight ?
      boat.source.stars != 0 : !older || older->verse != boat.verse;
  if (p.why != Reason::Idea) g.experience(Material::Boat, boat.finished);
  p.step = done ? Step::Done : p.attempts >= 5 ? Step::Dropped : Step::Look;
  if (done) p.outcome = memory_.past.boats;
  if (!p.active() && p.why == Reason::Idea) {
    g.dream.explored = 1;  // Trying a related craft does not grant a missing capability.
    if (g.dream.need == Need::None) g.dream.reconsidered = 1;
  }
}

}  // namespace codex::life
