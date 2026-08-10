import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import {
  REMINDER_COMMAND_ACTIONS,
  REMINDER_COMMAND_RETENTION_MS,
  normalizeReminderText,
} from "./reminder-repository.js";

const ACTIVE_STATUSES = new Set(["pending", "fired"]);
const MAX_ACTIVE_REMINDERS = 200;
const MAX_COMMANDS = 512;
const MAX_FUTURE_MS = 365 * 24 * 60 * 60 * 1_000;
const SNOOZE_OPTIONS = new Set(["10m", "1h", "tomorrow"]);

export class ReminderStateError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReminderStateError";
    this.code = "REMINDER_STATE_CONFLICT";
  }
}

function validCommandId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._-]{7,127}$/.test(value);
}

function validReminderId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value);
}

function eventId(reminder) {
  return `reminder:due:${reminder.id}:${reminder.snoozeCount}`;
}

function tomorrowSameLocalTime(now) {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return tomorrow.getTime();
}

function localDayBounds(now) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start: start.getTime(), end: end.getTime() };
}

export class ReminderScheduler extends EventEmitter {
  #started = false;
  #timer = null;
  #queue = Promise.resolve();
  #document = null;

  constructor({
    repository,
    store,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    idFactory = randomUUID,
  } = {}) {
    super();
    if (!repository || !store) throw new TypeError("ReminderScheduler requires repository and store");
    if (
      typeof now !== "function" ||
      typeof setTimer !== "function" ||
      typeof clearTimer !== "function" ||
      typeof idFactory !== "function"
    ) {
      throw new TypeError("ReminderScheduler clock, timer, and id factory must be functions");
    }
    this.repository = repository;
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
    if (this.#started) return this.list();
    this.#document = await this.repository.load();
    const transition = this.#markDue(this.now());
    if (transition.changed) this.#document = await this.repository.save(this.#document);
    this.#started = true;
    this.store.setRuntimeCapabilities(
      { deskAssistant: true },
      { source: "reminder-scheduler" },
    );
    this.#publish();
    const announcedIds = new Set(transition.events.map((event) => event.id));
    this.#publishEvents(this.#document.reminders
      .filter((reminder) => reminder.status === "fired")
      .map((reminder) => this.#eventFor(reminder, announcedIds.has(eventId(reminder)))));
    this.#arm();
    return this.list();
  }

  close() {
    this.#cancelTimer();
    this.#started = false;
    this.store.setRuntimeCapabilities(
      { deskAssistant: false },
      { source: "reminder-scheduler" },
    );
  }

  list() {
    this.#requireStarted();
    return this.#document.reminders
      .filter((reminder) => ACTIVE_STATUSES.has(reminder.status))
      .sort((left, right) => left.dueAt - right.dueAt || left.createdAt - right.createdAt)
      .map((reminder) => ({ ...reminder }));
  }

  async refresh() {
    return this.#enqueue(async () => {
      this.#requireStarted();
      const transition = this.#markDue(this.now());
      if (transition.changed) {
        this.#document = await this.repository.save(this.#document);
        this.#publish();
        this.#publishEvents(transition.events);
      }
      this.#arm();
      return this.list();
    });
  }

  dailySummary(now = this.now()) {
    this.#requireStarted();
    const { start, end } = localDayBounds(now);
    const pending = this.#document.reminders
      .filter((reminder) => ACTIVE_STATUSES.has(reminder.status))
      .sort((left, right) => left.dueAt - right.dueAt || left.createdAt - right.createdAt);
    const completed = this.#document.reminders
      .filter((reminder) => (
        reminder.status === "completed" &&
        reminder.updatedAt >= start &&
        reminder.updatedAt < end
      ))
      .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
    return {
      pendingCount: pending.length,
      pending: pending.slice(0, 20).map((reminder) => ({
        id: reminder.id,
        text: reminder.text,
        dueAt: reminder.dueAt,
        status: reminder.status,
      })),
      completedCount: completed.length,
      completed: completed.slice(0, 20).map((reminder) => ({
        id: reminder.id,
        text: reminder.text,
        completedAt: reminder.updatedAt,
      })),
    };
  }

  create(text, dueAt, { commandId } = {}) {
    return this.execute("create", { text, dueAt }, { commandId });
  }

  complete(reminderId, { commandId } = {}) {
    return this.execute("complete", { reminderId }, { commandId });
  }

  snooze(reminderId, option, { commandId } = {}) {
    return this.execute("snooze", { reminderId, option }, { commandId });
  }

  dismiss(reminderId, { commandId } = {}) {
    return this.execute("dismiss", { reminderId }, { commandId });
  }

