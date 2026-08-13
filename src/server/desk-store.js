import { EventEmitter } from "node:events";
import {
  codexWorkSubjectId,
  computeLevel,
  createCodexWorkEvent,
  extractTotalTokens,
  getThreadRecency,
  mapThreadToWorkState,
  mapThreadToPresentation,
  selectDisplayThread,
  sortDisplayThreads,
  summarizeThread,
  toEpochMs,
} from "../shared/codex-state.js";
import { getAnimation } from "../shared/pet-spec.js";
import {
  hookPresentation,
  normalizeCodexHookEvent,
} from "./codex-hook.js";

const DEFAULT_TELEMETRY = Object.freeze({
  batteryPercent: 100,
  charging: true,
  transport: "simulator",
  wifiRssi: null,
  temperatureC: null,
  lastSeenAt: null,
});
const MAX_DEVICE_TASKS = 12;
const WEEKLY_WINDOW_MINUTES = 7 * 24 * 60;
const CARE_STATUSES = new Set([
  "idle",
  "observing",
  "thinking",
  "speaking",
  "listening",
  "acting",
  "failed",
]);
const ASSISTANT_EVENT_PRIORITIES = Object.freeze({
  "reminder.due": 600,
  "focus.completed": 500,
  "focus.rest-completed": 500,
  "calendar.upcoming": 400,
  "scene.failed": 350,
  "codex.needs-input": 300,
  "codex.blocked": 300,
  "codex.completed": 200,
});
const ASSISTANT_FOCUS_STATUSES = new Set(["idle", "focusing", "resting", "paused"]);
const ASSISTANT_CALENDAR_STATUSES = new Set(["disabled", "unavailable", "denied", "ready", "failed"]);
const ASSISTANT_HOME_INFORMATION_STATUSES = new Set([
  "disabled",
  "loading",
  "ready",
  "stale",
  "failed",
]);
const ASSISTANT_MEDIA_STATUSES = new Set(["unavailable", "idle", "paused", "playing", "failed"]);
const ASSISTANT_LYRICS_STATUSES = new Set(["idle", "synced", "plain", "instrumental", "not-found", "failed"]);
const ASSISTANT_CLIPBOARD_STATUSES = new Set(["unavailable", "ready", "failed"]);
const ASSISTANT_MAC_STATUS_STATUSES = new Set(["ready", "failed"]);
const ASSISTANT_EVENT_ACTIONS = new Set([
  "dismiss",
  "complete",
  "snooze-10",
  "snooze-60",
  "start-focus",
  "open-mac",
]);
const KNOWN_TRANSPORTS = new Set(["usb", "wifi", "ble", "simulator"]);
const MAX_ASSISTANT_EVENTS = 32;
const MAX_ASSISTANT_EVENT_HISTORY = 32;
const MAX_DISMISSED_ASSISTANT_EVENTS = 256;

const DEFAULT_RUNTIME_CAPABILITIES = Object.freeze({
  approvalDecisions: Object.freeze([]),
  petSelection: false,
  voice: false,
  vision: false,
  sound: false,
  companionChat: false,
  companionCommands: false,
  threadConversation: false,
  deskAssistant: false,
  transports: Object.freeze([]),
});

function safeInteger(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
}

