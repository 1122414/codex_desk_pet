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
import { SCENE_ACTION_NAMES } from "./settings-repository.js";

export const SCENE_EXECUTION_DOCUMENT_VERSION = 1;
export const SCENE_EXECUTION_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

const MAX_EXECUTIONS = 512;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const SETTINGS_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DOCUMENT_KEYS = ["version", "executions"];
const EXECUTION_KEYS = [
  "id",
  "sceneId",
  "deviceId",
  "status",
  "startedAt",
  "finishedAt",
  "steps",
  "error",
];
const STEP_KEYS = ["index", "type", "status", "message", "completedAt"];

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

function identifier(value, pattern, label) {
  if (typeof value !== "string" || !pattern.test(value)) throw new TypeError(`${label}无效`);
  return value;
}

function timestamp(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label}无效`);
  return value;
}

function boundedText(value, maximumLength, label) {
  if (typeof value !== "string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`${label}无效`);
  }
  const normalized = Array.from(value.trim()).slice(0, maximumLength).join("");
  if (!normalized) throw new TypeError(`${label}无效`);
  return normalized;
}

function normalizeStep(value, expectedIndex) {
  requireExactKeys(value, STEP_KEYS, "场景执行步骤");
  if (value.index !== expectedIndex || !SCENE_ACTION_NAMES.includes(value.type)) {
    throw new TypeError("场景执行步骤编号或类型无效");
  }
  if (!new Set(["succeeded", "failed"]).has(value.status)) {
    throw new TypeError("场景执行步骤状态无效");
  }
  return {
    index: value.index,
    type: value.type,
    status: value.status,
    message: boundedText(value.message, 500, "场景执行步骤消息"),
    completedAt: timestamp(value.completedAt, "场景执行步骤时间"),
  };
}

function normalizeExecution(value) {
  requireExactKeys(value, EXECUTION_KEYS, "场景执行记录");
  const status = value.status;
  if (!new Set(["running", "succeeded", "failed"]).has(status)) {
    throw new TypeError("场景执行状态无效");
  }
  if (!Array.isArray(value.steps) || value.steps.length > 6) {
    throw new TypeError("场景执行步骤数量无效");
  }
  const steps = value.steps.map((step, index) => normalizeStep(step, index));
  const startedAt = timestamp(value.startedAt, "场景开始时间");
  const finishedAt = value.finishedAt === null
    ? null
    : timestamp(value.finishedAt, "场景结束时间");
  const error = value.error === null ? null : boundedText(value.error, 500, "场景执行错误");
  if (steps.some((step, index) => step.status === "failed" && index !== steps.length - 1)) {
    throw new TypeError("场景失败步骤位置无效");
  }
  if (status === "running" && (finishedAt !== null || error !== null || steps.some((step) => step.status !== "succeeded"))) {
    throw new TypeError("运行中场景记录无效");
  }
  if (status === "succeeded" && (finishedAt === null || error !== null || steps.some((step) => step.status !== "succeeded"))) {
    throw new TypeError("成功场景记录无效");
  }
  if (status === "succeeded" && steps.length === 0) throw new TypeError("成功场景记录没有步骤");
  if (status === "failed" && (finishedAt === null || error === null)) {
    throw new TypeError("失败场景记录无效");
  }
  if (finishedAt !== null && finishedAt < startedAt) throw new TypeError("场景执行时间顺序无效");
  return {
    id: identifier(value.id, ID_PATTERN, "场景命令 ID"),
    sceneId: identifier(value.sceneId, SETTINGS_ID_PATTERN, "场景 ID"),
    deviceId: value.deviceId === null
      ? null
      : identifier(value.deviceId, SETTINGS_ID_PATTERN, "场景设备 ID"),
    status,
    startedAt,
    finishedAt,
    steps,
    error,
  };
}

function normalizeDocument(value, now) {
  requireExactKeys(value, DOCUMENT_KEYS, "场景执行数据");
  if (value.version !== SCENE_EXECUTION_DOCUMENT_VERSION || !Array.isArray(value.executions)) {
    throw new TypeError("场景执行数据版本无效");
  }
  if (value.executions.length > MAX_EXECUTIONS) throw new TypeError("场景执行记录过多");
  const ids = new Set();
  const cutoff = now - SCENE_EXECUTION_RETENTION_MS;
  return {
    version: SCENE_EXECUTION_DOCUMENT_VERSION,
    executions: value.executions.map(normalizeExecution).filter((execution) => {
      if (ids.has(execution.id)) throw new TypeError("场景命令 ID 重复");
      ids.add(execution.id);
      return execution.status === "running" || execution.finishedAt >= cutoff;
    }),
  };
}

export function createDefaultSceneExecutionDocument() {
  return { version: SCENE_EXECUTION_DOCUMENT_VERSION, executions: [] };
}

export class SceneExecutionRepository {
  #saveQueue = Promise.resolve();

  constructor(
    filePath = path.join(os.homedir(), ".codex-desk", "scene-executions.json"),
    { now = Date.now } = {},
  ) {
    if (typeof now !== "function") throw new TypeError("SceneExecutionRepository requires a clock");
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
      if (error.code === "ENOENT") return createDefaultSceneExecutionDocument();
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
