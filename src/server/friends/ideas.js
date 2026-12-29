import { digest } from "./book.js";
import { asleep } from "./board-life.js";

const materials = ["", "picture", "boat", "setback", "capability"];
const bounded = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;

function ready(s) {
  return s?.lifeApi === 1 && !asleep(s) && s.lifeCanSave === true && s.lifeStoreError === 0 && s.lifeCommitted > 0 &&
    s.lifeQuiet === true && s.lifeOpenIdea === true;
}

// Only a witnessed transition, not a snapshot after launch, earns consideration.
// This is also the complete set of data that may cross the local model socket.
export function newMaterial(previous, current) {
  const a = previous?.status, b = current?.status;
  if (!ready(b) || a?.lifeApi !== 1 || asleep(a) || a.lifeQuiet !== true || !a.lifeCanSave || a.lifeStoreError !== 0 || !(a.lifeCommitted > 0) ||
      previous.device !== current.device || current.at <= previous.at || current.at - previous.at > 150_000 ||
      !(b.lifeUptimeMs > a.lifeUptimeMs) || b.lifeCommitted < a.lifeCommitted ||
      b.lifeChange !== a.lifeChange + 1 || !b.lifeArt || b.lifeArt < a.lifeArt || b.lifeBoats < a.lifeBoats) return;
  const event = materials[b.lifeMaterial], at = b.lifeChangedAt * 1000;
  if (!event || !(at >= previous.at - 999 && at <= current.at && current.at - at <= 150_000) ||
      (event === "boat" && b.lifeBoats !== a.lifeBoats + 1) ||
      (["picture", "setback"].includes(event) && b.lifeArt !== a.lifeArt + 1) ||
      (event === "setback" && !b.lifeAttempts) || (event === "capability" && !b.lifeNeed) ||
      !bounded(b.lifeSkies, 0x444) || !bounded(b.lifeGoal, 3) || !bounded(b.lifeStep, 8) ||
      (b.lifeGoal === 0) !== (b.lifeStep === 0) || !bounded(b.lifeAttempts, 8)) return;
  const skies = [];
  let packed = b.lifeSkies;
  for (let i = 0; i < Math.min(b.lifeBoats, 3); i++) {
    const color = (packed & 15) - 1;
    if (!bounded(color, 3)) return;
    skies.push(color);
    packed >>= 4;
  }
  if (packed) return;
  return { op: "idea", version: 1, optIn: true, id: digest("material", current.device, b.lifeChange, at),
    at, event, paintings: b.lifeArt, boats: b.lifeBoats, skies, capability: event === "capability" ? b.lifeNeed : 0,
    goal: b.lifeGoal, step: b.lifeStep, attempts: b.lifeAttempts };
}

export function stillCurrent(sample, original, now) {
  if (!sample || !ready(sample.status) || sample.device !== original.device ||
      now < original.at || now - original.status.lifeChangedAt * 1000 > 180_000 ||
      !(sample.status.lifeUptimeMs >= original.status.lifeUptimeMs) ||
      !(sample.status.lifeCommitted >= original.status.lifeCommitted)) return false;
  return ["lifeChange", "lifeChangedAt", "lifeMaterial", "lifeArt", "lifeBoats", "lifeSkies",
    "lifeGoal", "lifeStep", "lifeAttempts"].every(k => sample.status[k] === original.status[k]);
}