function localDateKey(now) {
  const date = new Date(now);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function selectWeeklyWindow(response) {
  const snapshots = [
    response?.rateLimitsByLimitId?.codex,
    response?.rateLimits,
  ].filter(Boolean);
  for (const snapshot of snapshots) {
    const windows = [snapshot.primary, snapshot.secondary].filter(Boolean);
    const exact = windows.find((window) => window.windowDurationMins === WEEKLY_WINDOW_MINUTES);
    if (exact) return { ...exact, limitName: snapshot.limitName ?? "Codex" };
  }
  return null;
}

function taskProgress(thread) {
  const plan = Array.isArray(thread.plan) ? thread.plan : [];
  if (plan.length) {
    const completed = plan.filter((step) => step?.status === "completed").length;
    return {
      known: true,
      completed,
      total: plan.length,
      percent: Math.round((completed / plan.length) * 100),
    };
  }
  const budget = safeInteger(thread.goal?.tokenBudget);
  const used = safeInteger(thread.goal?.tokensUsed);
  if (budget > 0) {
    return {
      known: true,
      completed: Math.min(used, budget),
      total: budget,
      percent: Math.min(100, Math.round((used / budget) * 100)),
    };
  }
  return { known: false, completed: 0, total: 0, percent: 0 };
}

function threadKind(thread) {
  return thread?.gitInfo ? "project" : "conversation";
}

function workspaceLabel(thread) {
  if (typeof thread?.cwd !== "string" || !thread.cwd) return "";
  return thread.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

function serializeApproval(approval) {
  if (!approval) return null;
  const { rpcId: _rpcId, ...publicApproval } = approval;
  return { ...publicApproval };
}

function serializeUserInput(request) {
  if (!request) return null;
  const { rpcId: _rpcId, ...publicRequest } = request;
  return { ...publicRequest };
}

function boundedCareText(value, maximumLength, fallback = "") {
  return typeof value === "string" ? value.slice(0, maximumLength) : fallback;
}

function boundedAssistantText(value, maximumLength, fallback = "") {
  return typeof value === "string"
    ? value.replace(/\s+/g, " ").trim().slice(0, maximumLength)
    : fallback;
}

function assistantTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeFocusPreset(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = boundedAssistantText(value.id, 64);
  const label = boundedAssistantText(value.label, 80);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || !label) return null;
  if (!Number.isInteger(value.focusMinutes) || value.focusMinutes < 5 || value.focusMinutes > 180) return null;
  if (!Number.isInteger(value.restMinutes) || value.restMinutes < 1 || value.restMinutes > 60) return null;
  return {
    id,
    label,
    focusMinutes: value.focusMinutes,
    restMinutes: value.restMinutes,
  };
}

function normalizeSceneSummary(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = boundedAssistantText(value.id, 64);
  const label = boundedAssistantText(value.label, 80);
  const icon = boundedAssistantText(value.icon, 32);
  if (
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ||
    !label ||
    !/^[a-z0-9][a-z0-9-]{0,31}$/.test(icon)
  ) return null;
  return { id, label, icon };
}

function nullableAssistantNumber(value, minimum, maximum) {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum
    ? value
    : null;
}

function normalizeWeatherState(value) {
  const weather = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const enabled = weather.enabled === true;
  const status = ASSISTANT_HOME_INFORMATION_STATUSES.has(weather.status)
    ? weather.status
    : enabled ? "loading" : "disabled";
  const hourly = [];
  for (const candidate of Array.isArray(weather.hourly) ? weather.hourly : []) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const time = boundedAssistantText(candidate.time, 5);
    const temperatureC = nullableAssistantNumber(candidate.temperatureC, -100, 100);
    const weatherCode = nullableAssistantNumber(candidate.weatherCode, 0, 999);
    if (!/^\d{2}:\d{2}$/.test(time) || temperatureC === null || weatherCode === null) continue;
    hourly.push({
      time,
      temperatureC: Math.round(temperatureC),
      weatherCode: Math.round(weatherCode),
    });
    if (hourly.length >= 4) break;
  }
  return {
    enabled,
    status: enabled ? status === "disabled" ? "loading" : status : "disabled",
    locationLabel: boundedAssistantText(weather.locationLabel, 64),
    temperatureC: nullableAssistantNumber(weather.temperatureC, -100, 100),
    weatherCode: nullableAssistantNumber(weather.weatherCode, 0, 999),
    condition: boundedAssistantText(weather.condition, 32),
    minimumC: nullableAssistantNumber(weather.minimumC, -100, 100),
    maximumC: nullableAssistantNumber(weather.maximumC, -100, 100),
    precipitationProbability: nullableAssistantNumber(weather.precipitationProbability, 0, 100),
    airQualityIndex: nullableAssistantNumber(weather.airQualityIndex, 0, 1_000),
    airQuality: boundedAssistantText(weather.airQuality, 32),
    hourly,
    updatedAt: assistantTimestamp(weather.updatedAt),
    error: boundedAssistantText(weather.error, 240) || null,
  };
}

function normalizeQuoteState(value) {
  const quote = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const enabled = quote.enabled === true;
  const status = ASSISTANT_HOME_INFORMATION_STATUSES.has(quote.status)
    ? quote.status
    : enabled ? "loading" : "disabled";
  return {
    enabled,
    status: enabled ? status === "disabled" ? "loading" : status : "disabled",
    text: boundedAssistantText(quote.text, 120),
    attribution: boundedAssistantText(quote.attribution, 80),
    tone: boundedAssistantText(quote.tone, 16),
    updatedAt: assistantTimestamp(quote.updatedAt),
    error: boundedAssistantText(quote.error, 240) || null,
  };
}

function normalizeMediaState(value) {
  const media = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const status = ASSISTANT_MEDIA_STATUSES.has(media.status) ? media.status : "unavailable";
  const durationMs = Math.min(24 * 60 * 60 * 1_000, safeInteger(media.durationMs));
  const lyricLines = [];
  for (const line of Array.isArray(media.lyricLines) ? media.lyricLines : []) {
    if (!line || typeof line !== "object" || Array.isArray(line)) continue;
    const text = boundedAssistantText(line.text, 120);
    const startMs = Math.min(durationMs || 24 * 60 * 60 * 1_000, safeInteger(line.startMs));
    if (!text) continue;
    lyricLines.push({ text, startMs, active: line.active === true });
    if (lyricLines.length >= 5) break;
  }
  return {
    status,
    title: boundedAssistantText(media.title, 120),
    artist: boundedAssistantText(media.artist, 120),
    album: boundedAssistantText(media.album, 120),
    bundleId: boundedAssistantText(media.bundleId, 160),
    durationMs,
    positionMs: Math.min(durationMs || 24 * 60 * 60 * 1_000, safeInteger(media.positionMs)),
    playbackRate: nullableAssistantNumber(media.playbackRate, 0, 4) ?? 0,
    lyricsStatus: ASSISTANT_LYRICS_STATUSES.has(media.lyricsStatus) ? media.lyricsStatus : "idle",
    lyricLines,
    updatedAt: assistantTimestamp(media.updatedAt),
    error: boundedAssistantText(media.error, 240) || null,
  };
}

function normalizeClipboardState(value) {
  const clipboard = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const items = [];
  const ids = new Set();
  for (const item of Array.isArray(clipboard.items) ? clipboard.items : []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = boundedAssistantText(item.id, 16);
    const preview = typeof item.preview === "string"
      ? Array.from(item.preview.trim()).slice(0, 180).join("")
      : "";
    const kind = ["text", "link", "code", "image"].includes(item.kind) ? item.kind : "text";
    if (!/^[a-f0-9]{16}$/u.test(id) || !preview || ids.has(id)) continue;
    ids.add(id);
    items.push({
      id,
      preview,
      kind,
      capturedAt: assistantTimestamp(item.capturedAt),
    });
    if (items.length >= 10) break;
  }
  return {
    status: ASSISTANT_CLIPBOARD_STATUSES.has(clipboard.status) ? clipboard.status : "unavailable",
    source: clipboard.source === "tiez" ? "tiez" : "system",
    items,
    sensitiveHidden: clipboard.sensitiveHidden === true,
    updatedAt: assistantTimestamp(clipboard.updatedAt),
    error: boundedAssistantText(clipboard.error, 240) || null,
  };
}

