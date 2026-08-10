import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import {
  FOCUS_COMMAND_ACTIONS,
  FOCUS_COMMAND_RETENTION_MS,
  FOCUS_HISTORY_RETENTION_MS,
  createIdleFocusState,
} from "./focus-repository.js";

const MAX_COMMAND_ITEMS = 512;
const MAX_HISTORY_ITEMS = 10_000;

function localDayBounds(now) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start: start.getTime(), end: end.getTime() };
}

export class FocusStateError extends Error {
  constructor(message) {
    super(message);
    this.name = "FocusStateError";
    this.code = "FOCUS_STATE_CONFLICT";
  }
}

function validCommandId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._-]{7,127}$/.test(value);
}

function activeState(previous, {
  status,
  presetId = previous.presetId,
  focusMinutes = previous.focusMinutes,
  restMinutes = previous.restMinutes,
  startedAt,
  endsAt,
  remainingMs = null,
  pausedPhase = null,
  reason,
  updatedAt,
}) {
  return {
    status,
    presetId,
    focusMinutes,
    restMinutes,
    startedAt,
    endsAt,
    remainingMs,
    pausedPhase,
    completedRounds: previous.completedRounds,
    reason,
    updatedAt,
  };
}

export class FocusService extends EventEmitter {
  #started = false;
  #timer = null;
  #queue = Promise.resolve();
  #document = null;

  constructor({
    repository,
    settings,
    store,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    idFactory = randomUUID,
  } = {}) {
    super();
    if (!repository || !settings || !store) {
      throw new TypeError("FocusService requires repository, settings, and store");
    }
    if (
      typeof now !== "function" ||
      typeof setTimer !== "function" ||
      typeof clearTimer !== "function" ||
      typeof idFactory !== "function"
    ) {
      throw new TypeError("FocusService clock, timer, and id factory must be functions");
    }
    this.repository = repository;
    this.settings = settings;
    this.store = store;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.idFactory = idFactory;
  }

  get available() {
    return this.#started;
  }

