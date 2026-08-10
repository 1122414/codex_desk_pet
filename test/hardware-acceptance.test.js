import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeHardwareAcceptance,
  createHardwareAcceptanceRecord,
  mergeHardwareAcceptanceEvents,
  normalizeHardwareAcceptanceSample,
} from "../src/shared/hardware-acceptance.js";

const startedAt = 2_000_000_000_000;

function sample(occurredAt, {
  connected = true,
  rssBytes = 80 * 1024 * 1024,
  uptimeSeconds = 1_000,
  focusStatus = "focusing",
  focusReason = "started",
  completedRounds = 0,
  calendarStatus = "ready",
  eventType = "codex.needs-input",
  reminders = [{
    id: "reminder-acceptance",
    status: "pending",
    dueAt: startedAt + 60_000,
    snoozeCount: 0,
  }],
  sceneExecutions = [],
} = {}) {
  return normalizeHardwareAcceptanceSample({
    occurredAt,
    snapshot: {
      care: { status: "idle", conversationId: "care-thread-1" },
      voice: { status: "idle" },
      vision: { status: "idle" },
      capabilities: { deskAssistant: true },
      assistant: {
        focus: {
          status: focusStatus,
          presetId: focusStatus === "idle" ? null : "standard",
          completedRounds,
          reason: focusReason,
        },
        calendar: {
          status: calendarStatus,
          nextEvent: calendarStatus === "ready"
            ? { startsAt: startedAt + 10 * 60_000 }
            : null,
        },
        event: { type: eventType, occurredAt },
      },
      telemetry: {
        deviceId: "tab5-acceptance",
        batteryPercent: 75,
        charging: true,
        wifiRssi: -58,
        temperatureC: 43.2,
        transport: "wifi",
      },
    },
    diagnostics: {
      bridgeVersion: "0.5.0",
      target: {
        boardId: "m5stack-tab5-k145",
        protocolVersion: 5,
        minimumFirmwareVersion: "0.3.0",
      },
      codex: { connected: true },
      runtime: {
        uptimeSeconds,
        memory: { rssBytes, heapUsedBytes: 20 * 1024 * 1024 },
      },
    },
    devices: [{
      deviceId: "tab5-acceptance",
      connected,
      transports: connected ? ["wifi"] : [],
      primaryTransport: connected ? "wifi" : null,
      protocolVersion: connected ? 5 : null,
      deviceInfo: {
        boardId: "m5stack-tab5-k145",
        firmwareVersion: "0.5.0",
      },
      compatibility: { compatible: true },
    }],
    reminders,
    sceneExecutions,
    deviceId: "tab5-acceptance",
  });
}

function completedEvent(id, type, offset, extra = {}) {
  return {
    version: 1,
    id,
    type,
    occurredAt: startedAt + offset,
    deviceId: "tab5-acceptance",
    conversationId: "care-thread-1",
    summary: type,
    data: null,
    ...extra,
  };
}

