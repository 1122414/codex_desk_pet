import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const DEFAULT_REFRESH_MS = 60_000;
const UPCOMING_NOTICE_MS = 10 * 60_000;
const VALID_CALENDAR_STATUSES = new Set(["unavailable", "denied", "ready", "failed"]);

function localDateKey(now) {
  const date = new Date(now);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function calendarEventId(event) {
  const digest = createHash("sha256")
    .update(`${event.id}\u0000${event.startsAt}`)
    .digest("hex")
    .slice(0, 24);
  return `calendar:upcoming:${digest}`;
}

export class DailySummaryService extends EventEmitter {
  #started = false;
  #timer = null;
  #queue = Promise.resolve();
  #calendar = {
    status: "disabled",
    events: [],
    allDayCount: 0,
    error: null,
    updatedAt: null,
  };
  #activeCalendarCardId = null;

  constructor({
    reader,
    settings,
    store,
    focusService = null,
    reminderScheduler = null,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    refreshIntervalMs = DEFAULT_REFRESH_MS,
  } = {}) {
    super();
    if (!reader || !settings || !store) {
      throw new TypeError("DailySummaryService requires reader, settings, and store");
    }
    if (
      typeof now !== "function" ||
      typeof setTimer !== "function" ||
      typeof clearTimer !== "function" ||
      !Number.isSafeInteger(refreshIntervalMs) ||
      refreshIntervalMs < 1_000 ||
      refreshIntervalMs > 60 * 60_000
    ) {
      throw new TypeError("DailySummaryService timing options are invalid");
    }
    this.reader = reader;
    this.settings = settings;
    this.store = store;
    this.focusService = focusService;
    this.reminderScheduler = reminderScheduler;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.refreshIntervalMs = refreshIntervalMs;
  }

  get available() {
    return this.#started;
  }

  async start() {
    if (this.#started) return this.snapshot();
    this.#started = true;
    try {
      await this.refresh();
      return this.snapshot();
    } catch (error) {
      this.#started = false;
      throw error;
    }
  }

  close() {
    this.#cancelTimer();
    this.#started = false;
  }

  snapshot() {
    return {
      ...this.#calendar,
      events: this.#calendar.events.map((event) => ({ ...event })),
      nextEvent: this.#calendar.events[0] ? { ...this.#calendar.events[0] } : null,
    };
  }

  refreshSettings() {
    return this.refresh();
  }

  refresh() {
    return this.#enqueue(async () => {
      this.#requireStarted();
      const loaded = await this.settings.load();
      const now = this.now();
      if (!loaded.assistant.calendarEnabled) {
        this.#calendar = {
          status: "disabled",
          events: [],
          allDayCount: 0,
          error: null,
          updatedAt: now,
        };
        this.#dismissPreviousCard();
        this.#publish();
        this.#arm();
        return this.snapshot();
      }

      const calendar = await this.reader.read();
      if (!VALID_CALENDAR_STATUSES.has(calendar.status)) {
        throw new TypeError("日历服务状态无效");
      }
      this.#calendar = {
        status: calendar.status,
        events: calendar.status === "ready" ? calendar.events.map((event) => ({ ...event })) : [],
        allDayCount: calendar.status === "ready" ? calendar.allDayCount : 0,
        error: calendar.error ?? null,
        updatedAt: calendar.updatedAt ?? now,
      };
      this.#publish();
      this.#publishUpcoming(now);
      this.#arm();
      return this.snapshot();
    });
  }

  async summary(period = "auto") {
    this.#requireStarted();
    if (!new Set(["auto", "morning", "evening"]).has(period)) {
      throw new TypeError("每日概览时段无效");
    }
    await this.refresh();
    const now = this.now();
    const resolvedPeriod = period === "auto"
      ? new Date(now).getHours() < 17 ? "morning" : "evening"
      : period;
    const focus = this.focusService?.available
      ? this.focusService.dailyStatistics(now)
      : { minutes: 0, rounds: 0 };
    const reminders = this.reminderScheduler?.available
      ? this.reminderScheduler.dailySummary(now)
      : { pendingCount: 0, pending: [], completedCount: 0, completed: [] };
    const assistant = this.store.snapshot(now).assistant;
    const base = {
      period: resolvedPeriod,
      generatedAt: now,
      date: localDateKey(now),
      localTime: {
        hour: new Date(now).getHours(),
        minute: new Date(now).getMinutes(),
        utcOffsetMinutes: -new Date(now).getTimezoneOffset(),
      },
      calendar: {
        status: this.#calendar.status,
        nextEvent: this.#calendar.events[0] ? { ...this.#calendar.events[0] } : null,
        allDayCount: this.#calendar.allDayCount,
      },
      focus: {
        status: assistant.focus.status,
        minutesToday: focus.minutes,
        roundsToday: focus.rounds,
      },
      reminders: {
        pendingCount: reminders.pendingCount,
        pending: reminders.pending.map((reminder) => ({ ...reminder })),
      },
    };
    if (resolvedPeriod === "morning") {
      return {
        ...base,
        suggestedFocusPreset: assistant.focusPresets[0] ? { ...assistant.focusPresets[0] } : null,
      };
    }
    return {
      ...base,
      reminders: {
        ...base.reminders,
        completedTodayCount: reminders.completedCount,
        completedToday: reminders.completed.map((reminder) => ({ ...reminder })),
      },
    };
  }

  #publish() {
    const nextEvent = this.#calendar.events[0] ?? null;
    this.store.setAssistant({
      calendar: {
        enabled: this.#calendar.status !== "disabled",
        status: this.#calendar.status,
        nextEvent,
        allDayCount: this.#calendar.allDayCount,
        error: this.#calendar.error,
        updatedAt: this.#calendar.updatedAt,
      },
    });
  }

  #publishUpcoming(now) {
    const nextEvent = this.#calendar.events[0] ?? null;
    const nextCardId = nextEvent ? calendarEventId(nextEvent) : null;
    if (
      !nextEvent ||
      nextEvent.startsAt <= now ||
      nextEvent.startsAt - now > UPCOMING_NOTICE_MS
    ) {
      this.#dismissPreviousCard();
      return;
    }
    if (this.#activeCalendarCardId && this.#activeCalendarCardId !== nextCardId) {
      this.store.dismissAssistantEvent(this.#activeCalendarCardId);
    }
    this.#activeCalendarCardId = nextCardId;
    const added = this.store.addAssistantEvent({
      id: nextCardId,
      type: "calendar.upcoming",
      title: nextEvent.title,
      detail: "日程将在 10 分钟内开始",
      occurredAt: nextEvent.startsAt - UPCOMING_NOTICE_MS,
      actions: ["dismiss"],
    });
    if (added) {
      this.emit("event", {
        id: nextCardId,
        calendarEventId: nextEvent.id,
        startsAt: nextEvent.startsAt,
      });
    }
  }

  #dismissPreviousCard(preserveId = null) {
    if (this.#activeCalendarCardId && this.#activeCalendarCardId !== preserveId) {
      this.store.dismissAssistantEvent(this.#activeCalendarCardId);
      this.#activeCalendarCardId = null;
    }
  }

  #arm() {
    this.#cancelTimer();
    if (!this.#started) return;
    const now = this.now();
    const nextEvent = this.#calendar.events[0] ?? null;
    const noticeDelay = nextEvent ? nextEvent.startsAt - UPCOMING_NOTICE_MS - now : Infinity;
    const delay = Math.max(1, Math.min(
      this.refreshIntervalMs,
      noticeDelay > 0 ? noticeDelay : this.refreshIntervalMs,
    ));
    this.#timer = this.setTimer(() => {
      this.#timer = null;
      void this.refresh().catch((error) => this.emit("diagnostic", error.message));
    }, delay);
    this.#timer.unref?.();
  }

  #cancelTimer() {
    if (this.#timer !== null) this.clearTimer(this.#timer);
    this.#timer = null;
  }

  #enqueue(operation) {
    const queued = this.#queue.then(operation, operation);
    this.#queue = queued.catch(() => {});
    return queued;
  }

  #requireStarted() {
    if (!this.#started) throw new Error("每日概览服务尚未启动");
  }
}
