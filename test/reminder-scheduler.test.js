import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DeskStore } from "../src/server/desk-store.js";
import { ReminderRepository } from "../src/server/reminder-repository.js";
import { ReminderScheduler, ReminderStateError } from "../src/server/reminder-scheduler.js";

async function harness(t, { filePath = null, initialNow = 1_800_000_000_000 } = {}) {
  const root = filePath ? null : await mkdtemp(path.join(os.tmpdir(), "codex-desk-reminder-scheduler-"));
  let now = initialNow;
  let timer = null;
  let nextId = 1;
  const repositoryPath = filePath ?? path.join(root, "reminders.json");
  const repository = new ReminderRepository(repositoryPath, { now: () => now });
  const store = new DeskStore();
  const scheduler = new ReminderScheduler({
    repository,
    store,
    now: () => now,
    setTimer: (callback, delay) => {
      timer = { callback, delay };
      return timer;
    },
    clearTimer: (candidate) => {
      if (timer === candidate) timer = null;
    },
    idFactory: () => `reminder-${String(nextId++).padStart(4, "0")}`,
  });
  t.after(() => scheduler.close());
  return {
    repository,
    repositoryPath,
    scheduler,
    store,
    now: () => now,
    setNow: (value) => { now = value; },
    timer: () => timer,
  };
}

test("reminder scheduler creates, fires, snoozes, completes, and deduplicates", async (t) => {
  const testbed = await harness(t);
  const events = [];
  testbed.scheduler.on("event", (event) => events.push(event));
  await testbed.scheduler.start();
  const dueAt = testbed.now() + 10 * 60_000;
  const created = await testbed.scheduler.create("拿快递", dueAt, {
    commandId: "reminder-create-0001",
  });
  assert.equal(created.reminder.status, "pending");
  assert.equal(testbed.timer().delay, 10 * 60_000);
  assert.equal(testbed.store.snapshot().assistant.reminders.pendingCount, 1);

  testbed.setNow(dueAt);
  await testbed.scheduler.refresh();
  assert.equal(testbed.scheduler.list()[0].status, "fired");
  assert.equal(events.at(-1).announce, true);
  const firstEventId = testbed.store.snapshot().assistant.event.id;
  assert.match(firstEventId, /:0$/);
  assert.equal(
    testbed.store.snapshot().assistant.event.subjectId,
    created.reminder.id,
  );

  const snoozed = await testbed.scheduler.snooze(created.reminder.id, "10m", {
    commandId: "reminder-snooze-0001",
  });
  assert.equal(snoozed.reminder.snoozeCount, 1);
  assert.equal(testbed.store.snapshot().assistant.event, null);
  testbed.setNow(snoozed.reminder.dueAt);
  await testbed.scheduler.refresh();
  assert.match(testbed.store.snapshot().assistant.event.id, /:1$/);
  assert.notEqual(testbed.store.snapshot().assistant.event.id, firstEventId);

  const completed = await testbed.scheduler.complete(created.reminder.id, {
    commandId: "reminder-complete-0001",
  });
  assert.equal(completed.reminder.status, "completed");
  assert.equal(testbed.scheduler.list().length, 0);
  assert.deepEqual(testbed.scheduler.dailySummary(), {
    pendingCount: 0,
    pending: [],
    completedCount: 1,
    completed: [{
      id: created.reminder.id,
      text: "拿快递",
      completedAt: testbed.now(),
    }],
  });
  assert.equal(testbed.store.snapshot().assistant.event, null);
  const duplicate = await testbed.scheduler.complete(created.reminder.id, {
    commandId: "reminder-complete-0001",
  });
  assert.equal(duplicate.duplicate, true);
  await assert.rejects(
    () => testbed.scheduler.dismiss(created.reminder.id, {
      commandId: "reminder-complete-0001",
    }),
    /其他动作/,
  );
});

test("reminder scheduler recovers overdue cards and does not repeat announcements", async (t) => {
  const first = await harness(t);
  await first.scheduler.start();
  const created = await first.scheduler.create("关烤箱", first.now() + 60_000, {
    commandId: "reminder-recovery-create-0001",
  });
  first.scheduler.close();
  first.setNow(created.reminder.dueAt + 5 * 60_000);

  const recovered = await harness(t, {
    filePath: first.repositoryPath,
    initialNow: first.now(),
  });
  const recoveredEvents = [];
  recovered.scheduler.on("event", (event) => recoveredEvents.push(event));
  await recovered.scheduler.start();
  assert.equal(recovered.scheduler.list()[0].status, "fired");
  assert.equal(recoveredEvents.length, 1);
  assert.equal(recoveredEvents[0].announce, true);
  const announcedAt = recovered.scheduler.list()[0].lastAnnouncedAt;
  recovered.scheduler.close();

  const restarted = await harness(t, {
    filePath: first.repositoryPath,
    initialNow: first.now() + 60_000,
  });
  const restartedEvents = [];
  restarted.scheduler.on("event", (event) => restartedEvents.push(event));
  await restarted.scheduler.start();
  assert.equal(restartedEvents.length, 1);
  assert.equal(restartedEvents[0].announce, false);
  assert.equal(restarted.scheduler.list()[0].lastAnnouncedAt, announcedAt);
  assert.equal(restarted.store.snapshot().assistant.event.type, "reminder.due");
});

test("reminder scheduler supports one-hour, tomorrow, and dismissal paths", async (t) => {
  const testbed = await harness(t);
  await testbed.scheduler.start();
  const created = await testbed.scheduler.create("继续排查 USB", testbed.now() + 1_000, {
    commandId: "reminder-options-create-0001",
  });
  testbed.setNow(created.reminder.dueAt);
  await testbed.scheduler.refresh();
  const oneHour = await testbed.scheduler.snooze(created.reminder.id, "1h", {
    commandId: "reminder-options-hour-0001",
  });
  assert.equal(oneHour.reminder.dueAt, testbed.now() + 60 * 60_000);
  testbed.setNow(oneHour.reminder.dueAt);
  await testbed.scheduler.refresh();
  const tomorrow = await testbed.scheduler.snooze(created.reminder.id, "tomorrow", {
    commandId: "reminder-options-tomorrow-0001",
  });
  assert.ok(tomorrow.reminder.dueAt > testbed.now() + 23 * 60 * 60_000);
  const dismissed = await testbed.scheduler.dismiss(created.reminder.id, {
    commandId: "reminder-options-dismiss-0001",
  });
  assert.equal(dismissed.reminder.status, "dismissed");
  await assert.rejects(
    () => testbed.scheduler.snooze(created.reminder.id, "10m", {
      commandId: "reminder-options-late-0001",
    }),
    ReminderStateError,
  );
});