test("hardware acceptance proves the complete physical evidence contract", () => {
  const record = createHardwareAcceptanceRecord({
    startedAt,
    durationHours: 2 / 60,
    sampleIntervalSeconds: 60,
    deviceId: "tab5-acceptance",
  });
  record.samples.push(
    sample(startedAt),
    sample(startedAt + 30_000, {
      connected: false,
      uptimeSeconds: 1_030,
      focusStatus: "paused",
      focusReason: "paused",
      eventType: "codex.completed",
      reminders: [{
        id: "reminder-acceptance",
        status: "fired",
        dueAt: startedAt + 30_000,
        snoozeCount: 0,
      }],
    }),
    sample(startedAt + 60_000, {
      uptimeSeconds: 10,
      focusStatus: "paused",
      focusReason: "paused",
      calendarStatus: "denied",
      eventType: "codex.blocked",
      reminders: [{
        id: "reminder-acceptance",
        status: "pending",
        dueAt: startedAt + 10 * 60_000,
        snoozeCount: 1,
      }],
      sceneExecutions: [{
        id: "scene-acceptance",
        sceneId: "start-work",
        status: "succeeded",
        startedAt: startedAt + 50_000,
        finishedAt: startedAt + 51_000,
        steps: [
          { type: "open_app" },
          { type: "set_macos_volume" },
          { type: "start_focus" },
        ],
      }],
    }),
    sample(startedAt + 90_000, {
      uptimeSeconds: 40,
      focusStatus: "focusing",
      focusReason: "resumed",
      calendarStatus: "denied",
      eventType: "codex.blocked",
      reminders: [{
        id: "reminder-acceptance",
        status: "pending",
        dueAt: startedAt + 10 * 60_000,
        snoozeCount: 1,
      }],
    }),
    sample(startedAt + 120_000, {
      rssBytes: 82 * 1024 * 1024,
      uptimeSeconds: 70,
      focusStatus: "idle",
      focusReason: "stopped",
      calendarStatus: "denied",
      eventType: "codex.blocked",
      reminders: [],
    }),
  );
  const events = [
    completedEvent("scheduled", "observation.requested", 1_000, {
      summary: "scheduled",
      data: { reason: "scheduled", transport: "wifi" },
    }),
    completedEvent("observed", "observation.completed", 2_000),
    completedEvent("disconnect", "device.disconnected", 50_000, {
      data: { transport: "wifi" },
    }),
    completedEvent("reconnect", "device.connected", 70_000, {
      data: { transport: "wifi" },
    }),
  ];
  for (let round = 0; round < 5; round += 1) {
    events.push(
      completedEvent(`user-${round}`, "conversation.user_reply", 3_000 + round * 2_000),
      completedEvent(`assistant-${round}`, "conversation.assistant_reply", 4_000 + round * 2_000),
    );
  }
  const actions = [
    "set_tab5_brightness",
    "set_tab5_volume",
    "set_macos_volume",
    "open_app",
    "capture_now",
    "schedule_follow_up",
  ];
  actions.forEach((name, index) => {
    events.push(
      completedEvent(`action-request-${index}`, "action.requested", 20_000 + index * 2_000, {
        summary: name,
        data: { name, arguments: {} },
      }),
      completedEvent(`action-complete-${index}`, "action.completed", 21_000 + index * 2_000, {
        summary: `${name} 完成`,
        data: { action: name, ok: true },
      }),
    );
  });
  mergeHardwareAcceptanceEvents(record, events);

  const report = analyzeHardwareAcceptance(record, {
    requiredDurationMs: 120_000,
  });
  assert.equal(report.passed, true);
  assert.equal(report.checks.fiveRoundConversation.ok, true);
  assert.equal(report.checks.focusRestartRecovery.ok, true);
  assert.equal(report.checks.reminderLifecycle.ok, true);
  assert.equal(report.checks.codexEventCards.ok, true);
  assert.equal(report.checks.wifiReconnect.ok, true);
  assert.equal(report.checks.temperatureRecorded.evidence.maximumC, 43.2);
});

test("hardware acceptance rejects duplicate actions and incomplete evidence", () => {
  const record = createHardwareAcceptanceRecord({
    startedAt,
    durationHours: 1,
    sampleIntervalSeconds: 60,
    requireWifiReconnect: false,
  });
  record.samples.push(sample(startedAt), sample(startedAt + 60_000));
  mergeHardwareAcceptanceEvents(record, [
    completedEvent("duplicate-1", "action.requested", 1_000, {
      summary: "open_app",
      data: { name: "open_app", arguments: { presetId: "music" } },
    }),
    completedEvent("duplicate-2", "action.requested", 2_000, {
      summary: "open_app",
      data: { name: "open_app", arguments: { presetId: "music" } },
    }),
    completedEvent("unrecovered-camera", "observation.failed", 3_000, {
      summary: "摄像头中断",
    }),
  ]);

  const report = analyzeHardwareAcceptance(record);
  assert.equal(report.passed, false);
  assert.equal(report.checks.noDuplicateActions.ok, false);
  assert.equal(report.checks.duration.ok, false);
  assert.equal(report.checks.fiveRoundConversation.ok, false);
  assert.equal(report.checks.recoveredFinalState.ok, false);
});

test("hardware event merging is idempotent across recorder resumes", () => {
  const record = createHardwareAcceptanceRecord({ startedAt });
  const event = completedEvent("stable-event", "observation.completed", 1_000);
  mergeHardwareAcceptanceEvents(record, [event, event]);
  mergeHardwareAcceptanceEvents(record, [event]);
  assert.equal(record.events.length, 1);
});

test("five-round evidence requires five replies from each side", () => {
  const record = createHardwareAcceptanceRecord({
    startedAt,
    durationHours: 1 / 60,
    sampleIntervalSeconds: 60,
    requireWifiReconnect: false,
  });
  record.samples.push(sample(startedAt), sample(startedAt + 60_000));
  const events = [];
  for (let round = 0; round < 5; round += 1) {
    events.push(
      completedEvent(`strict-user-${round}`, "conversation.user_reply", 1_000 + round * 2_000),
    );
    if (round < 4) {
      events.push(
        completedEvent(`strict-assistant-${round}`, "conversation.assistant_reply", 2_000 + round * 2_000),
      );
    }
  }
  mergeHardwareAcceptanceEvents(record, events);
  const report = analyzeHardwareAcceptance(record, { requiredDurationMs: 60_000 });
  assert.equal(report.checks.fiveRoundConversation.ok, false);
  assert.equal(
    report.checks.fiveRoundConversation.evidence.assistantReplies,
    4,
  );
});
