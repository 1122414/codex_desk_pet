import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { SCENE_EXECUTION_RETENTION_MS } from "./scene-execution-repository.js";

const COMMAND_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{7,127}$/;
const SETTINGS_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_EXECUTIONS = 512;

export class SceneStateError extends Error {
  constructor(message) {
    super(message);
    this.name = "SceneStateError";
    this.code = "SCENE_STATE_CONFLICT";
  }
}

function boundedMessage(value) {
  const normalized = String(value ?? "").trim();
  return Array.from(normalized || "动作执行失败").slice(0, 500).join("");
}

function stableSuffix(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function publicExecution(execution) {
  return structuredClone(execution);
}

export class SceneService extends EventEmitter {
  #started = false;
  #queue = Promise.resolve();
  #document = null;

  constructor({
    repository,
    settings,
    macosActions,
    deviceActions,
    focusService,
    store,
    now = Date.now,
  } = {}) {
    super();
    if (!repository || !settings || !macosActions || !deviceActions || !focusService || !store) {
      throw new TypeError("SceneService requires repository, settings, action adapters, focus service, and store");
    }
    if (typeof now !== "function") throw new TypeError("SceneService requires a clock");
    this.repository = repository;
    this.settings = settings;
    this.macosActions = macosActions;
    this.deviceActions = deviceActions;
    this.focusService = focusService;
    this.store = store;
    this.now = now;
  }

  get available() {
    return this.#started;
  }

  async start() {
    if (this.#started) return this.recentExecutions();
    this.#document = await this.repository.load();
    const now = this.now();
    let changed = false;
    for (const execution of this.#document.executions) {
      if (execution.status !== "running") continue;
      execution.status = "failed";
      execution.finishedAt = Math.max(now, execution.startedAt);
      execution.error = "上次执行意外中断，未自动重放";
      changed = true;
    }
    if (changed) this.#document = await this.repository.save(this.#document);
    this.#started = true;
    this.store.setRuntimeCapabilities(
      { deskAssistant: true },
      { source: "scene-service" },
    );
    return this.recentExecutions();
  }

  close() {
    this.#started = false;
    this.store.setRuntimeCapabilities(
      { deskAssistant: false },
      { source: "scene-service" },
    );
  }

  recentExecutions(limit = 20) {
    this.#requireStarted();
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError("场景执行记录数量必须是 1～100");
    }
    return this.#document.executions
      .slice()
      .sort((left, right) => right.startedAt - left.startedAt || left.id.localeCompare(right.id))
      .slice(0, limit)
      .map(publicExecution);
  }

  async list() {
    this.#requireStarted();
    const loaded = await this.settings.load();
    return loaded.assistant.scenes.map((scene) => ({
      ...structuredClone(scene),
      ready: this.#configurationError(scene, loaded) === null,
    }));
  }

  run(sceneId, { commandId, deviceId = null } = {}) {
    return this.#enqueue(async () => {
      this.#requireStarted();
      if (typeof sceneId !== "string" || !SETTINGS_ID_PATTERN.test(sceneId)) {
        throw new TypeError("场景 ID 无效");
      }
      if (typeof commandId !== "string" || !COMMAND_ID_PATTERN.test(commandId)) {
        throw new TypeError("场景命令 ID 无效");
      }
      if (deviceId !== null && (typeof deviceId !== "string" || !SETTINGS_ID_PATTERN.test(deviceId))) {
        throw new TypeError("场景设备 ID 无效");
      }

      const previous = this.#document.executions.find((execution) => execution.id === commandId);
      if (previous) {
        if (previous.sceneId !== sceneId || previous.deviceId !== deviceId) {
          throw new SceneStateError("场景命令 ID 已用于其他执行");
        }
        return { ok: previous.status === "succeeded", duplicate: true, execution: publicExecution(previous) };
      }

      const loaded = await this.settings.load();
      const scene = loaded.assistant.scenes.find((candidate) => candidate.id === sceneId);
      if (!scene) throw new SceneStateError("桌面场景不存在");
      const configurationError = this.#configurationError(scene, loaded);
      if (configurationError) throw new SceneStateError(configurationError);
      if (
        scene.actions.some((action) => ["set_tab5_volume", "set_tab5_brightness"].includes(action.type)) &&
        deviceId === null
      ) {
        throw new SceneStateError("此场景需要选择已连接的 Tab5");
      }

      let execution = {
        id: commandId,
        sceneId,
        deviceId,
        status: "running",
        startedAt: this.now(),
        finishedAt: null,
        steps: [],
        error: null,
      };
      this.#remember(execution);
      this.#document = await this.repository.save(this.#document);
      execution = this.#document.executions.find((candidate) => candidate.id === commandId);

      for (let index = 0; index < scene.actions.length; index += 1) {
        const action = scene.actions[index];
        let details;
        try {
          details = await this.#dispatch(action, {
            commandId,
            deviceId,
            stepIndex: index,
          });
        } catch (error) {
          const message = boundedMessage(error?.message);
          execution.steps.push({
            index,
            type: action.type,
            status: "failed",
            message,
            completedAt: this.now(),
          });
          execution.status = "failed";
          execution.finishedAt = Math.max(this.now(), execution.startedAt);
          execution.error = `第 ${index + 1} 步失败：${message}`;
          this.#document = await this.repository.save(this.#document);
          execution = this.#document.executions.find((candidate) => candidate.id === commandId);
          this.#publishFailure(scene, execution);
          this.emit("completed", publicExecution(execution));
          return { ok: false, duplicate: false, execution: publicExecution(execution) };
        }
        execution.steps.push({
          index,
          type: action.type,
          status: "succeeded",
          message: boundedMessage(details?.message || "动作已完成"),
          completedAt: this.now(),
        });
        this.#document = await this.repository.save(this.#document);
        execution = this.#document.executions.find((candidate) => candidate.id === commandId);
      }

      execution.status = "succeeded";
      execution.finishedAt = Math.max(this.now(), execution.startedAt);
      this.#document = await this.repository.save(this.#document);
      execution = this.#document.executions.find((candidate) => candidate.id === commandId);
      this.emit("completed", publicExecution(execution));
      return { ok: true, duplicate: false, execution: publicExecution(execution) };
    });
  }

  #configurationError(scene, settings) {
    for (const action of scene.actions) {
      if (
        action.type === "open_app" &&
        !settings.care.appPresets.some((preset) => preset.id === action.presetId)
      ) {
        return `应用预设 ${action.presetId} 不存在`;
      }
      if (
        action.type === "open_media_preset" &&
        !settings.care.mediaPresets.some((preset) => preset.id === action.presetId)
      ) {
        return `媒体预设 ${action.presetId} 不存在`;
      }
      if (
        action.type === "start_focus" &&
        !settings.assistant.focusPresets.some((preset) => preset.id === action.presetId)
      ) {
        return `专注预设 ${action.presetId} 不存在`;
      }
    }
    return null;
  }

  #dispatch(action, { commandId, deviceId, stepIndex }) {
    switch (action.type) {
      case "open_app":
        return this.macosActions.openApp(action.presetId);
      case "open_media_preset":
        return this.macosActions.openMediaPreset(action.presetId);
      case "set_macos_volume":
        return this.macosActions.setVolume(action.value);
      case "set_tab5_volume":
        return this.deviceActions.setVolume(deviceId, action.value);
      case "set_tab5_brightness":
        return this.deviceActions.setBrightness(deviceId, action.value);
      case "start_focus":
        if (!this.focusService.available) throw new Error("专注服务不可用");
        return this.focusService.execute(
          "start",
          { presetId: action.presetId },
          { commandId: `scene-step:${stableSuffix(`${commandId}:${stepIndex}`)}` },
        ).then(() => ({ message: "专注计时已开始" }));
      default:
        throw new Error("场景动作未获允许");
    }
  }

  #publishFailure(scene, execution) {
    this.store.addAssistantEvent({
      id: `scene:failed:${stableSuffix(execution.id)}`,
      type: "scene.failed",
      title: `${scene.label}未完成`,
      detail: execution.error,
      occurredAt: execution.finishedAt,
      actions: ["dismiss"],
    });
  }

  #remember(execution) {
    const cutoff = this.now() - SCENE_EXECUTION_RETENTION_MS;
    this.#document.executions = this.#document.executions
      .filter((candidate) => candidate.status === "running" || candidate.finishedAt >= cutoff);
    this.#document.executions.push(execution);
    this.#document.executions = this.#document.executions.slice(-MAX_EXECUTIONS);
  }

  #enqueue(operation) {
    const queued = this.#queue.then(operation, operation);
    this.#queue = queued.catch(() => {});
    return queued;
  }

  #requireStarted() {
    if (!this.#started) throw new Error("场景服务尚未启动");
  }
}
