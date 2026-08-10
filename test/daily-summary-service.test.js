import test from "node:test";
import assert from "node:assert/strict";
import { DailySummaryService } from "../src/server/daily-summary-service.js";
import { DeskStore } from "../src/server/desk-store.js";

function localTime(hour) {
  return new Date(2026, 7, 10, hour, 30, 0, 0).getTime();
}

function harness(t, {
  now = localTime(9),
  enabled = true,
  calendar = null,
} = {}) {
  let currentNow = now;
  let timer = null;
  let readCount = 0;
  const nextEvent = {
    id: "calendar-event-1",
    title: "产品同步会",
    startsAt: now + 5 * 60_000,
    endsAt: now + 35 * 60_000,
  };
  const reader = {
    read: async () => {
      readCount += 1;
      return calendar ?? {
        status: "ready",
        events: [nextEvent],
        allDayCount: 2,
        error: null,
        updatedAt: currentNow,
      };
    },
  };
  const settings = {
    load: async () => ({
      assistant: {
        calendarEnabled: enabled,
      },
    }),
  };
  const store = new DeskStore({
    assistant: {
      calendarEnabled: enabled,
      focusPresets: [{
        id: "standard",
        label: "专注 25 分钟",
        focusMinutes: 25,
        restMinutes: 5,
      }],
    },
  });
  const focusService = {
    available: true,
    dailyStatistics: () => ({ minutes: 50, rounds: 2 }),
  };
  const reminderScheduler = {
    available: true,
    dailySummary: () => ({
      pendingCount: 1,
      pending: [{ id: "reminder-1", text: "拿快递", dueAt: now + 60_000, status: "pending" }],
      completedCount: 1,
      completed: [{ id: "reminder-2", text: "提交周报", completedAt: now - 60_000 }],
    }),
  };
  const service = new DailySummaryService({
    reader,
    settings,
    store,
    focusService,
    reminderScheduler,
    now: () => currentNow,
    setTimer: (callback, delay) => {
      timer = { callback, delay, unref() {} };
      return timer;
    },
    clearTimer: (candidate) => {
      if (candidate === timer) timer = null;
    },
  });
  t.after(() => service.close());
  return {
    service,
    store,
    nextEvent,
    readCount: () => readCount,
    timer: () => timer,
    setNow: (value) => { currentNow = value; },
  };
}

test("daily summary publishes one upcoming card and a dismissed event stays dismissed across polling", async (t) => {
  const testbed = harness(t);
  const events = [];
  testbed.service.on("event", (event) => events.push(event));
  await testbed.service.start();

  let snapshot = testbed.store.snapshot();
  assert.equal(snapshot.assistant.calendar.status, "ready");
  assert.equal(snapshot.assistant.calendar.nextEvent.title, "产品同步会");
  assert.equal(snapshot.assistant.calendar.allDayCount, 2);
  assert.equal(snapshot.assistant.event.type, "calendar.upcoming");
  assert.equal(events.length, 1);
  assert.ok(testbed.timer().delay <= 60_000);

  const eventId = snapshot.assistant.event.id;
  assert.equal(testbed.store.dismissAssistantEvent(eventId), true);
  await testbed.service.refresh();
  snapshot = testbed.store.snapshot();
  assert.equal(snapshot.assistant.event, null);
  assert.equal(events.length, 1);
});

test("an upcoming calendar card is cleared when its event begins", async (t) => {
  const testbed = harness(t);
  await testbed.service.start();
  assert.equal(testbed.store.snapshot().assistant.event.type, "calendar.upcoming");
  testbed.setNow(testbed.nextEvent.startsAt);
  await testbed.service.refresh();
  assert.equal(testbed.store.snapshot().assistant.event, null);
});

test("morning and evening summaries combine only local calendar, focus, and reminder state", async (t) => {
  const morning = harness(t, { now: localTime(9) });
  await morning.service.start();
  const morningSummary = await morning.service.summary("morning");
  assert.equal(morningSummary.period, "morning");
  assert.equal(morningSummary.calendar.nextEvent.title, "产品同步会");
  assert.equal(morningSummary.focus.roundsToday, 2);
  assert.equal(morningSummary.reminders.pendingCount, 1);
  assert.equal(morningSummary.suggestedFocusPreset.id, "standard");
  assert.equal("completedToday" in morningSummary.reminders, false);

  const evening = harness(t, { now: localTime(18) });
  await evening.service.start();
  const eveningSummary = await evening.service.summary("auto");
  assert.equal(eveningSummary.period, "evening");
  assert.equal(eveningSummary.focus.minutesToday, 50);
  assert.equal(eveningSummary.reminders.completedTodayCount, 1);
  assert.equal(eveningSummary.reminders.completedToday[0].text, "提交周报");
  await assert.rejects(() => evening.service.summary("weekend"), /时段无效/);
});

test("calendar permission failures do not block reminders, focus, or daily summaries", async (t) => {
  const testbed = harness(t, {
    calendar: {
      status: "denied",
      events: [],
      allDayCount: 0,
      error: "日历权限未授权",
      updatedAt: localTime(9),
    },
  });
  await testbed.service.start();
  const snapshot = testbed.store.snapshot();
  assert.equal(snapshot.assistant.calendar.status, "denied");
  assert.equal(snapshot.assistant.calendar.nextEvent, null);
  const summary = await testbed.service.summary("morning");
  assert.equal(summary.calendar.status, "denied");
  assert.equal(summary.focus.roundsToday, 2);
  assert.equal(summary.reminders.pendingCount, 1);
});

test("disabled calendar never invokes the macOS reader", async (t) => {
  const testbed = harness(t, { enabled: false });
  await testbed.service.start();
  assert.equal(testbed.readCount(), 0);
  assert.equal(testbed.store.snapshot().assistant.calendar.status, "disabled");
});
