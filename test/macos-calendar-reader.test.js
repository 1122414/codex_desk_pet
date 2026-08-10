import test from "node:test";
import assert from "node:assert/strict";
import {
  CALENDAR_JXA_SCRIPT,
  MacosCalendarReader,
} from "../src/server/macos-calendar-reader.js";

const NOW = 1_800_000_000_000;

test("macOS calendar reader uses a fixed bounded JXA request and exposes only summary fields", async () => {
  let invocation = null;
  const rawEvents = Array.from({ length: 20 }, (_, index) => ({
    id: `calendar-event-${index}`,
    title: index === 0 ? "会".repeat(140) : `日程 ${index}`,
    startsAt: NOW + (index + 1) * 60_000,
    endsAt: NOW + (index + 31) * 60_000,
  }));
  const reader = new MacosCalendarReader({
    platform: "darwin",
    now: () => NOW,
    runProcess: async (executable, args) => {
      invocation = { executable, args };
      return {
        stdout: JSON.stringify({ version: 1, events: rawEvents, allDayCount: 24 }),
      };
    },
  });

  const result = await reader.read();
  assert.equal(invocation.executable, "/usr/bin/osascript");
  assert.deepEqual(invocation.args, [
    "-l",
    "JavaScript",
    "-e",
    CALENDAR_JXA_SCRIPT,
    String(NOW),
    String(NOW + 24 * 60 * 60_000),
  ]);
  assert.equal(result.status, "ready");
  assert.equal(result.events.length, 20);
  assert.equal(Array.from(result.events[0].title).length, 120);
  assert.equal(result.allDayCount, 20);
  assert.deepEqual(Object.keys(result.events[0]), ["id", "title", "startsAt", "endsAt"]);
  assert.equal("notes" in result.events[0], false);
  assert.equal("location" in result.events[0], false);
  assert.equal("attendees" in result.events[0], false);
});

test("calendar reader safely degrades outside macOS and when permission is denied", async () => {
  let called = false;
  const unavailable = new MacosCalendarReader({
    platform: "linux",
    now: () => NOW,
    runProcess: async () => { called = true; },
  });
  assert.equal((await unavailable.read()).status, "unavailable");
  assert.equal(called, false);

  const denied = new MacosCalendarReader({
    platform: "darwin",
    now: () => NOW,
    runProcess: async () => {
      const error = new Error("Not authorized to send Apple events to Calendar. (-1743)");
      error.stderr = "execution error: Not authorized (-1743)";
      throw error;
    },
  });
  const result = await denied.read();
  assert.equal(result.status, "denied");
  assert.deepEqual(result.events, []);
  assert.match(result.error, /Not authorized/);
});

test("calendar reader fails closed on malformed or over-broad process output", async () => {
  const reader = new MacosCalendarReader({
    platform: "darwin",
    now: () => NOW,
    runProcess: async () => ({
      stdout: JSON.stringify({
        version: 1,
        events: [{
          id: "event-1",
          title: "会议",
          startsAt: NOW + 60_000,
          endsAt: NOW + 120_000,
          notes: "不应读取",
        }],
        allDayCount: 0,
      }),
    }),
  });
  const result = await reader.read();
  assert.equal(result.status, "failed");
  assert.deepEqual(result.events, []);
});