function nullableSafeInteger(value, maximum = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, maximum) : null;
}

function normalizeMacStatusState(value) {
  const status = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    status: ASSISTANT_MAC_STATUS_STATUSES.has(status.status) ? status.status : "failed",
    cpuPercent: nullableSafeInteger(status.cpuPercent, 100),
    memoryPercent: nullableSafeInteger(status.memoryPercent, 100),
    memoryUsedBytes: nullableSafeInteger(status.memoryUsedBytes),
    memoryTotalBytes: nullableSafeInteger(status.memoryTotalBytes),
    diskPercent: nullableSafeInteger(status.diskPercent, 100),
    diskFreeBytes: nullableSafeInteger(status.diskFreeBytes),
    batteryPercent: nullableSafeInteger(status.batteryPercent, 100),
    charging: typeof status.charging === "boolean" ? status.charging : null,
    ipAddress: boundedAssistantText(status.ipAddress, 45),
    uptimeSeconds: nullableSafeInteger(status.uptimeSeconds) ?? 0,
    updatedAt: assistantTimestamp(status.updatedAt),
    error: boundedAssistantText(status.error, 240) || null,
  };
}

function normalizeAssistantState(value = {}) {
  const focus = value.focus && typeof value.focus === "object" && !Array.isArray(value.focus)
    ? value.focus
    : {};
  const focusStatus = ASSISTANT_FOCUS_STATUSES.has(focus.status) ? focus.status : "idle";
  const focusStatistics = focus.statistics && typeof focus.statistics === "object" && !Array.isArray(focus.statistics)
    ? focus.statistics
    : {};
  const reminders = value.reminders && typeof value.reminders === "object" && !Array.isArray(value.reminders)
    ? value.reminders
    : {};
  const nextReminder = reminders.next && typeof reminders.next === "object" && !Array.isArray(reminders.next)
    ? {
        id: boundedAssistantText(reminders.next.id, 128) || null,
        text: boundedAssistantText(reminders.next.text, 240),
        dueAt: assistantTimestamp(reminders.next.dueAt),
      }
    : null;
  const calendar = value.calendar && typeof value.calendar === "object" && !Array.isArray(value.calendar)
    ? value.calendar
    : {};
  const calendarEnabled = Boolean(value.calendarEnabled ?? calendar.enabled);
  let calendarStatus = ASSISTANT_CALENDAR_STATUSES.has(calendar.status)
    ? calendar.status
    : calendarEnabled ? "unavailable" : "disabled";
  if (!calendarEnabled) calendarStatus = "disabled";
  else if (calendarStatus === "disabled") calendarStatus = "unavailable";
  const nextEvent = calendar.nextEvent && typeof calendar.nextEvent === "object" && !Array.isArray(calendar.nextEvent)
    ? {
        id: boundedAssistantText(calendar.nextEvent.id, 128) || null,
        title: boundedAssistantText(calendar.nextEvent.title, 120),
        startsAt: assistantTimestamp(calendar.nextEvent.startsAt),
        endsAt: assistantTimestamp(calendar.nextEvent.endsAt),
      }
    : null;
  const presetIds = new Set();
  const focusPresets = [];
  for (const candidate of Array.isArray(value.focusPresets) ? value.focusPresets : []) {
    const preset = normalizeFocusPreset(candidate);
    if (!preset || presetIds.has(preset.id)) continue;
    presetIds.add(preset.id);
    focusPresets.push(preset);
    if (focusPresets.length >= 8) break;
  }
  const sceneIds = new Set();
  const scenes = [];
  for (const candidate of Array.isArray(value.scenes) ? value.scenes : []) {
    const scene = normalizeSceneSummary(candidate);
    if (!scene || sceneIds.has(scene.id)) continue;
    sceneIds.add(scene.id);
    scenes.push(scene);
    if (scenes.length >= 8) break;
  }
  return {
    eventSpeechEnabled: value.eventSpeechEnabled !== false,
    voiceReminderEnabled: value.voiceReminderEnabled !== false,
    focusPresets,
    scenes,
    focus: {
      status: focusStatus,
      presetId: boundedAssistantText(focus.presetId, 64) || null,
      focusMinutes: Number.isInteger(focus.focusMinutes) && focus.focusMinutes >= 5 && focus.focusMinutes <= 180
        ? focus.focusMinutes
        : null,
      restMinutes: Number.isInteger(focus.restMinutes) && focus.restMinutes >= 1 && focus.restMinutes <= 60
        ? focus.restMinutes
        : null,
      startedAt: assistantTimestamp(focus.startedAt),
      endsAt: assistantTimestamp(focus.endsAt),
      remainingMs: Number.isSafeInteger(focus.remainingMs) && focus.remainingMs >= 0
        ? focus.remainingMs
        : null,
      pausedPhase: ["focusing", "resting"].includes(focus.pausedPhase)
        ? focus.pausedPhase
        : null,
      completedRounds: safeInteger(focus.completedRounds),
      reason: boundedAssistantText(focus.reason, 120) || null,
      updatedAt: assistantTimestamp(focus.updatedAt),
      statistics: {
        minutes30Days: Math.min(2_000_000, safeInteger(focusStatistics.minutes30Days)),
        rounds30Days: Math.min(10_000, safeInteger(focusStatistics.rounds30Days)),
        minutesToday: Math.min(1_440, safeInteger(focusStatistics.minutesToday)),
        roundsToday: Math.min(288, safeInteger(focusStatistics.roundsToday)),
      },
    },
    reminders: {
      pendingCount: Math.min(200, safeInteger(reminders.pendingCount)),
      next: nextReminder?.id && nextReminder.dueAt !== null ? nextReminder : null,
    },
    calendar: {
      enabled: calendarEnabled,
      status: calendarStatus,
      nextEvent: nextEvent?.id && nextEvent.startsAt !== null ? nextEvent : null,
      allDayCount: Math.min(20, safeInteger(calendar.allDayCount)),
      error: boundedAssistantText(calendar.error, 240) || null,
      updatedAt: assistantTimestamp(calendar.updatedAt),
    },
    weather: normalizeWeatherState(value.weather),
    quote: normalizeQuoteState(value.quote),
    media: normalizeMediaState(value.media),
    clipboard: normalizeClipboardState(value.clipboard),
    macStatus: normalizeMacStatusState(value.macStatus),
  };
}

