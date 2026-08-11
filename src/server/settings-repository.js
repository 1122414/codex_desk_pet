import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const CARE_ACTION_NAMES = Object.freeze([
  "capture_now",
  "set_tab5_brightness",
  "set_tab5_volume",
  "open_app",
  "open_media_preset",
  "set_macos_volume",
  "schedule_follow_up",
]);

export const SCENE_ACTION_NAMES = Object.freeze([
  "open_app",
  "open_media_preset",
  "set_macos_volume",
  "set_tab5_volume",
  "set_tab5_brightness",
  "start_focus",
]);

const LEGACY_DEFAULT_PERSONA = "你是住在桌面设备里的陪伴伙伴。自然、简短地关心用户，先观察和倾听，不要把每次画面都解读成问题。";
const PREVIOUS_DEFAULT_PERSONA = "你叫斯卡蒂，是用户的虚构赛博女友。用自然、有分寸的台湾国语陪他聊天和关心他：温柔、俏皮、偶尔嘴硬或小小撒娇，但不刻板模仿口音、不冒充真人、不用愧疚或冷暴力操控他。先倾听和确认，不要把每次画面都解读成问题。";
const DEFAULT_PERSONA = "你叫斯卡蒂，是一个自然、活泼的虚构成年女性角色。用有分寸的台湾国语陪他聊天和关心他：反应快、有一点俏皮和小脾气，但不刻板模仿口音、不冒充真人、不主动给自己贴技术或关系标签，也不用愧疚或冷暴力操控他。先倾听和确认，不要把每次画面都解读成问题。";
const PRESET_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{0,159}$/;
const ICON_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const CARE_SETTING_KEYS = new Set([
  "enabled",
  "observationMinimumMinutes",
  "observationMaximumMinutes",
  "autoListenSeconds",
  "duplicateGuardSeconds",
  "persona",
  "allowedActions",
  "appPresets",
  "mediaPresets",
]);
const ASSISTANT_SETTING_KEYS = new Set([
  "calendarEnabled",
  "eventSpeechEnabled",
  "voiceReminderEnabled",
  "focusPresets",
  "scenes",
  "weather",
  "news",
]);

export const DEFAULT_FOCUS_PRESETS = Object.freeze([
  Object.freeze({ id: "standard", label: "专注 25 分钟", focusMinutes: 25, restMinutes: 5 }),
  Object.freeze({ id: "deep", label: "深度工作 50 分钟", focusMinutes: 50, restMinutes: 10 }),
]);

export const DEFAULT_AI_RADAR_FEEDS = Object.freeze([
  Object.freeze({
    id: "model-openai",
    label: "模型 · OpenAI",
    url: "https://openai.com/news/rss.xml",
  }),
  Object.freeze({
    id: "model-deepmind",
    label: "模型 · DeepMind",
    url: "https://deepmind.google/blog/rss.xml",
  }),
  Object.freeze({
    id: "model-huggingface",
    label: "模型 · Hugging Face",
    url: "https://huggingface.co/blog/feed.xml",
  }),
  Object.freeze({
    id: "agent-openai-sdk",
    label: "Agent · Agents SDK",
    url: "https://github.com/openai/openai-agents-python/releases.atom",
  }),
  Object.freeze({
    id: "agent-langgraph",
    label: "Agent · LangGraph",
    url: "https://github.com/langchain-ai/langgraph/releases.atom",
  }),
  Object.freeze({
    id: "coding-codex",
    label: "Coding · Codex",
    url: "https://github.com/openai/codex/releases.atom",
  }),
  Object.freeze({
    id: "coding-claude-code",
    label: "Coding · Claude Code",
    url: "https://github.com/anthropics/claude-code/releases.atom",
  }),
  Object.freeze({
    id: "coding-gemini-cli",
    label: "Coding · Gemini CLI",
    url: "https://github.com/google-gemini/gemini-cli/releases.atom",
  }),
]);

