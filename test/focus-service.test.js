import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DeskStore } from "../src/server/desk-store.js";
import {
  FocusRepository,
  createDefaultFocusDocument,
} from "../src/server/focus-repository.js";
import { FocusService, FocusStateError } from "../src/server/focus-service.js";

function settings() {
  return {
    load: async () => ({
      assistant: {
        focusPresets: [
          { id: "standard", label: "专注 25 分钟", focusMinutes: 25, restMinutes: 5 },
          { id: "short", label: "专注 5 分钟", focusMinutes: 5, restMinutes: 1 },
        ],
      },
    }),
  };
}

async function harness(t, { initialNow = 1_800_000_000_000, filePath = null } = {}) {
  const root = filePath ? null : await mkdtemp(path.join(os.tmpdir(), "codex-desk-focus-service-"));
  let now = initialNow;
  let timer = null;
  let nextId = 1;
  const repositoryPath = filePath ?? path.join(root, "focus.json");
  const repository = new FocusRepository(repositoryPath, { now: () => now });
  const store = new DeskStore();
  const service = new FocusService({
    repository,
    settings: settings(),
    store,
    now: () => now,
    setTimer: (callback, delay) => {
      timer = { callback, delay };
      return timer;
    },
    clearTimer: (candidate) => {
      if (timer === candidate) timer = null;
    },
    idFactory: () => `history-${String(nextId++).padStart(4, "0")}`,
  });
  t.after(() => service.close());
  return {
    repository,
    repositoryPath,
    service,
    store,
    now: () => now,
    setNow: (value) => { now = value; },
    timer: () => timer,
  };
}

test("focus service covers start, pause, resume, skip, and stop transitions", async (t) => {
  const testbed = await harness(t);
  await testbed.service.start();
  assert.equal(testbed.store.snapshot().capabilities.deskAssistant, true);

  await testbed.service.startFocus("standard", { commandId: "focus-start-0001" });
  let focus = testbed.service.snapshot();
  assert.equal(focus.status, "focusing");
  assert.equal(focus.endsAt - focus.startedAt, 25 * 60_000);
  assert.equal(testbed.timer().delay, 25 * 60_000);

  testbed.setNow(testbed.now() + 5 * 60_000);
  await testbed.service.pause({ commandId: "focus-pause-0001" });
  focus = testbed.service.snapshot();
  assert.equal(focus.status, "paused");
  assert.equal(focus.pausedPhase, "focusing");
  assert.equal(focus.remainingMs, 20 * 60_000);
  assert.equal(testbed.timer(), null);

  testbed.setNow(testbed.now() + 60 * 60_000);
  await testbed.service.resume({ commandId: "focus-resume-0001" });
  assert.equal(testbed.service.snapshot().endsAt, testbed.now() + 20 * 60_000);
  await testbed.service.skip({ commandId: "focus-skip-0001" });
  assert.equal(testbed.service.snapshot().status, "resting");
  await testbed.service.pause({ commandId: "focus-pause-0002" });
  assert.equal(testbed.service.snapshot().pausedPhase, "resting");
  await testbed.service.resume({ commandId: "focus-resume-0002" });
  await testbed.service.skip({ commandId: "focus-skip-0002" });
  assert.equal(testbed.service.snapshot().status, "idle");

  await testbed.service.startFocus("short", { commandId: "focus-start-0002" });
  await testbed.service.stopFocus({ commandId: "focus-stop-0001" });
  assert.equal(testbed.service.snapshot().status, "idle");
  await assert.rejects(
    () => testbed.service.pause({ commandId: "focus-pause-0003" }),
    FocusStateError,
  );
});

test("focus completion is persisted once, emits prioritized cards, and deduplicates commands", async (t) => {
  const testbed = await harness(t);
  await testbed.service.start();
  await testbed.service.startFocus("short", { commandId: "focus-start-dedupe-0001" });
  const focusEndsAt = testbed.service.snapshot().endsAt;

  testbed.setNow(focusEndsAt);
  await testbed.service.refresh();
  assert.equal(testbed.service.snapshot().status, "resting");
  assert.deepEqual(testbed.service.snapshot().statistics, {
    minutes30Days: 5,
    rounds30Days: 1,
    minutesToday: 5,
    roundsToday: 1,
  });
  assert.equal(testbed.store.snapshot().assistant.event.type, "focus.completed");
  assert.equal(testbed.store.snapshot().assistant.event.subjectId, "short");
  await testbed.service.refresh();
  assert.equal((await testbed.repository.load()).history.length, 1);

  testbed.setNow(testbed.service.snapshot().endsAt);
  await testbed.service.refresh();
  assert.equal(testbed.service.snapshot().status, "idle");
  assert.equal(testbed.store.snapshot().assistant.event.type, "focus.rest-completed");
  assert.equal(testbed.store.snapshot().assistant.event.subjectId, "short");
  testbed.store.dismissAssistantEvent(testbed.store.snapshot().assistant.event.id);
  assert.equal(testbed.store.snapshot().assistant.event, null);

  const duplicate = await testbed.service.startFocus("short", {
    commandId: "focus-start-dedupe-0001",
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(testbed.service.snapshot().status, "idle");
  await assert.rejects(
    () => testbed.service.pause({ commandId: "focus-start-dedupe-0001" }),
    /已用于其他动作/,
  );
});

test("focus service recovers expired phases without resetting the wall-clock deadline", async (t) => {
  const testbed = await harness(t);
  const document = createDefaultFocusDocument();
  document.state = {
    status: "focusing",
    presetId: "short",
    focusMinutes: 5,
    restMinutes: 1,
    startedAt: testbed.now() - 10 * 60_000,
    endsAt: testbed.now() - 5 * 60_000,
    remainingMs: null,
    pausedPhase: null,
    completedRounds: 0,
    reason: "started",
    updatedAt: testbed.now() - 10 * 60_000,
  };
  await testbed.repository.save(document);
  await testbed.service.start();

  assert.equal(testbed.service.snapshot().status, "idle");
  assert.equal(testbed.service.snapshot().completedRounds, 1);
  assert.deepEqual(testbed.service.snapshot().statistics, {
    minutes30Days: 5,
    rounds30Days: 1,
    minutesToday: 5,
    roundsToday: 1,
  });
  assert.equal((await testbed.repository.load()).history.length, 1);
  assert.equal(testbed.store.snapshot().assistant.event.type, "focus.rest-completed");

  const second = await harness(t, {
    initialNow: testbed.now(),
    filePath: testbed.repositoryPath,
  });
  await second.service.start();
  assert.equal(second.service.snapshot().completedRounds, 1);
  assert.equal((await second.repository.load()).history.length, 1);
  assert.equal(second.store.snapshot().assistant.event, null);
});

test("focus statistics use an epoch-based rolling window independent of local timezone", async (t) => {
  const testbed = await harness(t);
  await testbed.service.start();
  await testbed.service.startFocus("short", { commandId: "focus-timezone-start-0001" });
  testbed.setNow(testbed.service.snapshot().endsAt);
  await testbed.service.refresh();
  const previousTimezone = process.env.TZ;
  t.after(() => {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  });

  process.env.TZ = "Pacific/Honolulu";
  const honolulu = testbed.service.snapshot().statistics;
  process.env.TZ = "Asia/Shanghai";
  const shanghai = testbed.service.snapshot().statistics;
  assert.deepEqual(
    { minutes30Days: shanghai.minutes30Days, rounds30Days: shanghai.rounds30Days },
    { minutes30Days: honolulu.minutes30Days, rounds30Days: honolulu.rounds30Days },
  );
});