  async start() {
    if (this.#started) return this.snapshot();
    const document = await this.repository.load();
    this.#document = document;
    const transition = this.#advanceExpired(this.now());
    if (transition.changed) this.#document = await this.repository.save(this.#document);
    this.#started = true;
    this.store.setRuntimeCapabilities(
      { deskAssistant: true },
      { source: "focus-service" },
    );
    this.#publish();
    this.#publishEvents(transition.events);
    this.#arm();
    return this.snapshot();
  }

  close() {
    this.#cancelTimer();
    this.#started = false;
    this.store.setRuntimeCapabilities(
      { deskAssistant: false },
      { source: "focus-service" },
    );
  }

  snapshot(now = this.now()) {
    this.#requireStarted();
    const cutoff = now - FOCUS_HISTORY_RETENTION_MS;
    const history = this.#document.history.filter((entry) => entry.completedAt >= cutoff);
    const today = this.dailyStatistics(now);
    return {
      ...this.#document.state,
      statistics: {
        minutes30Days: history.reduce((sum, entry) => sum + entry.focusMinutes, 0),
        rounds30Days: history.length,
        minutesToday: today.minutes,
        roundsToday: today.rounds,
      },
    };
  }

  dailyStatistics(now = this.now()) {
    this.#requireStarted();
    const { start, end } = localDayBounds(now);
    const history = this.#document.history.filter((entry) => (
      entry.completedAt >= start && entry.completedAt < end
    ));
    return {
      minutes: history.reduce((sum, entry) => sum + entry.focusMinutes, 0),
      rounds: history.length,
    };
  }

  async refresh() {
    return this.#enqueue(async () => {
      this.#requireStarted();
      const transition = this.#advanceExpired(this.now());
      if (transition.changed) {
        this.#document = await this.repository.save(this.#document);
        this.#publish();
        this.#publishEvents(transition.events);
      }
      this.#arm();
      return this.snapshot();
    });
  }

  startFocus(presetId, { commandId } = {}) {
    return this.execute("start", { presetId }, { commandId });
  }

  pause({ commandId } = {}) {
    return this.execute("pause", {}, { commandId });
  }

  resume({ commandId } = {}) {
    return this.execute("resume", {}, { commandId });
  }

  stopFocus({ commandId } = {}) {
    return this.execute("stop", {}, { commandId });
  }

  skip({ commandId } = {}) {
    return this.execute("skip", {}, { commandId });
  }

  execute(action, args = {}, { commandId } = {}) {
    return this.#enqueue(async () => {
      this.#requireStarted();
      if (!FOCUS_COMMAND_ACTIONS.includes(action)) throw new TypeError("专注动作无效");
      if (!validCommandId(commandId)) throw new TypeError("专注命令 ID 无效");

      const transition = this.#advanceExpired(this.now());
      if (transition.changed) {
        this.#document = await this.repository.save(this.#document);
        this.#publish();
        this.#publishEvents(transition.events);
      }

      const previousCommand = this.#document.commands.find((entry) => entry.id === commandId);
      if (previousCommand) {
        if (previousCommand.action !== action) {
          throw new FocusStateError("专注命令 ID 已用于其他动作");
        }
        this.#arm();
        return { ok: true, duplicate: true, focus: this.snapshot() };
      }

      const now = this.now();
      await this.#applyAction(action, args, now);
      this.#rememberCommand(commandId, action, now);
      this.#document = await this.repository.save(this.#document);
      this.#publish();
      this.#arm();
      return { ok: true, duplicate: false, focus: this.snapshot() };
    });
  }

  async #applyAction(action, args, now) {
    const state = this.#document.state;
    if (action === "start") {
      if (state.status !== "idle") throw new FocusStateError("已有专注计时正在进行");
      const loaded = await this.settings.load();
      const preset = loaded.assistant.focusPresets.find((item) => item.id === args.presetId);
      if (!preset) throw new TypeError("专注预设不存在");
      this.#document.state = activeState(state, {
        status: "focusing",
        presetId: preset.id,
        focusMinutes: preset.focusMinutes,
        restMinutes: preset.restMinutes,
        startedAt: now,
        endsAt: now + preset.focusMinutes * 60_000,
        reason: "started",
        updatedAt: now,
      });
      return;
    }

    if (action === "pause") {
      if (!["focusing", "resting"].includes(state.status)) {
        throw new FocusStateError("当前专注不能暂停");
      }
      const remainingMs = Math.max(1, state.endsAt - now);
      this.#document.state = activeState(state, {
        status: "paused",
        startedAt: state.startedAt,
        endsAt: null,
        remainingMs,
        pausedPhase: state.status,
        reason: "paused",
        updatedAt: now,
      });
      return;
    }

    if (action === "resume") {
      if (state.status !== "paused") throw new FocusStateError("当前专注没有暂停");
      this.#document.state = activeState(state, {
        status: state.pausedPhase,
        startedAt: now,
        endsAt: now + state.remainingMs,
        reason: "resumed",
        updatedAt: now,
      });
      return;
    }

    if (action === "stop") {
      if (state.status === "idle") throw new FocusStateError("当前没有可结束的专注");
      this.#document.state = createIdleFocusState({
        completedRounds: state.completedRounds,
        reason: "stopped",
        updatedAt: now,
      });
      return;
    }

    const phase = state.status === "paused" ? state.pausedPhase : state.status;
    if (!(["focusing", "resting"].includes(phase))) {
      throw new FocusStateError("当前没有可跳过的专注阶段");
    }
    if (phase === "focusing") {
      this.#document.state = activeState(state, {
        status: "resting",
        startedAt: now,
        endsAt: now + state.restMinutes * 60_000,
        reason: "focus-skipped",
        updatedAt: now,
      });
      return;
    }
    this.#document.state = createIdleFocusState({
      completedRounds: state.completedRounds,
      reason: "rest-skipped",
      updatedAt: now,
    });
  }

  #advanceExpired(now) {
    const events = [];
    let changed = false;
    while (
      ["focusing", "resting"].includes(this.#document.state.status) &&
      this.#document.state.endsAt <= now
    ) {
      const state = this.#document.state;
      const occurredAt = state.endsAt;
      changed = true;
      if (state.status === "focusing") {
        const historyId = this.idFactory();
        this.#document.history.push({
          id: historyId,
          presetId: state.presetId,
          focusMinutes: state.focusMinutes,
          completedAt: occurredAt,
        });
        this.#document.history = this.#document.history
          .filter((entry) => entry.completedAt >= now - FOCUS_HISTORY_RETENTION_MS)
          .slice(-MAX_HISTORY_ITEMS);
        this.#document.state = activeState({
          ...state,
          completedRounds: state.completedRounds + 1,
        }, {
          status: "resting",
          startedAt: occurredAt,
          endsAt: occurredAt + state.restMinutes * 60_000,
          reason: "focus-completed",
          updatedAt: occurredAt,
        });
        events.push({
          id: `focus:completed:${historyId}`,
          type: "focus.completed",
          subjectId: state.presetId,
          title: "专注完成",
          detail: `完成 ${state.focusMinutes} 分钟专注`,
          occurredAt,
          actions: ["dismiss", "start-focus"],
        });
        continue;
      }

      this.#document.state = createIdleFocusState({
        completedRounds: state.completedRounds,
        reason: "rest-completed",
        updatedAt: occurredAt,
      });
      events.push({
        id: `focus:rest-completed:${occurredAt}`,
        type: "focus.rest-completed",
        subjectId: state.presetId,
        title: "休息结束",
        detail: "可以开始下一轮专注了",
        occurredAt,
        actions: ["dismiss", "start-focus"],
        replaces: this.#document.history.length
          ? [`focus:completed:${this.#document.history.at(-1).id}`]
          : [],
      });
    }
    return { changed, events };
  }

  #rememberCommand(id, action, handledAt) {
    const cutoff = handledAt - FOCUS_COMMAND_RETENTION_MS;
    this.#document.commands = this.#document.commands
      .filter((entry) => entry.handledAt >= cutoff && entry.id !== id);
    this.#document.commands.push({ id, action, handledAt });
    this.#document.commands = this.#document.commands.slice(-MAX_COMMAND_ITEMS);
  }

  #publish() {
    this.store.setAssistant({ focus: this.snapshot() });
  }

  #publishEvents(events) {
    for (const event of events) {
      for (const eventId of event.replaces ?? []) this.store.dismissAssistantEvent(eventId);
      const { replaces: _replaces, ...publicEvent } = event;
      this.store.addAssistantEvent(publicEvent);
      this.emit("event", publicEvent);
    }
  }

  #arm() {
    this.#cancelTimer();
    const state = this.#document?.state;
    if (!this.#started || !["focusing", "resting"].includes(state?.status)) return;
    this.#timer = this.setTimer(() => {
      this.#timer = null;
      void this.refresh().catch((error) => this.emit("diagnostic", error.message));
    }, Math.max(0, state.endsAt - this.now()));
    this.#timer?.unref?.();
  }

  #cancelTimer() {
    if (this.#timer !== null) this.clearTimer(this.#timer);
    this.#timer = null;
  }

  #requireStarted() {
    if (!this.#started || !this.#document) throw new Error("专注服务不可用");
  }

  #enqueue(operation) {
    const queued = this.#queue.then(operation);
    this.#queue = queued.catch(() => {});
    return queued;
  }
}
