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

export const REMINDER_DOCUMENT_VERSION = 1;
export const REMINDER_TERMINAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const REMINDER_COMMAND_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const REMINDER_COMMAND_ACTIONS = Object.freeze([
  "create",
  "complete",
  "snooze",
  "dismiss",
]);

const REMINDER_STATUSES = new Set(["pending", "fired", "completed", "dismissed"]);
const ACTIVE_STATUSES = new Set(["pending", "fired"]);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const DOCUMENT_KEYS = ["version", "reminders", "commands"];
const REMINDER_KEYS = [
  "id",
  "text",
  "dueAt",
  "createdAt",
  "status",
  "lastAnnouncedAt",
  "snoozeCount",
  "updatedAt",
];
const COMMAND_KEYS = ["id", "action", "reminderId", "handledAt"];
const MAX_ACTIVE_REMINDERS = 200;
const MAX_REMINDERS = 10_000;
const MAX_COMMANDS = 512;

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

function identifier(value, label) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) throw new TypeError(`${label}无效`);
  return value;
}

function timestamp(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label}无效`);
  return value;
}

function nullableTimestamp(value, label) {
  return value === null ? null : timestamp(value, label);
}

export function normalizeReminderText(value) {
  if (typeof value !== "string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw new TypeError("提醒内容无效");
  }
  const text = value.replace(/\s+/gu, " ").trim();
  const characters = [...text];
  if (characters.length < 1 || characters.length > 240) {
    throw new RangeError("提醒内容必须是 1～240 个 Unicode 字符");
  }
  return text;
}

export function createDefaultReminderDocument() {
  return {
    version: REMINDER_DOCUMENT_VERSION,
    reminders: [],
    commands: [],
  };
}

function normalizeReminder(value) {
  requireExactKeys(value, REMINDER_KEYS, "提醒");
  const id = identifier(value.id, "提醒 ID");
  const text = normalizeReminderText(value.text);
  const createdAt = timestamp(value.createdAt, "提醒创建时间");
  const dueAt = timestamp(value.dueAt, "提醒到期时间");
  const updatedAt = timestamp(value.updatedAt, "提醒更新时间");
  if (dueAt < createdAt || updatedAt < createdAt) throw new TypeError("提醒时间顺序无效");
  if (!REMINDER_STATUSES.has(value.status)) throw new TypeError("提醒状态无效");
  const lastAnnouncedAt = nullableTimestamp(value.lastAnnouncedAt, "提醒播报时间");
  if (lastAnnouncedAt !== null && lastAnnouncedAt < createdAt) {
    throw new TypeError("提醒播报时间无效");
  }
  if (!Number.isInteger(value.snoozeCount) || value.snoozeCount < 0 || value.snoozeCount > 100) {
    throw new TypeError("提醒推迟次数无效");
  }
  return {
    id,
    text,
    dueAt,
    createdAt,
    status: value.status,
    lastAnnouncedAt,
    snoozeCount: value.snoozeCount,
    updatedAt,
  };
}

function normalizeReminders(value, now) {
  if (!Array.isArray(value) || value.length > MAX_REMINDERS) throw new TypeError("提醒列表无效");
  const ids = new Set();
  const cutoff = now - REMINDER_TERMINAL_RETENTION_MS;
  const reminders = value.map((candidate) => {
    const reminder = normalizeReminder(candidate);
    if (ids.has(reminder.id)) throw new TypeError("提醒 ID 重复");
    ids.add(reminder.id);
    return reminder;
  }).filter((reminder) => ACTIVE_STATUSES.has(reminder.status) || reminder.updatedAt >= cutoff);
  if (reminders.filter((reminder) => ACTIVE_STATUSES.has(reminder.status)).length > MAX_ACTIVE_REMINDERS) {
    throw new RangeError("未完成提醒超过 200 条");
  }
  return reminders.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
}

function normalizeCommands(value, now) {
  if (!Array.isArray(value) || value.length > MAX_COMMANDS) throw new TypeError("提醒命令记录无效");
  const ids = new Set();
  const cutoff = now - REMINDER_COMMAND_RETENTION_MS;
  return value.map((candidate) => {
    requireExactKeys(candidate, COMMAND_KEYS, "提醒命令记录项");
    const id = identifier(candidate.id, "提醒命令 ID");
    if (ids.has(id)) throw new TypeError("提醒命令 ID 重复");
    ids.add(id);
    if (!REMINDER_COMMAND_ACTIONS.includes(candidate.action)) throw new TypeError("提醒命令动作无效");
    return {
      id,
      action: candidate.action,
      reminderId: candidate.reminderId === null
        ? null
        : identifier(candidate.reminderId, "提醒命令目标 ID"),
      handledAt: timestamp(candidate.handledAt, "提醒命令时间"),
    };
  }).filter((command) => command.handledAt >= cutoff);
}

function normalizeDocument(value, now) {
  requireExactKeys(value, DOCUMENT_KEYS, "提醒数据");
  if (value.version !== REMINDER_DOCUMENT_VERSION) throw new TypeError("提醒数据版本无效");
  return {
    version: REMINDER_DOCUMENT_VERSION,
    reminders: normalizeReminders(value.reminders, now),
    commands: normalizeCommands(value.commands, now),
  };
}

export class ReminderRepository {
  #saveQueue = Promise.resolve();

  constructor(
    filePath = path.join(os.homedir(), ".codex-desk", "reminders.json"),
    { now = Date.now } = {},
  ) {
    if (typeof now !== "function") throw new TypeError("ReminderRepository requires a clock");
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
      if (error.code === "ENOENT") return createDefaultReminderDocument();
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