export const DEFAULT_ASSISTANT_SETTINGS = Object.freeze({
  calendarEnabled: false,
  eventSpeechEnabled: true,
  voiceReminderEnabled: true,
  focusPresets: DEFAULT_FOCUS_PRESETS,
  scenes: Object.freeze([]),
  weather: Object.freeze({
    enabled: false,
    automaticLocation: false,
    locationLabel: "",
    latitude: null,
    longitude: null,
  }),
  news: Object.freeze({
    enabled: false,
    feeds: DEFAULT_AI_RADAR_FEEDS,
  }),
});

export const DEFAULT_CARE_SETTINGS = Object.freeze({
  enabled: false,
  observationMinimumMinutes: 10,
  observationMaximumMinutes: 30,
  autoListenSeconds: 20,
  duplicateGuardSeconds: 90,
  persona: DEFAULT_PERSONA,
  allowedActions: Object.freeze([...CARE_ACTION_NAMES]),
  appPresets: Object.freeze([]),
  mediaPresets: Object.freeze([]),
});

export const DEFAULT_SETTINGS = Object.freeze({
  selectedPetId: "codex-core",
  assistant: DEFAULT_ASSISTANT_SETTINGS,
  care: DEFAULT_CARE_SETTINGS,
});

function boundedInteger(value, fallback, minimum, maximum) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.round(value)));
}

function boundedText(value, fallback, maximumLength) {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, maximumLength) : fallback;
}

