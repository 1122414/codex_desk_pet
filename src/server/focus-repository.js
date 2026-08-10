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

export const FOCUS_DOCUMENT_VERSION = 1;
export const FOCUS_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const FOCUS_COMMAND_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const FOCUS_COMMAND_ACTIONS = Object.freeze([
  "start",
  "pause",
  "resume",
  "stop",
  "skip",
]);

const FOCUS_STATUSES = new Set(["idle", "focusing", "resting", "paused"]);
const ACTIVE_PHASES = new Set(["focusing", "resting"]);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const PRESET_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_HISTORY_ITEMS = 10_000;
const MAX_COMMAND_ITEMS = 512;
const DOCUMENT_KEYS = ["version", "state", "history", "commands"];
const STATE_KEYS = [
  "status",
  "presetId",
  "focusMinutes",
  "restMinutes",
  "startedAt",
  "endsAt",
  "remainingMs",
  "pausedPhase",
  "completedRounds",
  "reason",
  "updatedAt",
];

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireExactKeys(value, keys, label) {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !keys.includes(key))
  ) {
    throw new TypeError(`${label}格式无效`);
  }
}

function timestamp(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label}无效`);
  return value;
}

function nullableTimestamp(value, label) {
  return value === null ? null : timestamp(value, label);
}

function nullableInteger(value, minimum, maximum, label) {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${label}无效`);
  }
  return value;
}

function identifier(value, pattern, label) {
  if (typeof value !== "string" || !pattern.test(value)) throw new TypeError(`${label}无效`);
  return value;
}

export function createIdleFocusState({ completedRounds = 0, reason = null, updatedAt = null } = {}) {
  return {
    status: "idle",
    presetId: null,
    focusMinutes: null,
    restMinutes: null,
    startedAt: null,
    endsAt: null,
    remainingMs: null,
    pausedPhase: null,
    completedRounds,
    reason,
    updatedAt,
  };
}

export function createDefaultFocusDocument() {
  return {
    version: FOCUS_DOCUMENT_VERSION,
    state: createIdleFocusState(),
    history: [],
    commands: [],
  };
}

function normalizeState(value) {
  requireExactKeys(value, STATE_KEYS, "专注状态");
  if (!isRecord(value) || !FOCUS_STATUSES.has(value.status)) {
    throw new TypeError("专注状态无效");
  }
  const completedRounds = nullableInteger(value.completedRounds, 0, 1_000_000_000, "完成轮次");
  if (completedRounds === null) throw new TypeError("完成轮次无效");
  const reason = value.reason === null
    ? null
    : typeof value.reason === "string" && value.reason.length <= 120
      ? value.reason
      : null;
  if (value.reason !== null && reason === null) throw new TypeError("专注状态原因无效");
  const updatedAt = nullableTimestamp(value.updatedAt, "专注更新时间");
  if (value.status === "idle") {
    if ([
      value.presetId,
      value.focusMinutes,
      value.restMinutes,
      value.startedAt,
      value.endsAt,
      value.remainingMs,
      value.pausedPhase,
    ].some((field) => field !== null)) {
      throw new TypeError("空闲专注状态包含活动字段");
    }
    return createIdleFocusState({ completedRounds, reason, updatedAt });
  }

  const presetId = identifier(value.presetId, PRESET_ID_PATTERN, "专注预设 ID");
  const focusMinutes = nullableInteger(value.focusMinutes, 5, 180, "专注时长");
  const restMinutes = nullableInteger(value.restMinutes, 1, 60, "休息时长");
  if (focusMinutes === null || restMinutes === null) throw new TypeError("专注预设时长无效");
  const startedAt = timestamp(value.startedAt, "阶段开始时间");

  if (value.status === "paused") {
    if (!ACTIVE_PHASES.has(value.pausedPhase)) throw new TypeError("暂停前阶段无效");
    const remainingMs = nullableInteger(
      value.remainingMs,
      1,
      180 * 60 * 1_000,
      "暂停剩余时长",
    );
    if (remainingMs === null || value.endsAt !== null) throw new TypeError("暂停时间字段无效");
    return {
      status: value.status,
      presetId,
      focusMinutes,
      restMinutes,
      startedAt,
      endsAt: null,
      remainingMs,
      pausedPhase: value.pausedPhase,
      completedRounds,
      reason,
      updatedAt,
    };
  }

  const endsAt = timestamp(value.endsAt, "阶段截止时间");
  if (endsAt < startedAt || value.remainingMs !== null || value.pausedPhase !== null) {
    throw new TypeError("运行中的专注时间字段无效");
  }
  return {
    status: value.status,
    presetId,
    focusMinutes,
    restMinutes,
    startedAt,
    endsAt,
    remainingMs: null,
    pausedPhase: null,
    completedRounds,
    reason,
    updatedAt,
  };
}

