import { cleanText, publicHost } from "./journal.js";

export const SOURCES = Object.freeze({ blender: "Blender", nasa: "NASA", bili: "哔哩哔哩" });
export const PROGRAMS = Object.freeze({ text: "文本编辑", preview: "预览" });

export function defaultPolicy() {
  return {
    paused: false, proactive: false, apps: false, sites: false, titles: false,
    hiddenApps: [], hiddenSites: [], browser: false, sources: [], clips: false,
    programs: [], notifications: false, model: false,
    quietStart: 23, quietEnd: 9, dailyLimit: 3, shareLimit: 1, cooldown: 90,
  };
}

function list(value, valid) {
  if (!Array.isArray(value) || value.length > 100 || !value.every((v) => typeof v === "string" && valid(v))) {
    throw new TypeError("权限列表无效");
  }
  return [...new Set(value)];
}

export function updatePolicy(current, patch) {
  const spec = defaultPolicy();
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new TypeError("设置格式无效");
  const result = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(spec, key)) throw new TypeError("未知权限");
    switch (key) {
      case "sources": result.sources = list(value, (v) => Object.hasOwn(SOURCES, v)); break;
      case "programs": result.programs = list(value, (v) => Object.hasOwn(PROGRAMS, v)); break;
      case "hiddenApps": result.hiddenApps = list(value, (v) => v && cleanText(v, 64) === v); break;
      case "hiddenSites": result.hiddenSites = list(value, (v) => v && publicHost(v) === v); break;
      case "dailyLimit":
      case "shareLimit":
      case "cooldown":
      case "quietStart":
      case "quietEnd": {
        const [min, max] = key === "dailyLimit" ? [1, 6] : key === "shareLimit" ? [0, 6] :
          key === "cooldown" ? [30, 360] : [0, 23];
        if (!Number.isInteger(value) || value < min || value > max) throw new TypeError("频率或时间超出范围");
        result[key] = value;
        break;
      }
      default:
        if (typeof value !== "boolean") throw new TypeError("权限必须明确开关");
        result[key] = value;
    }
  }
  if (!result.sites) result.titles = false;
  if (!result.browser) {
    result.clips = false;
    result.programs = [];
    result.sources = [];
  }
  return result;
}

// Only read interruption flags. Never copy a desktop snapshot, transcript or clipboard into the inbox.
export function quietReason(policy, now, snapshot = {}) {
  if (policy.paused) return "paused";
  const hour = new Date(now).getHours();
  const { quietStart: a, quietEnd: b } = policy;
  if (a < b ? hour >= a && hour < b : hour >= a || hour < b) return "night";
  if (snapshot.assistant?.focus?.status === "focusing") return "focus";
  // Informational cards can remain pinned until somebody dismisses them.
  // Unlike an outstanding approval, an old card doesn't mean somebody is busy.
  const event = snapshot.assistant?.event;
  if (snapshot.approval || snapshot.userInput || (event && (!event.occurredAt || event.occurredAt > now - 5 * 60_000)) ||
      ["starting", "listening", "transcribing", "processing", "speaking", "awaiting-confirmation"].includes(snapshot.voice?.status) ||
      ["observing", "thinking", "speaking", "listening", "acting"].includes(snapshot.care?.status) ||
      ["receiving", "analyzing"].includes(snapshot.vision?.status) ||
      ["processing", "thinking", "awaiting-confirmation"].includes(snapshot.companion?.status)) return "busy";
  return null;
}