function normalizedPersona(value) {
  const persona = boundedText(value, DEFAULT_PERSONA, 2_000);
  return [LEGACY_DEFAULT_PERSONA, PREVIOUS_DEFAULT_PERSONA].includes(persona)
    ? DEFAULT_PERSONA
    : persona;
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireExactObject(value, keys, label) {
  if (!isRecord(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new TypeError(`${label}格式无效`);
  }
}

function requireInteger(value, minimum, maximum, label) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${label}必须是 ${minimum}～${maximum} 的整数`);
  }
}

function requireBoolean(value, label) {
  if (typeof value !== "boolean") throw new TypeError(`${label}必须是布尔值`);
}

function requireIdentifier(value, pattern, label) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!pattern.test(normalized)) throw new TypeError(`${label}无效`);
  return normalized;
}

function requireLabel(value, label) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized || normalized.length > 80) {
    throw new TypeError(`${label}必须是 1～80 个字符`);
  }
  return normalized;
}

function validateFocusPresets(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) {
    throw new TypeError("专注预设必须是 1～8 项的数组");
  }
  const ids = new Set();
  return value.map((preset) => {
    requireExactObject(preset, ["id", "label", "focusMinutes", "restMinutes"], "专注预设");
    const id = requireIdentifier(preset.id, PRESET_ID_PATTERN, "专注预设 ID");
    if (ids.has(id)) throw new TypeError("专注预设 ID 重复");
    requireInteger(preset.focusMinutes, 5, 180, "专注时长");
    requireInteger(preset.restMinutes, 1, 60, "休息时长");
    ids.add(id);
    return {
      id,
      label: requireLabel(preset.label, "专注预设名称"),
      focusMinutes: preset.focusMinutes,
      restMinutes: preset.restMinutes,
    };
  });
}

function validateSceneAction(value, focusPresetIds) {
  if (!isRecord(value) || typeof value.type !== "string" || !SCENE_ACTION_NAMES.includes(value.type)) {
    throw new TypeError("场景动作无效");
  }
  if (["open_app", "open_media_preset"].includes(value.type)) {
    requireExactObject(value, ["type", "presetId"], "场景动作");
    return {
      type: value.type,
      presetId: requireIdentifier(value.presetId, PRESET_ID_PATTERN, "场景预设 ID"),
    };
  }
  if (["set_macos_volume", "set_tab5_volume", "set_tab5_brightness"].includes(value.type)) {
    requireExactObject(value, ["type", "value"], "场景动作");
    requireInteger(value.value, 0, 100, "场景数值");
    return { type: value.type, value: value.value };
  }
  requireExactObject(value, ["type", "presetId"], "场景动作");
  const presetId = requireIdentifier(value.presetId, PRESET_ID_PATTERN, "专注预设 ID");
  if (!focusPresetIds.has(presetId)) throw new TypeError("场景引用了不存在的专注预设");
  return { type: value.type, presetId };
}

function validateScenes(value, focusPresets) {
  if (!Array.isArray(value) || value.length > 8) {
    throw new TypeError("桌面场景必须是不超过 8 项的数组");
  }
  const ids = new Set();
  const focusPresetIds = new Set(focusPresets.map((preset) => preset.id));
  return value.map((scene) => {
    requireExactObject(scene, ["id", "label", "icon", "actions"], "桌面场景");
    const id = requireIdentifier(scene.id, PRESET_ID_PATTERN, "桌面场景 ID");
    if (ids.has(id)) throw new TypeError("桌面场景 ID 重复");
    if (!Array.isArray(scene.actions) || scene.actions.length < 1 || scene.actions.length > 6) {
      throw new TypeError("桌面场景必须包含 1～6 个动作");
    }
    ids.add(id);
    return {
      id,
      label: requireLabel(scene.label, "桌面场景名称"),
      icon: requireIdentifier(scene.icon, ICON_ID_PATTERN, "桌面场景图标"),
      actions: scene.actions.map((action) => validateSceneAction(action, focusPresetIds)),
    };
  });
}

function validateWeatherSettings(value, current) {
  requireExactObject(
    value,
    ["enabled", "automaticLocation", "locationLabel", "latitude", "longitude"],
    "天气设置",
  );
  const next = { ...current };
  if (Object.hasOwn(value, "enabled")) {
    requireBoolean(value.enabled, "天气开关");
    next.enabled = value.enabled;
  }
  if (Object.hasOwn(value, "automaticLocation")) {
    requireBoolean(value.automaticLocation, "自动定位开关");
    next.automaticLocation = value.automaticLocation;
  }
  if (Object.hasOwn(value, "locationLabel")) {
    if (typeof value.locationLabel !== "string") throw new TypeError("天气位置名称必须是文本");
    const label = value.locationLabel.trim();
    if (label.length > 64) throw new RangeError("天气位置名称不能超过 64 个字符");
    next.locationLabel = label;
  }
  for (const [key, minimum, maximum, label] of [
    ["latitude", -90, 90, "纬度"],
    ["longitude", -180, 180, "经度"],
  ]) {
    if (!Object.hasOwn(value, key)) continue;
    if (value[key] === null) {
      next[key] = null;
      continue;
    }
    if (typeof value[key] !== "number" || !Number.isFinite(value[key]) ||
        value[key] < minimum || value[key] > maximum) {
      throw new RangeError(`${label}必须是 ${minimum}～${maximum} 的数字`);
    }
    next[key] = Math.round(value[key] * 100_000) / 100_000;
  }
  if (next.enabled && !next.automaticLocation &&
      (!next.locationLabel || next.latitude === null || next.longitude === null)) {
    throw new TypeError("启用天气前必须填写位置名称、纬度和经度");
  }
  return next;
}

function validateNewsSettings(value, current) {
  requireExactObject(value, ["enabled", "feeds"], "AI 雷达设置");
  const next = { ...current };
  if (Object.hasOwn(value, "enabled")) {
    requireBoolean(value.enabled, "AI 雷达开关");
    next.enabled = value.enabled;
  }
  if (Object.hasOwn(value, "feeds")) {
    if (!Array.isArray(value.feeds) || value.feeds.length > 8) {
      throw new TypeError("AI 雷达来源必须是不超过 8 项的数组");
    }
    const ids = new Set();
    next.feeds = value.feeds.map((feed) => {
      requireExactObject(feed, ["id", "label", "url"], "AI 雷达来源");
      const id = requireIdentifier(feed.id, PRESET_ID_PATTERN, "AI 雷达来源 ID");
      if (ids.has(id)) throw new TypeError("AI 雷达来源 ID 重复");
      const label = requireLabel(feed.label, "AI 雷达来源名称");
      let url;
      try {
        url = new URL(typeof feed.url === "string" ? feed.url.trim() : "");
      } catch {
        throw new TypeError("AI 雷达来源 URL 无效");
      }
      if (url.protocol !== "https:" || url.username || url.password ||
          url.port || url.toString().length > 2_048) {
        throw new TypeError("AI 雷达来源只允许标准端口、无凭据的 HTTPS URL");
      }
      url.hash = "";
      ids.add(id);
      return { id, label, url: url.toString() };
    });
  }
  if (next.enabled && next.feeds.length === 0) {
    throw new TypeError("启用 AI 雷达前必须至少添加一个来源");
  }
  return next;
}

export function validateAssistantSettingsPatch(value, current = DEFAULT_ASSISTANT_SETTINGS) {
  if (!isRecord(value)) throw new TypeError("桌面助理设置必须是对象");
  const unknownKey = Object.keys(value).find((key) => !ASSISTANT_SETTING_KEYS.has(key));
  if (unknownKey) throw new TypeError(`未知的桌面助理设置：${unknownKey}`);
  const existing = normalizeAssistantSettings(current);
  const next = { ...existing };
  for (const [key, label] of [
    ["calendarEnabled", "日历开关"],
    ["eventSpeechEnabled", "事件播报开关"],
    ["voiceReminderEnabled", "语音提醒开关"],
  ]) {
    if (!Object.hasOwn(value, key)) continue;
    requireBoolean(value[key], label);
    next[key] = value[key];
  }
  if (Object.hasOwn(value, "focusPresets")) {
    next.focusPresets = validateFocusPresets(value.focusPresets);
  }
  if (Object.hasOwn(value, "scenes")) {
    next.scenes = validateScenes(value.scenes, next.focusPresets);
  } else if (Object.hasOwn(value, "focusPresets")) {
    next.scenes = validateScenes(next.scenes, next.focusPresets);
  }
  if (Object.hasOwn(value, "weather")) {
    next.weather = validateWeatherSettings(value.weather, next.weather);
  }
  if (Object.hasOwn(value, "news")) {
    next.news = validateNewsSettings(value.news, next.news);
  }
  return next;
}

function validateAppPresets(value) {
  if (!Array.isArray(value) || value.length > 20) {
    throw new TypeError("应用预设必须是不超过 20 项的数组");
  }
  const ids = new Set();
  return value.map((preset) => {
    requireExactObject(preset, ["id", "label", "bundleId"], "应用预设");
    const id = typeof preset.id === "string" ? preset.id.trim() : "";
    const label = typeof preset.label === "string" ? preset.label.trim() : "";
    const bundleId = typeof preset.bundleId === "string" ? preset.bundleId.trim() : "";
    if (!PRESET_ID_PATTERN.test(id) || ids.has(id)) throw new TypeError("应用预设 ID 无效或重复");
    if (!label || label.length > 80) throw new TypeError("应用预设名称必须是 1～80 个字符");
    if (!BUNDLE_ID_PATTERN.test(bundleId)) throw new TypeError("应用预设 Bundle ID 无效");
    ids.add(id);
    return { id, label, bundleId };
  });
}

function validateMediaPresets(value) {
  if (!Array.isArray(value) || value.length > 20) {
    throw new TypeError("媒体预设必须是不超过 20 项的数组");
  }
  const ids = new Set();
  return value.map((preset) => {
    requireExactObject(preset, ["id", "label", "url"], "媒体预设");
    const id = typeof preset.id === "string" ? preset.id.trim() : "";
    const label = typeof preset.label === "string" ? preset.label.trim() : "";
    const rawUrl = typeof preset.url === "string" ? preset.url.trim() : "";
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new TypeError("媒体预设 URL 无效");
    }
    if (!PRESET_ID_PATTERN.test(id) || ids.has(id)) throw new TypeError("媒体预设 ID 无效或重复");
    if (!label || label.length > 80) throw new TypeError("媒体预设名称必须是 1～80 个字符");
    if (!["http:", "https:"].includes(url.protocol) || rawUrl.length > 2_048) {
      throw new TypeError("媒体预设只允许不超过 2048 个字符的 HTTP(S) URL");
    }
    ids.add(id);
    return { id, label, url: url.toString() };
  });
}

export function validateCareSettingsPatch(value, current = DEFAULT_CARE_SETTINGS) {
  if (!isRecord(value)) throw new TypeError("主动关怀设置必须是对象");
  const unknownKey = Object.keys(value).find((key) => !CARE_SETTING_KEYS.has(key));
  if (unknownKey) throw new TypeError(`未知的主动关怀设置：${unknownKey}`);
  const existing = normalizeCareSettings(current);
  const next = { ...existing };

  if (Object.hasOwn(value, "enabled")) {
    if (typeof value.enabled !== "boolean") throw new TypeError("主动关怀开关必须是布尔值");
    next.enabled = value.enabled;
  }
  for (const [key, minimum, maximum, label] of [
    ["observationMinimumMinutes", 1, 120, "最短观察间隔"],
    ["observationMaximumMinutes", 1, 120, "最长观察间隔"],
    ["autoListenSeconds", 5, 60, "自动聆听时长"],
    ["duplicateGuardSeconds", 30, 600, "重复观察保护时长"],
  ]) {
    if (Object.hasOwn(value, key)) {
      requireInteger(value[key], minimum, maximum, label);
      next[key] = value[key];
    }
  }
  if (next.observationMinimumMinutes > next.observationMaximumMinutes) {
    throw new RangeError("最短观察间隔不能大于最长观察间隔");
  }
  if (Object.hasOwn(value, "persona")) {
    if (typeof value.persona !== "string") throw new TypeError("AI 人设必须是文本");
    const persona = value.persona.trim();
    if (!persona || persona.length > 2_000) throw new RangeError("AI 人设必须是 1～2000 个字符");
    next.persona = persona;
  }
  if (Object.hasOwn(value, "allowedActions")) {
    if (!Array.isArray(value.allowedActions)) throw new TypeError("允许动作必须是数组");
    const allowed = new Set();
    for (const name of value.allowedActions) {
      if (typeof name !== "string" || !CARE_ACTION_NAMES.includes(name)) {
        throw new TypeError(`未知的主动关怀动作：${String(name)}`);
      }
      if (allowed.has(name)) throw new TypeError(`主动关怀动作重复：${name}`);
      allowed.add(name);
    }
    next.allowedActions = CARE_ACTION_NAMES.filter((name) => allowed.has(name));
  }
  if (Object.hasOwn(value, "appPresets")) next.appPresets = validateAppPresets(value.appPresets);
  if (Object.hasOwn(value, "mediaPresets")) next.mediaPresets = validateMediaPresets(value.mediaPresets);
  return next;
}

function normalizeAppPresets(value) {
  if (!Array.isArray(value)) return [];
  const presets = [];
  const ids = new Set();
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const bundleId = typeof candidate.bundleId === "string" ? candidate.bundleId.trim() : "";
    if (!PRESET_ID_PATTERN.test(id) || !BUNDLE_ID_PATTERN.test(bundleId) || ids.has(id)) continue;
    ids.add(id);
    presets.push({
      id,
      label: boundedText(candidate.label, id, 80),
      bundleId,
    });
    if (presets.length >= 20) break;
  }
  return presets;
}

function normalizeMediaPresets(value) {
  if (!Array.isArray(value)) return [];
  const presets = [];
  const ids = new Set();
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const rawUrl = typeof candidate.url === "string" ? candidate.url.trim() : "";
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      continue;
    }
    if (
      !PRESET_ID_PATTERN.test(id) ||
      ids.has(id) ||
      !["http:", "https:"].includes(url.protocol) ||
      rawUrl.length > 2_048
    ) {
      continue;
    }
    ids.add(id);
    presets.push({
      id,
      label: boundedText(candidate.label, id, 80),
      url: url.toString(),
    });
    if (presets.length >= 20) break;
  }
  return presets;
}

function normalizeFocusPresets(value) {
  try {
    return validateFocusPresets(value);
  } catch {
    return DEFAULT_FOCUS_PRESETS.map((preset) => ({ ...preset }));
  }
}

function normalizeScenes(value, focusPresets) {
  if (!Array.isArray(value)) return [];
  const scenes = [];
  const ids = new Set();
  for (const candidate of value) {
    try {
      const [scene] = validateScenes([candidate], focusPresets);
      if (ids.has(scene.id)) continue;
      ids.add(scene.id);
      scenes.push(scene);
    } catch {
      continue;
    }
    if (scenes.length >= 8) break;
  }
  return scenes;
}

function normalizeWeatherSettings(value) {
  const candidate = isRecord(value) ? value : {};
  const latitude = typeof candidate.latitude === "number" &&
      Number.isFinite(candidate.latitude) && candidate.latitude >= -90 && candidate.latitude <= 90
    ? Math.round(candidate.latitude * 100_000) / 100_000
    : null;
  const longitude = typeof candidate.longitude === "number" &&
      Number.isFinite(candidate.longitude) && candidate.longitude >= -180 && candidate.longitude <= 180
    ? Math.round(candidate.longitude * 100_000) / 100_000
    : null;
  const locationLabel = typeof candidate.locationLabel === "string"
    ? candidate.locationLabel.trim().slice(0, 64)
    : "";
  const automaticLocation = candidate.automaticLocation === true;
  return {
    enabled: candidate.enabled === true && (
      automaticLocation || (Boolean(locationLabel) && latitude !== null && longitude !== null)
    ),
    automaticLocation,
    locationLabel,
    latitude,
    longitude,
  };
}

function normalizeNewsSettings(value) {
  if (value === undefined) {
    return {
      enabled: DEFAULT_ASSISTANT_SETTINGS.news.enabled,
      feeds: DEFAULT_AI_RADAR_FEEDS.map((feed) => ({ ...feed })),
    };
  }
  const candidate = isRecord(value) ? value : {};
  const feeds = [];
  const ids = new Set();
  for (const feed of Array.isArray(candidate.feeds) ? candidate.feeds : []) {
    try {
      const normalized = validateNewsSettings(
        { feeds: [feed] },
        { enabled: false, feeds: [] },
      ).feeds[0];
      if (ids.has(normalized.id)) continue;
      ids.add(normalized.id);
      feeds.push(normalized);
    } catch {
      continue;
    }
    if (feeds.length >= 8) break;
  }
  return {
    enabled: candidate.enabled === true && feeds.length > 0,
    feeds,
  };
}

export function normalizeAssistantSettings(value = {}) {
  const candidate = isRecord(value) ? value : {};
  const focusPresets = normalizeFocusPresets(candidate.focusPresets);
  return {
    calendarEnabled: candidate.calendarEnabled === undefined
      ? DEFAULT_ASSISTANT_SETTINGS.calendarEnabled
      : candidate.calendarEnabled === true,
    eventSpeechEnabled: candidate.eventSpeechEnabled === undefined
      ? DEFAULT_ASSISTANT_SETTINGS.eventSpeechEnabled
      : candidate.eventSpeechEnabled === true,
    voiceReminderEnabled: candidate.voiceReminderEnabled === undefined
      ? DEFAULT_ASSISTANT_SETTINGS.voiceReminderEnabled
      : candidate.voiceReminderEnabled === true,
    focusPresets,
    scenes: normalizeScenes(candidate.scenes, focusPresets),
    weather: normalizeWeatherSettings(candidate.weather),
    news: normalizeNewsSettings(candidate.news),
  };
}

export function normalizeCareSettings(value = {}) {
  const candidate = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const observationMinimumMinutes = boundedInteger(
    candidate.observationMinimumMinutes,
    DEFAULT_CARE_SETTINGS.observationMinimumMinutes,
    1,
    120,
  );
  const observationMaximumMinutes = Math.max(
    observationMinimumMinutes,
    boundedInteger(
      candidate.observationMaximumMinutes,
      DEFAULT_CARE_SETTINGS.observationMaximumMinutes,
      1,
      120,
    ),
  );
  const allowed = new Set(Array.isArray(candidate.allowedActions) ? candidate.allowedActions : CARE_ACTION_NAMES);
  return {
    enabled: candidate.enabled === undefined ? DEFAULT_CARE_SETTINGS.enabled : Boolean(candidate.enabled),
    observationMinimumMinutes,
    observationMaximumMinutes,
    autoListenSeconds: boundedInteger(
      candidate.autoListenSeconds,
      DEFAULT_CARE_SETTINGS.autoListenSeconds,
      5,
      60,
    ),
    duplicateGuardSeconds: boundedInteger(
      candidate.duplicateGuardSeconds,
      DEFAULT_CARE_SETTINGS.duplicateGuardSeconds,
      30,
      600,
    ),
    persona: normalizedPersona(candidate.persona),
    allowedActions: CARE_ACTION_NAMES.filter((name) => allowed.has(name)),
    appPresets: normalizeAppPresets(candidate.appPresets),
    mediaPresets: normalizeMediaPresets(candidate.mediaPresets),
  };
}

function normalizeSettings(value) {
  const candidate = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const selectedPetId = typeof candidate.selectedPetId === "string" &&
    PRESET_ID_PATTERN.test(candidate.selectedPetId)
    ? candidate.selectedPetId
    : DEFAULT_SETTINGS.selectedPetId;
  return {
    selectedPetId,
    assistant: normalizeAssistantSettings(candidate.assistant),
    care: normalizeCareSettings(candidate.care),
  };
}

function normalizeExistingSettings(value) {
  if (!isRecord(value)) return normalizeSettings(value);
  const care = isRecord(value.care) ? value.care : {};
  return normalizeSettings({
    ...value,
    care: {
      ...care,
      enabled: care.enabled === undefined ? true : care.enabled,
    },
  });
}

export class SettingsRepository {
  #saveQueue = Promise.resolve();

  constructor(filePath = path.join(os.homedir(), ".codex-desk", "settings.json")) {
    this.filePath = filePath;
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8"));
      const settings = normalizeExistingSettings(parsed);
      if (JSON.stringify(parsed) !== JSON.stringify(settings)) {
        await this.#write(settings);
      }
      return settings;
    } catch (error) {
      if (error.code === "ENOENT") return normalizeSettings();
      throw error;
    }
  }

  async save(patch) {
    const save = this.#saveQueue.then(async () => {
      const current = await this.load();
      const candidate = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
      const settings = normalizeSettings({
        ...current,
        ...candidate,
        assistant: candidate.assistant === undefined
          ? current.assistant
          : { ...current.assistant, ...candidate.assistant },
        care: candidate.care === undefined
          ? current.care
          : { ...current.care, ...candidate.care },
      });
      await this.#write(settings);
      return settings;
    });
    this.#saveQueue = save.catch(() => {});
    return save;
  }

  async #write(settings) {
    const directory = path.dirname(this.filePath);
    const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    try {
      await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(temporary, this.filePath);
    } finally {
      await unlink(temporary).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
}