function normalizeHistory(value, now) {
  if (!Array.isArray(value) || value.length > MAX_HISTORY_ITEMS) {
    throw new TypeError("专注历史无效");
  }
  const ids = new Set();
  const cutoff = now - FOCUS_HISTORY_RETENTION_MS;
  const history = value.map((entry) => {
    requireExactKeys(entry, ["id", "presetId", "focusMinutes", "completedAt"], "专注历史项");
    const id = identifier(entry.id, ID_PATTERN, "专注历史 ID");
    if (ids.has(id)) throw new TypeError("专注历史 ID 重复");
    ids.add(id);
    return {
      id,
      presetId: identifier(entry.presetId, PRESET_ID_PATTERN, "专注历史预设 ID"),
      focusMinutes: nullableInteger(entry.focusMinutes, 5, 180, "历史专注时长"),
      completedAt: timestamp(entry.completedAt, "专注完成时间"),
    };
  });
  if (history.some((entry) => entry.focusMinutes === null)) throw new TypeError("历史专注时长无效");
  return history
    .filter((entry) => entry.completedAt >= cutoff)
    .sort((left, right) => left.completedAt - right.completedAt || left.id.localeCompare(right.id));
}

function normalizeCommands(value, now) {
  if (!Array.isArray(value) || value.length > MAX_COMMAND_ITEMS) {
    throw new TypeError("专注命令记录无效");
  }
  const ids = new Set();
  const cutoff = now - FOCUS_COMMAND_RETENTION_MS;
  return value.map((entry) => {
    requireExactKeys(entry, ["id", "action", "handledAt"], "专注命令记录项");
    const id = identifier(entry.id, ID_PATTERN, "专注命令 ID");
    if (ids.has(id)) throw new TypeError("专注命令 ID 重复");
    ids.add(id);
    if (!FOCUS_COMMAND_ACTIONS.includes(entry.action)) throw new TypeError("专注命令动作无效");
    return {
      id,
      action: entry.action,
      handledAt: timestamp(entry.handledAt, "专注命令时间"),
    };
  }).filter((entry) => entry.handledAt >= cutoff);
}

function normalizeDocument(value, now) {
  requireExactKeys(value, DOCUMENT_KEYS, "专注数据");
  if (value.version !== FOCUS_DOCUMENT_VERSION) {
    throw new TypeError("专注数据版本无效");
  }
  return {
    version: FOCUS_DOCUMENT_VERSION,
    state: normalizeState(value.state),
    history: normalizeHistory(value.history, now),
    commands: normalizeCommands(value.commands, now),
  };
}

export class FocusRepository {
  #saveQueue = Promise.resolve();

  constructor(
    filePath = path.join(os.homedir(), ".codex-desk", "focus.json"),
    { now = Date.now } = {},
  ) {
    if (typeof now !== "function") throw new TypeError("FocusRepository requires a clock");
    this.filePath = filePath;
    this.now = now;
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8"));
      const document = normalizeDocument(parsed, this.now());
      if (JSON.stringify(parsed) !== JSON.stringify(document)) await this.#write(document);
      return document;
    } catch (error) {
      if (error.code === "ENOENT") return createDefaultFocusDocument();
      throw error;
    }
  }

  async save(value) {
    const save = this.#saveQueue.then(async () => {
      await this.load();
      const document = normalizeDocument(value, this.now());
      await this.#write(document);
      return document;
    });
    this.#saveQueue = save.catch(() => {});
    return save;
  }

  async #write(document) {
    const directory = path.dirname(this.filePath);
    const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    try {
      await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, {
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