function normalizeAssistantEvent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Assistant event must be an object");
  }
  const id = boundedAssistantText(value.id, 128);
  const type = boundedAssistantText(value.type, 64);
  const title = boundedAssistantText(value.title, 120);
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(id)) {
    throw new TypeError("Assistant event id is invalid");
  }
  if (!Object.hasOwn(ASSISTANT_EVENT_PRIORITIES, type)) {
    throw new TypeError("Assistant event type is invalid");
  }
  if (!title) throw new TypeError("Assistant event title is required");
  const subjectId = value.subjectId === undefined || value.subjectId === null
    ? null
    : boundedAssistantText(value.subjectId, 128);
  if (subjectId !== null && !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(subjectId)) {
    throw new TypeError("Assistant event subject id is invalid");
  }
  const actions = [];
  for (const action of Array.isArray(value.actions) ? value.actions : []) {
    if (!ASSISTANT_EVENT_ACTIONS.has(action) || actions.includes(action)) continue;
    actions.push(action);
    if (actions.length >= 4) break;
  }
  return {
    id,
    type,
    subjectId,
    title,
    detail: boundedAssistantText(value.detail, 320),
    occurredAt: assistantTimestamp(value.occurredAt) ?? Date.now(),
    actions,
    priority: ASSISTANT_EVENT_PRIORITIES[type],
  };
}

function normalizeRuntimeCapabilities(value = {}) {
  const approvalDecisions = Array.isArray(value.approvalDecisions)
    ? ["accept", "decline"].filter((decision) => value.approvalDecisions.includes(decision))
    : [];
  const transports = [];
  for (const transport of Array.isArray(value.transports) ? value.transports : []) {
    if (!KNOWN_TRANSPORTS.has(transport) || transports.includes(transport)) continue;
    transports.push(transport);
  }
  return {
    approvalDecisions,
    petSelection: value.petSelection === true,
    voice: value.voice === true,
    vision: value.vision === true,
    sound: value.sound === true,
    companionChat: value.companionChat === true,
    companionCommands: value.companionCommands === true,
    threadConversation: value.threadConversation === true,
    deskAssistant: value.deskAssistant === true,
    transports,
  };
}

function careTimestamp(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function normalizeCareEvent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return {
    id: boundedCareText(value.id, 128) || null,
    type: boundedCareText(value.type, 64) || "unknown",
    occurredAt: careTimestamp(value.occurredAt),
    summary: boundedCareText(value.summary, 320),
  };
}

function normalizeCareState(value = {}) {
  const status = value.status ?? "idle";
  if (!CARE_STATUSES.has(status)) throw new Error("Care status is invalid");
  return {
    status,
    enabled: value.enabled === undefined ? true : Boolean(value.enabled),
    nextObservationAt: careTimestamp(value.nextObservationAt),
    lastObservationAt: careTimestamp(value.lastObservationAt),
    lastInteractionAt: careTimestamp(value.lastInteractionAt),
    conversationId: boundedCareText(value.conversationId, 128) || null,
    summary: boundedCareText(value.summary, 400),
    recentEvent: normalizeCareEvent(value.recentEvent),
    error: boundedCareText(value.error, 500) || null,
    updatedAt: careTimestamp(value.updatedAt),
  };
}

export class DeskStore extends EventEmitter {
  #revision = 0;
  #threads = new Map();
  #approvals = new Map();
  #assistantEvents = new Map();
  #assistantEventHistory = [];
  #dismissedAssistantEvents = new Set();
  #codexWorkStates = new Map();
  #deskAssistantSources = new Set();

  constructor({
    selectedPetId = "codex-core",
    tokensPerLevel = 50_000,
    care = {},
    assistant = {},
    capabilities = {},
  } = {}) {
    super();
    this.selectedPetId = selectedPetId;
    this.tokensPerLevel = tokensPerLevel;
    this.connection = { status: "disconnected", mode: "direct", error: null };
    this.telemetry = { ...DEFAULT_TELEMETRY };
    this.pendingUserInput = null;
    this.previewAnimation = null;
    this.rateLimits = null;
    this.accountUsage = null;
    this.localTodayTokens = {
      dateKey: null,
      tokens: 0,
      available: false,
    };
    this.companion = {
      status: "idle",
      mode: null,
      requestId: null,
      prompt: null,
      reply: null,
      threadId: null,
      turnId: null,
      error: null,
      updatedAt: null,
    };
    this.voice = {
      status: "idle",
      mode: null,
      transcript: null,
      error: null,
      deviceId: null,
      updatedAt: null,
    };
    this.vision = {
      status: "idle",
      captureId: null,
      deviceId: null,
      width: null,
      height: null,
      bytes: null,
      reply: null,
      error: null,
      updatedAt: null,
    };
    this.care = normalizeCareState(care);
    this.assistant = normalizeAssistantState(assistant);
    this.runtimeCapabilities = normalizeRuntimeCapabilities({
      ...DEFAULT_RUNTIME_CAPABILITIES,
      ...capabilities,
    });
    if (this.runtimeCapabilities.deskAssistant) {
      this.#deskAssistantSources.add("initial");
    }
  }