  execute(action, args = {}, { commandId } = {}) {
    return this.#enqueue(async () => {
      this.#requireStarted();
      if (!REMINDER_COMMAND_ACTIONS.includes(action)) throw new TypeError("提醒动作无效");
      if (!validCommandId(commandId)) throw new TypeError("提醒命令 ID 无效");

      const transition = this.#markDue(this.now());
      if (transition.changed) {
        this.#document = await this.repository.save(this.#document);
        this.#publish();
        this.#publishEvents(transition.events);
      }

      const previousCommand = this.#document.commands.find((command) => command.id === commandId);
      if (previousCommand) {
        if (previousCommand.action !== action) {
          throw new ReminderStateError("提醒命令 ID 已用于其他动作");
        }
        this.#arm();
        return {
          ok: true,
          duplicate: true,
          reminder: previousCommand.reminderId
            ? this.#publicReminder(previousCommand.reminderId)
            : null,
        };
      }

      const now = this.now();
      const result = this.#applyAction(action, args, now);
      this.#rememberCommand(commandId, action, result.reminderId, now);
      this.#document = await this.repository.save(this.#document);
      for (const dismissedEventId of result.dismissedEventIds) {
        this.store.dismissAssistantEvent(dismissedEventId);
      }
      this.#publish();
      this.#arm();
      return {
        ok: true,
        duplicate: false,
        reminder: this.#publicReminder(result.reminderId),
      };
    });
  }

  #applyAction(action, args, now) {
    if (action === "create") {
      const text = normalizeReminderText(args.text);
      if (!Number.isSafeInteger(args.dueAt) || args.dueAt <= now || args.dueAt > now + MAX_FUTURE_MS) {
        throw new RangeError("提醒时间必须在未来一年内");
      }
      if (this.#activeCount() >= MAX_ACTIVE_REMINDERS) {
        throw new ReminderStateError("未完成提醒已达到 200 条上限");
      }
      const reminder = {
        id: this.idFactory(),
        text,
        dueAt: args.dueAt,
        createdAt: now,
        status: "pending",
        lastAnnouncedAt: null,
        snoozeCount: 0,
        updatedAt: now,
      };
      if (!validReminderId(reminder.id)) throw new TypeError("提醒 ID 生成失败");
      this.#document.reminders.push(reminder);
      return { reminderId: reminder.id, dismissedEventIds: [] };
    }

    if (!validReminderId(args.reminderId)) throw new TypeError("提醒 ID 无效");
    const reminder = this.#document.reminders.find((candidate) => candidate.id === args.reminderId);
    if (!reminder || !ACTIVE_STATUSES.has(reminder.status)) {
      throw new ReminderStateError("提醒不存在或已经处理");
    }
    const dismissedEventIds = [eventId(reminder)];
    if (action === "complete" || action === "dismiss") {
      reminder.status = action === "complete" ? "completed" : "dismissed";
      reminder.updatedAt = now;
      return { reminderId: reminder.id, dismissedEventIds };
    }

    if (!SNOOZE_OPTIONS.has(args.option)) throw new TypeError("提醒推迟选项无效");
    if (reminder.snoozeCount >= 100) throw new ReminderStateError("提醒推迟次数已达上限");
    reminder.status = "pending";
    reminder.dueAt = args.option === "10m"
      ? now + 10 * 60_000
      : args.option === "1h"
        ? now + 60 * 60_000
        : tomorrowSameLocalTime(now);
    reminder.snoozeCount += 1;
    reminder.updatedAt = now;
    return { reminderId: reminder.id, dismissedEventIds };
  }

  #markDue(now) {
    const events = [];
    let changed = false;
    for (const reminder of this.#document.reminders) {
      if (reminder.status !== "pending" || reminder.dueAt > now) continue;
      reminder.status = "fired";
      reminder.lastAnnouncedAt = now;
      reminder.updatedAt = now;
      changed = true;
      events.push(this.#eventFor(reminder, true));
    }
    return { changed, events };
  }

  #eventFor(reminder, announce) {
    return {
      id: eventId(reminder),
      type: "reminder.due",
      subjectId: reminder.id,
      title: reminder.text,
      detail: "提醒时间到了",
      occurredAt: reminder.dueAt,
      actions: ["complete", "snooze-10", "snooze-60", "dismiss"],
      announce,
    };
  }

  #publishEvents(events) {
    for (const event of events) {
      const { announce, ...card } = event;
      this.store.addAssistantEvent(card);
      this.emit("event", { ...card, announce });
    }
  }

  #publicReminder(reminderId) {
    const reminder = this.#document.reminders.find((candidate) => candidate.id === reminderId);
    return reminder ? { ...reminder } : null;
  }

  #activeCount() {
    return this.#document.reminders.filter((reminder) => ACTIVE_STATUSES.has(reminder.status)).length;
  }

  #rememberCommand(id, action, reminderId, handledAt) {
    const cutoff = handledAt - REMINDER_COMMAND_RETENTION_MS;
    this.#document.commands = this.#document.commands
      .filter((command) => command.handledAt >= cutoff && command.id !== id);
    this.#document.commands.push({ id, action, reminderId, handledAt });
    this.#document.commands = this.#document.commands.slice(-MAX_COMMANDS);
  }

  #publish() {
    const pending = this.#document.reminders
      .filter((reminder) => reminder.status === "pending")
      .sort((left, right) => left.dueAt - right.dueAt || left.createdAt - right.createdAt);
    this.store.setAssistant({
      reminders: {
        pendingCount: this.#activeCount(),
        next: pending[0]
          ? { id: pending[0].id, text: pending[0].text, dueAt: pending[0].dueAt }
          : null,
      },
    });
  }

  #arm() {
    this.#cancelTimer();
    if (!this.#started) return;
    const next = this.#document.reminders
      .filter((reminder) => reminder.status === "pending")
      .sort((left, right) => left.dueAt - right.dueAt)[0];
    if (!next) return;
    this.#timer = this.setTimer(() => {
      this.#timer = null;
      void this.refresh().catch((error) => this.emit("diagnostic", error.message));
    }, Math.max(0, next.dueAt - this.now()));
    this.#timer?.unref?.();
  }

  #cancelTimer() {
    if (this.#timer !== null) this.clearTimer(this.#timer);
    this.#timer = null;
  }

  #requireStarted() {
    if (!this.#started || !this.#document) throw new Error("提醒服务不可用");
  }

  #enqueue(operation) {
    const queued = this.#queue.then(operation);
    this.#queue = queued.catch(() => {});
    return queued;
  }
}