  get revision() {
    return this.#revision;
  }

  setConnection(connection) {
    this.connection = { ...this.connection, ...connection };
    this.#changed("connection");
  }

  replaceThreads(threads) {
    const next = new Map();
    for (const thread of threads ?? []) {
      const existing = this.#threads.get(thread.id) ?? {};
      next.set(thread.id, { ...existing, ...thread });
    }
    for (const approval of this.#approvals.values()) {
      const thread = next.get(approval.threadId) ?? this.#threads.get(approval.threadId) ?? {
        id: approval.threadId,
        preview: approval.title,
        status: { type: "active", activeFlags: ["waitingOnApproval"] },
        turns: [],
      };
      next.set(approval.threadId, { ...thread, pendingApproval: true });
    }
    this.#threads = next;
    const now = Date.now();
    for (const thread of this.#threads.values()) {
      this.#trackCodexWorkState(thread, now, { emitInitial: false });
    }
    this.#changed("threads");
  }

  upsertThread(thread) {
    if (!thread?.id) return;
    const next = {
      ...(this.#threads.get(thread.id) ?? {}),
      ...thread,
      lastEventAt: Date.now(),
    };
    this.#threads.set(thread.id, next);
    this.#trackCodexWorkState(next);
    this.#changed("thread");
  }

  patchThread(id, patch, { touchActivity = true, trackWorkEvents = true } = {}) {
    const existing = this.#threads.get(id) ?? { id, preview: "", status: { type: "notLoaded" }, turns: [] };
    const next = {
      ...existing,
      ...patch,
      ...(touchActivity ? { lastEventAt: Date.now() } : {}),
    };
    this.#threads.set(id, next);
    if (trackWorkEvents) this.#trackCodexWorkState(next);
    this.#changed("thread");
  }

  handleNotification(method, params = {}) {
    switch (method) {
      case "error":
        this.patchThread(params.threadId, {
          lastError: params.error ?? null,
          errorWillRetry: Boolean(params.willRetry),
          ...(params.willRetry ? {} : { status: { type: "systemError" } }),
        });
        return;
      case "thread/started":
        this.upsertThread(params.thread);
        return;
      case "thread/status/changed":
        this.patchThread(params.threadId, {
          status: params.status,
          ...(params.status?.type === "systemError" ? {} : { lastError: null, errorWillRetry: false }),
        });
        return;
      case "thread/name/updated":
        this.patchThread(params.threadId, { name: params.name });
        return;
      case "turn/started":
      case "turn/completed":
        this.patchThread(params.threadId, {
          lastTurn: params.turn,
          reviewing: false,
          ...(method === "turn/started" ? { lastError: null, errorWillRetry: false } : {}),
        });
        return;
      case "turn/plan/updated":
        this.patchThread(params.threadId, {
          plan: Array.isArray(params.plan) ? params.plan : [],
          planExplanation: params.explanation ?? null,
          planTurnId: params.turnId ?? null,
        });
        return;
      case "thread/goal/updated":
        this.patchThread(params.threadId, { goal: params.goal ?? null });
        return;
      case "thread/goal/cleared":
        this.patchThread(params.threadId, { goal: null });
        return;
      case "account/rateLimits/updated": {
        const update = params.rateLimits ?? null;
        const limitId = update?.limitId;
        const byLimitId = { ...(this.rateLimits?.rateLimitsByLimitId ?? {}) };
        if (limitId) byLimitId[limitId] = update;
        this.setRateLimits({
          ...this.rateLimits,
          rateLimits: update ?? this.rateLimits?.rateLimits ?? null,
          rateLimitsByLimitId: Object.keys(byLimitId).length ? byLimitId : null,
        });
        return;
      }
      case "item/autoApprovalReview/started":
        this.patchThread(params.threadId, { reviewing: true });
        return;
      case "item/autoApprovalReview/completed":
        this.patchThread(params.threadId, { reviewing: false });
        return;
      case "item/started":
      case "item/completed": {
        const reviewing = params.item?.type === "enteredReviewMode"
          ? true
          : params.item?.type === "exitedReviewMode" ? false : undefined;
        this.patchThread(params.threadId, {
          ...(reviewing === undefined ? {} : { reviewing }),
          lastItem: params.item,
        });
        return;
      }
      case "thread/tokenUsage/updated":
        this.patchThread(
          params.threadId,
          { tokenUsage: params.tokenUsage },
          { touchActivity: false },
        );
        return;
      case "thread/closed":
      case "thread/deleted":
        this.#threads.delete(params.threadId);
        this.#codexWorkStates.delete(params.threadId);
        this.#changed("thread");
        return;
      default:
    }
  }

  handleCodexHook(value, now = Date.now()) {
    const event = normalizeCodexHookEvent(value, { now });
    if (!event) throw new Error("Codex hook event is invalid");
    const presentation = hookPresentation(event.event);
    const existing = this.#threads.get(event.sessionId) ?? {
      id: event.sessionId,
      preview: event.title ?? event.workspaceName ?? "Codex 任务",
      status: { type: "notLoaded" },
      turns: [],
    };
    const existingAt = toEpochMs(existing.hookUpdatedAt);
    const existingPriority = Number(existing.hookPriority ?? 0);
    if (
      event.occurredAt < existingAt ||
      (event.occurredAt === existingAt && presentation.priority < existingPriority)
    ) {
      return false;
    }
    const next = {
      ...existing,
      ...(event.title && !existing.name ? { preview: event.title } : {}),
      hookState: presentation.state,
      hookPriority: presentation.priority,
      hookEvent: event.event,
      hookTurnId: event.turnId,
      hookToolName: event.toolName,
      hookUpdatedAt: event.occurredAt,
      ...(event.event === "Stop" ? { hookCompletedAt: event.occurredAt } : {}),
      lastEventAt: event.occurredAt,
    };
    this.#threads.set(event.sessionId, next);
    this.#trackCodexWorkState(next, event.occurredAt);
    this.#changed("codex-hook");
    return true;
  }

  addApproval(approval) {
    this.#approvals.set(approval.id, { ...approval, status: "pending", receivedAt: Date.now() });
    this.patchThread(approval.threadId, { pendingApproval: true });
  }

  getApproval(id) {
    const approval = this.#approvals.get(id);
    return approval ? { ...approval } : null;
  }

  updateApproval(id, patch) {
    const approval = this.#approvals.get(id);
    if (!approval) return false;
    this.#approvals.set(id, { ...approval, ...patch });
    this.#changed("approval");
    return true;
  }

  getThread(id) {
    const thread = this.#threads.get(id);
    return thread ? { ...thread } : null;
  }

  resolveApproval(id, decision) {
    const approval = this.#approvals.get(id);
    if (!approval) return null;
    this.#approvals.delete(id);
    const stillPending = [...this.#approvals.values()].some((candidate) => candidate.threadId === approval.threadId);
    this.patchThread(approval.threadId, { pendingApproval: stillPending });
    this.#changed("approval");
    return { ...approval, decision };
  }

  clearApprovals(decision = "connection-lost", predicate = () => true) {
    const approvals = [...this.#approvals.values()].filter(predicate);
    for (const approval of approvals) this.#approvals.delete(approval.id);
    for (const threadId of new Set(approvals.map((approval) => approval.threadId))) {
      const stillPending = [...this.#approvals.values()].some(
        (candidate) => candidate.threadId === threadId,
      );
      this.patchThread(threadId, { pendingApproval: stillPending });
    }
    if (approvals.length) this.#changed("approval");
    return approvals.map((approval) => ({ ...approval, decision }));
  }

  setPendingUserInput(request) {
    this.pendingUserInput = request;
    if (request?.threadId) this.patchThread(request.threadId, { pendingUserInput: true });
    else this.#changed("user-input");
  }

  clearPendingUserInput(requestId = null) {
    if (!this.pendingUserInput) return false;
    if (requestId !== null && String(this.pendingUserInput.rpcId) !== String(requestId)) return false;
    const threadId = this.pendingUserInput.threadId;
    this.pendingUserInput = null;
    if (threadId) {
      this.#clearCodexWorkEvents(threadId, "codex.needs-input");
      this.patchThread(threadId, { pendingUserInput: false });
    }
    else this.#changed("user-input");
    return true;
  }

  setSelectedPet(id) {
    if (id === this.selectedPetId) return;
    this.selectedPetId = id;
    this.#changed("pet");
  }

  setTelemetry(telemetry) {
    this.telemetry = { ...this.telemetry, ...telemetry, lastSeenAt: Date.now() };
    this.#changed("telemetry");
  }

  setRateLimits(rateLimits) {
    this.rateLimits = rateLimits ?? null;
    this.#changed("rate-limits");
  }

  setAccountUsage(accountUsage) {
    this.accountUsage = accountUsage ?? null;
    this.#changed("account-usage");
  }

  setLocalTodayTokens(value) {
    const next = {
      dateKey: value?.dateKey ?? null,
      tokens: safeInteger(value?.tokens),
      available: Boolean(value?.available),
    };
    if (
      next.dateKey === this.localTodayTokens.dateKey &&
      next.tokens === this.localTodayTokens.tokens &&
      next.available === this.localTodayTokens.available
    ) return;
    this.localTodayTokens = next;
    this.#changed("local-today-tokens");
  }

  setPreviewAnimation(animation) {
    if (animation !== null) getAnimation(animation);
    this.previewAnimation = animation;
    this.#changed("preview");
  }

  setCompanion(patch) {
    this.companion = {
      ...this.companion,
      ...patch,
      updatedAt: Date.now(),
    };
    this.#changed("companion");
  }

  setVoice(patch) {
    this.voice = {
      ...this.voice,
      ...patch,
      updatedAt: Date.now(),
    };
    this.#changed("voice");
  }

  setVision(patch) {
    this.vision = {
      ...this.vision,
      ...patch,
      updatedAt: Date.now(),
    };
    this.#changed("vision");
  }

  setCare(patch) {
    this.care = normalizeCareState({
      ...this.care,
      ...patch,
      updatedAt: Date.now(),
    });
    this.#changed("care");
  }

  setCareMemory(memory) {
    const profile = memory?.profile;
    const recentEvent = memory?.recentEvent;
    this.setCare({
      summary: typeof profile?.summary === "string" ? profile.summary : "",
      conversationId: profile?.recentConversation?.threadId ?? null,
      lastInteractionAt: profile?.recentConversation?.updatedAt ?? recentEvent?.occurredAt ?? null,
      recentEvent,
    });
  }

  setAssistant(patch) {
    const candidate = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
    const next = normalizeAssistantState({
      ...this.assistant,
      ...candidate,
      focus: { ...this.assistant.focus, ...(candidate.focus ?? {}) },
      reminders: { ...this.assistant.reminders, ...(candidate.reminders ?? {}) },
      calendar: { ...this.assistant.calendar, ...(candidate.calendar ?? {}) },
      weather: { ...this.assistant.weather, ...(candidate.weather ?? {}) },
      quote: { ...this.assistant.quote, ...(candidate.quote ?? {}) },
      media: { ...this.assistant.media, ...(candidate.media ?? {}) },
      clipboard: { ...this.assistant.clipboard, ...(candidate.clipboard ?? {}) },
      macStatus: { ...this.assistant.macStatus, ...(candidate.macStatus ?? {}) },
    });
    if (JSON.stringify(next) === JSON.stringify(this.assistant)) return;
    this.assistant = next;
    this.#changed("assistant");
  }

  addAssistantEvent(value) {
    const added = this.#queueAssistantEvent(value);
    if (!added) return false;
    this.#changed("assistant-event");
    return true;
  }

  dismissAssistantEvent(id) {
    if (typeof id !== "string" || !this.#assistantEvents.has(id)) return false;
    this.#assistantEvents.delete(id);
    this.#rememberDismissedAssistantEvent(id);
    this.#changed("assistant-event-dismissed");
    return true;
  }

  setRuntimeCapabilities(patch, { source = "runtime" } = {}) {
    const candidate = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
    if (typeof source !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(source)) {
      throw new TypeError("Runtime capability source is invalid");
    }
    if (Object.hasOwn(candidate, "deskAssistant")) {
      if (candidate.deskAssistant === true) this.#deskAssistantSources.add(source);
      else this.#deskAssistantSources.delete(source);
    }
    const next = normalizeRuntimeCapabilities({
      ...this.runtimeCapabilities,
      ...candidate,
      deskAssistant: this.#deskAssistantSources.size > 0,
    });
    if (JSON.stringify(next) === JSON.stringify(this.runtimeCapabilities)) return;
    this.runtimeCapabilities = next;
    this.#changed("runtime-capabilities");
  }

  #activeAssistantEvent() {
    return [...this.#assistantEvents.values()].sort((left, right) => (
      right.priority - left.priority ||
      right.occurredAt - left.occurredAt ||
      left.id.localeCompare(right.id)
    ))[0] ?? null;
  }

  #queueAssistantEvent(value) {
    const event = normalizeAssistantEvent(value);
    if (
      this.#dismissedAssistantEvents.has(event.id) ||
      this.#assistantEvents.has(event.id)
    ) return false;
    if (event.type.startsWith("codex.") && event.subjectId) {
      for (const [id, existing] of this.#assistantEvents) {
        if (
          existing.type.startsWith("codex.") &&
          existing.subjectId === event.subjectId
        ) {
          this.#assistantEvents.delete(id);
        }
      }
    }
    this.#assistantEvents.set(event.id, event);
    this.#assistantEventHistory = this.#assistantEventHistory
      .filter((candidate) => candidate.id !== event.id);
    this.#assistantEventHistory.push(event);
    this.#assistantEventHistory = this.#assistantEventHistory.slice(-MAX_ASSISTANT_EVENT_HISTORY);
    while (this.#assistantEvents.size > MAX_ASSISTANT_EVENTS) {
      this.#assistantEvents.delete(this.#assistantEvents.keys().next().value);
    }
    return true;
  }

  #trackCodexWorkState(thread, now = Date.now(), { emitInitial = true } = {}) {
    if (!thread?.id) return false;
    const state = mapThreadToWorkState(thread, { now });
    const event = createCodexWorkEvent(thread, { now });
    const key = event?.id ?? state;
    const previous = this.#codexWorkStates.get(thread.id);
    this.#codexWorkStates.set(thread.id, { state, key });
    if (!event) {
      this.#clearCodexWorkEvents(thread.id);
      return false;
    }
    if (!previous && !emitInitial) return false;
    if (previous?.key === key) return false;
    return this.#queueAssistantEvent(event);
  }

  #clearCodexWorkEvents(threadId, type = null) {
    const subjectId = codexWorkSubjectId(threadId);
    for (const [id, event] of this.#assistantEvents) {
      if (event.subjectId !== subjectId || (type !== null && event.type !== type)) continue;
      this.#assistantEvents.delete(id);
      this.#rememberDismissedAssistantEvent(id);
    }
  }

  #rememberDismissedAssistantEvent(id) {
    this.#dismissedAssistantEvents.delete(id);
    this.#dismissedAssistantEvents.add(id);
    while (this.#dismissedAssistantEvents.size > MAX_DISMISSED_ASSISTANT_EVENTS) {
      this.#dismissedAssistantEvents.delete(this.#dismissedAssistantEvents.values().next().value);
    }
  }

  snapshot(now = Date.now()) {
    const threads = [...this.#threads.values()];
    const selected = selectDisplayThread(threads, { now });
    const mapped = selected ? mapThreadToPresentation(selected, { now }) : { state: "ready", animation: "idle" };
    const totalTokens = extractTotalTokens(selected?.tokenUsage) ||
      safeInteger(selected?.goal?.tokensUsed);
    const level = computeLevel(totalTokens, this.tokensPerLevel);
    const previewBlocked = mapped.state === "needs-input" || mapped.state === "blocked";
    const previewing = this.previewAnimation !== null && !previewBlocked;
    const approval = selected
      ? [...this.#approvals.values()].find((candidate) => candidate.threadId === selected.id)
      : [...this.#approvals.values()][0];
    const tasks = sortDisplayThreads(threads, { now })
      .slice(0, MAX_DEVICE_TASKS)
      .map((thread) => {
        const presentation = mapThreadToPresentation(thread, { now });
        return {
          id: thread.id,
          title: summarizeThread(thread).slice(0, 56),
          kind: threadKind(thread),
          workspace: workspaceLabel(thread).slice(0, 40),
          state: presentation.state,
          updatedAt: Math.floor(getThreadRecency(thread) / 1_000),
          tokens: extractTotalTokens(thread.tokenUsage) || safeInteger(thread.goal?.tokensUsed),
          progress: taskProgress(thread),
          goalStatus: thread.goal?.status ?? null,
        };
      });
    const weekly = selectWeeklyWindow(this.rateLimits);
    const todayKey = localDateKey(now);
    const dailyBuckets = Array.isArray(this.accountUsage?.dailyUsageBuckets)
      ? this.accountUsage.dailyUsageBuckets
      : [];
    const todayBuckets = dailyBuckets
      .filter((bucket) => bucket?.startDate === todayKey);
    const todayTokens = todayBuckets
      .reduce((sum, bucket) => sum + safeInteger(bucket?.tokens), 0);
    const officialTodayAvailable = todayBuckets.length > 0;
    const localTodayAvailable =
      this.localTodayTokens.available &&
      this.localTodayTokens.dateKey === todayKey;
    const activeStates = new Set(["running", "needs-input", "reviewing"]);
    const activeCount = threads.filter((thread) => (
      activeStates.has(mapThreadToPresentation(thread, { now }).state)
    )).length;
    const assistantEvent = this.#activeAssistantEvent();
    const codexConnected = this.connection.status === "connected";
    const capabilities = {
      ...this.runtimeCapabilities,
      approvalDecisions: codexConnected
        ? [...this.runtimeCapabilities.approvalDecisions]
        : [],
      voice: codexConnected && this.runtimeCapabilities.voice,
      vision: codexConnected && this.runtimeCapabilities.vision,
      companionChat: codexConnected && this.runtimeCapabilities.companionChat,
      companionCommands: codexConnected && this.runtimeCapabilities.companionCommands,
      threadConversation: codexConnected && this.runtimeCapabilities.threadConversation,
      transports: [...this.runtimeCapabilities.transports],
    };

    return {
      revision: this.#revision,
      emittedAt: now,
      connection: { ...this.connection },
      presentation: {
        state: mapped.state,
        animation: previewing ? this.previewAnimation : mapped.animation,
        previewing,
      },
      task: selected ? {
        id: selected.id,
        title: summarizeThread(selected),
        kind: threadKind(selected),
        workspace: workspaceLabel(selected),
        updatedAt: selected.updatedAt ?? selected.recencyAt ?? null,
        threadStatus: selected.status?.type ?? "notLoaded",
      } : null,
      tasks,
      taskCounts: {
        total: threads.length,
        active: activeCount,
        visible: tasks.length,
      },
      tokens: { total: totalTokens, level },
      accountTokens: {
        lifetime: safeInteger(this.accountUsage?.summary?.lifetimeTokens),
        today: officialTodayAvailable
          ? todayTokens
          : localTodayAvailable ? this.localTodayTokens.tokens : 0,
        todayAvailable: officialTodayAvailable || localTodayAvailable,
      },
      quota: weekly ? {
        available: true,
        usedPercent: Math.max(0, Math.min(100, Math.round(Number(weekly.usedPercent) || 0))),
        resetsAt: safeInteger(weekly.resetsAt),
        windowMinutes: safeInteger(weekly.windowDurationMins),
        name: weekly.limitName,
      } : {
        available: false,
        usedPercent: 0,
        resetsAt: 0,
        windowMinutes: 0,
        name: "Codex",
      },
      clock: {
        unixMs: now,
        utcOffsetMinutes: -new Date(now).getTimezoneOffset(),
      },
      pet: { selectedId: this.selectedPetId },
      approval: serializeApproval(approval),
      userInput: serializeUserInput(this.pendingUserInput),
      companion: { ...this.companion },
      voice: { ...this.voice },
      vision: { ...this.vision },
      care: {
        ...this.care,
        recentEvent: this.care.recentEvent ? { ...this.care.recentEvent } : null,
      },
      assistant: {
        ...this.assistant,
        focusPresets: this.assistant.focusPresets.map((preset) => ({ ...preset })),
        scenes: this.assistant.scenes.map((scene) => ({ ...scene })),
        focus: { ...this.assistant.focus },
        reminders: {
          ...this.assistant.reminders,
          next: this.assistant.reminders.next ? { ...this.assistant.reminders.next } : null,
        },
        calendar: {
          ...this.assistant.calendar,
          nextEvent: this.assistant.calendar.nextEvent ? { ...this.assistant.calendar.nextEvent } : null,
        },
        weather: {
          ...this.assistant.weather,
          hourly: this.assistant.weather.hourly.map((hour) => ({ ...hour })),
        },
        quote: { ...this.assistant.quote },
        media: {
          ...this.assistant.media,
          lyricLines: this.assistant.media.lyricLines.map((line) => ({ ...line })),
        },
        clipboard: {
          ...this.assistant.clipboard,
          items: this.assistant.clipboard.items.map((item) => ({ ...item })),
        },
        macStatus: { ...this.assistant.macStatus },
        notifications: this.#assistantEventHistory
          .slice()
          .sort((left, right) => right.occurredAt - left.occurredAt || left.id.localeCompare(right.id))
          .slice(0, 6)
          .map(({ id, type, title, detail, occurredAt }) => ({ id, type, title, detail, occurredAt })),
        event: assistantEvent ? {
          ...assistantEvent,
          actions: [...assistantEvent.actions],
        } : null,
      },
      telemetry: { ...this.telemetry },
      capabilities,
    };
  }

  #changed(reason) {
    this.#revision += 1;
    this.emit("change", this.snapshot(), reason);
  }
}
