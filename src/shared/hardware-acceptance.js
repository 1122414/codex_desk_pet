const TARGET_BOARD_ID = "m5stack-tab5-k145";
import { DEVICE_FIRMWARE_VERSION } from "./device-protocol.js";

const TARGET_FIRMWARE_VERSION = DEVICE_FIRMWARE_VERSION;
const TARGET_PROTOCOL_VERSION = 5;
const BUSY_CARE_STATES = new Set([
  "observing",
  "thinking",
  "speaking",
  "listening",
  "acting",
]);
const REQUIRED_ACTION_GROUPS = Object.freeze([
  Object.freeze(["set_tab5_brightness"]),
  Object.freeze(["set_tab5_volume"]),
  Object.freeze(["set_macos_volume"]),
  Object.freeze(["open_app", "open_media_preset"]),
  Object.freeze(["capture_now"]),
  Object.freeze(["schedule_follow_up"]),
]);
const FOCUS_STATUSES = new Set(["idle", "focusing", "resting", "paused"]);
const CALENDAR_STATUSES = new Set(["disabled", "unavailable", "denied", "ready", "failed"]);
const CODEX_EVENT_TYPES = new Set(["codex.needs-input", "codex.completed", "codex.blocked"]);

function finite(value) {
  return Number.isFinite(value) ? value : null;
}

function boundedText(value, maximum = 500) {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}

function normalizeStatus(value) {
  return {
    status: boundedText(value?.status, 64) || null,
    error: boundedText(value?.error, 500) || null,
  };
}

function selectedDevice(devices, deviceId) {
  if (!Array.isArray(devices)) return null;
  return devices.find((device) => device?.deviceId === deviceId) ??
    devices.find((device) =>
      device?.connected && device?.deviceInfo?.boardId === TARGET_BOARD_ID) ??
    devices.find((device) => device?.deviceInfo?.boardId === TARGET_BOARD_ID) ??
    null;
}

export function createHardwareAcceptanceRecord({
  startedAt = Date.now(),
  durationHours = 24,
  sampleIntervalSeconds = 30,
  deviceId = null,
  requireWifiReconnect = true,
} = {}) {
  if (!Number.isFinite(startedAt) || startedAt < 0) {
    throw new RangeError("验收开始时间无效");
  }
  if (!Number.isFinite(durationHours) || durationHours <= 0 || durationHours > 168) {
    throw new RangeError("验收时长必须大于 0 且不超过 168 小时");
  }
  if (
    !Number.isInteger(sampleIntervalSeconds) ||
    sampleIntervalSeconds < 1 ||
    sampleIntervalSeconds > 3_600
  ) {
    throw new RangeError("采样间隔必须是 1～3600 秒");
  }
  if (
    deviceId !== null &&
    (typeof deviceId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(deviceId))
  ) {
    throw new TypeError("验收设备 ID 无效");
  }
  return {
    schemaVersion: 1,
    startedAt: Math.floor(startedAt),
    targetDurationMs: Math.round(durationHours * 60 * 60 * 1_000),
    sampleIntervalMs: sampleIntervalSeconds * 1_000,
    deviceId,
    criteria: {
      requireWifiReconnect: Boolean(requireWifiReconnect),
      maximumBusyStateMs: 10 * 60 * 1_000,
      maximumRssGrowthBytes: 32 * 1024 * 1024,
    },
    samples: [],
    events: [],
    trigger: null,
    report: null,
  };
}

export function normalizeHardwareAcceptanceSample({
  occurredAt = Date.now(),
  snapshot,
  diagnostics,
  devices,
  reminders = [],
  sceneExecutions = [],
  deviceId = null,
  error = null,
} = {}) {
  const device = selectedDevice(devices, deviceId);
  const telemetry = snapshot?.telemetry ?? {};
  const runtimeMemory = diagnostics?.runtime?.memory ?? {};
  return {
    occurredAt: Math.floor(occurredAt),
    error: boundedText(error?.message ?? error, 500) || null,
    bridge: {
      version: boundedText(diagnostics?.bridgeVersion, 32) || null,
      codexConnected: diagnostics?.codex?.connected === true,
      uptimeSeconds: finite(diagnostics?.runtime?.uptimeSeconds),
      rssBytes: finite(runtimeMemory.rssBytes),
      heapUsedBytes: finite(runtimeMemory.heapUsedBytes),
    },
    target: {
      boardId: boundedText(diagnostics?.target?.boardId, 64) || null,
      protocolVersion: finite(diagnostics?.target?.protocolVersion),
      minimumFirmwareVersion:
        boundedText(diagnostics?.target?.minimumFirmwareVersion, 32) || null,
    },
    device: device ? {
      deviceId: boundedText(device.deviceId, 64) || null,
      connected: device.connected === true,
      transports: Array.isArray(device.transports)
        ? device.transports.filter((value) => typeof value === "string").slice(0, 4)
        : [],
      primaryTransport: boundedText(device.primaryTransport, 16) || null,
      protocolVersion: finite(device.protocolVersion),
      boardId: boundedText(device.deviceInfo?.boardId, 64) || null,
      firmwareVersion: boundedText(device.deviceInfo?.firmwareVersion, 32) || null,
      compatible: device.compatibility?.compatible === true,
    } : null,
    care: {
      ...normalizeStatus(snapshot?.care),
      enabled: snapshot?.care?.enabled === true,
      conversationId: boundedText(snapshot?.care?.conversationId, 128) || null,
      lastObservationAt: finite(snapshot?.care?.lastObservationAt),
      nextObservationAt: finite(snapshot?.care?.nextObservationAt),
    },
    voice: normalizeStatus(snapshot?.voice),
    vision: normalizeStatus(snapshot?.vision),
    assistant: {
      available: snapshot?.capabilities?.deskAssistant === true,
      focus: {
        status: FOCUS_STATUSES.has(snapshot?.assistant?.focus?.status)
          ? snapshot.assistant.focus.status
          : null,
        presetId: boundedText(snapshot?.assistant?.focus?.presetId, 64) || null,
        endsAt: finite(snapshot?.assistant?.focus?.endsAt),
        remainingMs: finite(snapshot?.assistant?.focus?.remainingMs),
        completedRounds: finite(snapshot?.assistant?.focus?.completedRounds),
        reason: boundedText(snapshot?.assistant?.focus?.reason, 120) || null,
      },
      reminders: (Array.isArray(reminders) ? reminders : []).slice(0, 200).map((reminder) => ({
        id: boundedText(reminder?.id, 128) || null,
        status: boundedText(reminder?.status, 32) || null,
        dueAt: finite(reminder?.dueAt),
        snoozeCount: finite(reminder?.snoozeCount),
      })).filter((reminder) => reminder.id),
      calendar: {
        status: CALENDAR_STATUSES.has(snapshot?.assistant?.calendar?.status)
          ? snapshot.assistant.calendar.status
          : null,
        hasNextEvent: Boolean(snapshot?.assistant?.calendar?.nextEvent),
        nextEventStartsAt: finite(snapshot?.assistant?.calendar?.nextEvent?.startsAt),
      },
      event: {
        type: boundedText(snapshot?.assistant?.event?.type, 64) || null,
        occurredAt: finite(snapshot?.assistant?.event?.occurredAt),
      },
      scenes: (Array.isArray(sceneExecutions) ? sceneExecutions : []).slice(0, 100).map((execution) => ({
        id: boundedText(execution?.id, 128) || null,
        sceneId: boundedText(execution?.sceneId, 64) || null,
        status: boundedText(execution?.status, 32) || null,
        startedAt: finite(execution?.startedAt),
        finishedAt: finite(execution?.finishedAt),
        stepTypes: Array.isArray(execution?.steps)
          ? execution.steps.map((step) => boundedText(step?.type, 32)).filter(Boolean).slice(0, 6)
          : [],
      })).filter((execution) => execution.id),
    },
    telemetry: {
      deviceId: boundedText(telemetry.deviceId, 64) || null,
      batteryPercent: finite(telemetry.batteryPercent),
      charging: telemetry.charging === true,
      wifiRssi: finite(telemetry.wifiRssi),
      temperatureC: finite(telemetry.temperatureC),
      transport: boundedText(telemetry.transport, 16) || null,
      lastSeenAt: finite(telemetry.lastSeenAt),
    },
  };
}

function eventKey(event) {
  return typeof event?.id === "string" && event.id
    ? event.id
    : `${event?.type}:${event?.occurredAt}:${event?.conversationId}:${event?.summary}`;
}

export function mergeHardwareAcceptanceEvents(record, events) {
  const known = new Set(record.events.map(eventKey));
  for (const event of Array.isArray(events) ? events : []) {
    if (
      !event ||
      typeof event !== "object" ||
      !Number.isFinite(event.occurredAt) ||
      typeof event.type !== "string"
    ) {
      continue;
    }
    const key = eventKey(event);
    if (known.has(key)) continue;
    known.add(key);
    record.events.push(structuredClone(event));
  }
  record.events.sort((left, right) => left.occurredAt - right.occurredAt);
  return record;
}

function average(values) {
  return values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : null;
}

function memoryTrend(samples) {
  const values = samples
    .filter((sample) => Number.isFinite(sample.bridge?.rssBytes))
    .map((sample) => sample.bridge.rssBytes);
  if (!values.length) return {
    samples: 0,
    minimumBytes: null,
    maximumBytes: null,
    growthBytes: null,
  };
  const window = Math.max(1, Math.ceil(values.length * 0.1));
  return {
    samples: values.length,
    minimumBytes: Math.min(...values),
    maximumBytes: Math.max(...values),
    growthBytes: Math.round(
      average(values.slice(-window)) - average(values.slice(0, window)),
    ),
  };
}

function statusRuns(samples) {
  const runs = [];
  let current = null;
  for (const sample of samples) {
    const status = sample.care?.status;
    if (!BUSY_CARE_STATES.has(status)) {
      current = null;
      continue;
    }
    if (current?.status === status) {
      current.endedAt = sample.occurredAt;
      continue;
    }
    current = {
      status,
      startedAt: sample.occurredAt,
      endedAt: sample.occurredAt,
    };
    runs.push(current);
  }
  return runs.map((run) => ({
    ...run,
    durationMs: Math.max(0, run.endedAt - run.startedAt),
  }));
}

function duplicateActions(events) {
  const recent = new Map();
  const duplicates = [];
  for (const event of events.filter((candidate) => candidate.type === "action.requested")) {
    const key = JSON.stringify([
      event.conversationId ?? null,
      event.summary ?? null,
      event.data ?? null,
    ]);
    const previous = recent.get(key);
    if (Number.isFinite(previous) && event.occurredAt - previous <= 5_000) {
      duplicates.push({
        action: event.summary ?? null,
        previousAt: previous,
        occurredAt: event.occurredAt,
      });
    }
    recent.set(key, event.occurredAt);
  }
  return duplicates;
}

function conversationEvidence(events) {
  const conversations = new Map();
  for (const event of events) {
    if (typeof event.conversationId !== "string" || !event.conversationId) continue;
    const evidence = conversations.get(event.conversationId) ?? {
      conversationId: event.conversationId,
      observations: 0,
      userReplies: 0,
      assistantReplies: 0,
    };
    if (event.type === "observation.completed") evidence.observations += 1;
    if (event.type === "conversation.user_reply") evidence.userReplies += 1;
    if (event.type === "conversation.assistant_reply") evidence.assistantReplies += 1;
    conversations.set(event.conversationId, evidence);
  }
  return [...conversations.values()]
    .sort((left, right) => right.userReplies - left.userReplies);
}

function connectionEvidence(samples, events) {
  let sampledReconnects = 0;
  let sampledWifiReconnects = 0;
  let previouslyConnected = null;
  let previousWifi = null;
  for (const sample of samples) {
    const connected = sample.device?.connected === true;
    const wifi = connected && sample.device?.transports?.includes("wifi");
    if (previouslyConnected === false && connected) sampledReconnects += 1;
    if (previousWifi === false && wifi) sampledWifiReconnects += 1;
    previouslyConnected = connected;
    previousWifi = wifi;
  }
  const deviceEvents = events.filter((event) =>
    event.type === "device.connected" || event.type === "device.disconnected");
  let eventReconnects = 0;
  let eventWifiReconnects = 0;
  const disconnected = new Set();
  for (const event of deviceEvents) {
    const transport = event.data?.transport ?? "unknown";
    const key = `${event.deviceId ?? "unknown"}:${transport}`;
    if (event.type === "device.disconnected") {
      disconnected.add(key);
      continue;
    }
    if (disconnected.delete(key)) {
      eventReconnects += 1;
      if (transport === "wifi") eventWifiReconnects += 1;
    }
  }
  return deviceEvents.length
    ? { reconnects: eventReconnects, wifiReconnects: eventWifiReconnects }
    : { reconnects: sampledReconnects, wifiReconnects: sampledWifiReconnects };
}

function check(ok, evidence) {
  return { ok: Boolean(ok), evidence };
}

function assistantEvidence(samples) {
  const focusStatuses = new Set();
  const focusReasons = new Set();
  let maximumCompletedRounds = 0;
  let focusRestartRecovered = false;
  const reminders = new Map();
  const sceneExecutions = new Map();
  const calendarStatuses = new Set();
  const codexEventTypes = new Set();

  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    const assistant = sample.assistant ?? {};
    const focus = assistant.focus ?? {};
    if (focus.status) focusStatuses.add(focus.status);
    if (focus.reason) focusReasons.add(focus.reason);
    maximumCompletedRounds = Math.max(maximumCompletedRounds, focus.completedRounds ?? 0);
    if (index > 0) {
      const previous = samples[index - 1];
      const previousFocus = previous.assistant?.focus ?? {};
      if (
        Number.isFinite(previous.bridge?.uptimeSeconds) &&
        Number.isFinite(sample.bridge?.uptimeSeconds) &&
        sample.bridge.uptimeSeconds < previous.bridge.uptimeSeconds &&
        ["focusing", "resting", "paused"].includes(previousFocus.status) &&
        focus.status === previousFocus.status &&
        focus.presetId === previousFocus.presetId
      ) {
        focusRestartRecovered = true;
      }
    }
    for (const reminder of assistant.reminders ?? []) {
      const evidence = reminders.get(reminder.id) ?? {
        id: reminder.id,
        statuses: new Set(),
        maximumSnoozeCount: 0,
        firstSeenAt: sample.occurredAt,
        lastSeenAt: sample.occurredAt,
      };
      if (reminder.status) evidence.statuses.add(reminder.status);
      evidence.maximumSnoozeCount = Math.max(
        evidence.maximumSnoozeCount,
        reminder.snoozeCount ?? 0,
      );
      evidence.lastSeenAt = sample.occurredAt;
      reminders.set(reminder.id, evidence);
    }
    for (const execution of assistant.scenes ?? []) {
      sceneExecutions.set(execution.id, execution);
    }
    if (assistant.calendar?.status) calendarStatuses.add(assistant.calendar.status);
    if (CODEX_EVENT_TYPES.has(assistant.event?.type)) codexEventTypes.add(assistant.event.type);
  }

  const lastAt = samples.at(-1)?.occurredAt ?? 0;
  const reminderRows = [...reminders.values()].map((reminder) => ({
    ...reminder,
    statuses: [...reminder.statuses].sort(),
    disappearedBeforeEnd: reminder.lastSeenAt < lastAt,
  }));
  const successfulScenes = [...sceneExecutions.values()].filter((execution) => (
    execution.status === "succeeded" && execution.stepTypes.length > 0
  ));
  return {
    assistantAvailableSamples: samples.filter((sample) => sample.assistant?.available).length,
    focusStatuses: [...focusStatuses].sort(),
    focusReasons: [...focusReasons].sort(),
    maximumCompletedRounds,
    focusRestartRecovered,
    reminders: reminderRows,
    successfulScenes,
    calendarStatuses: [...calendarStatuses].sort(),
    codexEventTypes: [...codexEventTypes].sort(),
  };
}

export function analyzeHardwareAcceptance(record, {
  requiredDurationMs = record?.targetDurationMs,
} = {}) {
  if (!record || record.schemaVersion !== 1) {
    throw new Error("真机验收记录格式不受支持");
  }
  const samples = [...record.samples]
    .filter((sample) => Number.isFinite(sample?.occurredAt))
    .sort((left, right) => left.occurredAt - right.occurredAt);
  const events = record.events.filter((event) =>
    event.occurredAt >= record.startedAt &&
    (!samples.length || event.occurredAt <= samples.at(-1).occurredAt));
  const successful = samples.filter((sample) => !sample.error);
  const deviceSamples = successful.filter((sample) => sample.device);
  const connectedSamples = deviceSamples.filter((sample) => sample.device.connected);
  const firstAt = samples[0]?.occurredAt ?? record.startedAt;
  const lastAt = samples.at(-1)?.occurredAt ?? record.startedAt;
  const durationMs = Math.max(0, lastAt - firstAt);
  const expectedSamples = Math.max(
    1,
    Math.floor(durationMs / record.sampleIntervalMs) + 1,
  );
  const samplingCoverage = Math.min(1, samples.length / expectedSamples);
  const conversations = conversationEvidence(events);
  const bestConversation = conversations[0] ?? null;
  const actions = events
    .filter((event) => event.type === "action.completed")
    .map((event) => ({
      name: event.data?.action ?? event.summary ?? null,
      ok: event.data?.ok === true,
      occurredAt: event.occurredAt,
    }));
  const completedActionNames = new Set(
    actions.filter((action) => action.ok).map((action) => action.name),
  );
  const missingActionGroups = REQUIRED_ACTION_GROUPS
    .filter((group) => !group.some((name) => completedActionNames.has(name)));
  const duplicates = duplicateActions(events);
  const memory = memoryTrend(successful);
  const runs = statusRuns(successful);
  const stuckRuns = runs.filter((run) =>
    run.durationMs > record.criteria.maximumBusyStateMs);
  const connections = connectionEvidence(samples, events);
  const lastSuccessful = successful.at(-1) ?? null;
  const temperatures = connectedSamples
    .map((sample) => sample.telemetry?.temperatureC)
    .filter(Number.isFinite);
  const batteries = connectedSamples
    .map((sample) => sample.telemetry?.batteryPercent)
    .filter(Number.isFinite);
  const scheduledObservations = events.filter((event) =>
    event.type === "observation.requested" &&
    event.data?.reason === "scheduled").length;
  const observationFailures = events.filter((event) =>
    event.type === "observation.failed").length;
  const lastObservationFailureAt = events
    .filter((event) => event.type === "observation.failed")
    .at(-1)?.occurredAt ?? null;
  const observationRecovered = lastObservationFailureAt === null ||
    events.some((event) =>
      event.type === "observation.completed" &&
      event.occurredAt > lastObservationFailureAt);
  const terminalErrors = ["care", "voice", "vision"]
    .filter((name) => lastSuccessful?.[name]?.status === "failed")
    .map((name) => ({
      subsystem: name,
      error: lastSuccessful[name].error,
    }));
  const reachableRatio = samples.length ? successful.length / samples.length : 0;
  const compatible = connectedSamples.some((sample) =>
    sample.device.boardId === TARGET_BOARD_ID &&
    sample.device.firmwareVersion === TARGET_FIRMWARE_VERSION &&
    sample.device.protocolVersion === TARGET_PROTOCOL_VERSION &&
    sample.device.compatible);
  const memoryStable = (
    memory.samples >= 2 &&
    memory.growthBytes <= record.criteria.maximumRssGrowthBytes
  );
  const assistant = assistantEvidence(successful);
  const focusLifecycleComplete =
    assistant.focusStatuses.includes("focusing") &&
    assistant.focusStatuses.includes("paused") &&
    (
      assistant.maximumCompletedRounds > 0 ||
      assistant.focusReasons.includes("stopped")
    );
  const reminderLifecycleComplete = assistant.reminders.some((reminder) => (
    reminder.statuses.includes("fired") &&
    reminder.maximumSnoozeCount >= 1 &&
    reminder.disappearedBeforeEnd
  ));
  const requiredCodexEvents = ["codex.needs-input", "codex.completed", "codex.blocked"];
  const checks = {
    duration: check(
      durationMs >= requiredDurationMs - record.sampleIntervalMs,
      { durationMs, requiredDurationMs },
    ),
    bridgeReachability: check(
      reachableRatio >= 0.95 && samplingCoverage >= 0.95,
      {
        successfulSamples: successful.length,
        totalSamples: samples.length,
        expectedSamples,
        reachableRatio,
        samplingCoverage,
      },
    ),
    compatibleDevice: check(compatible, {
      expectedBoardId: TARGET_BOARD_ID,
      expectedFirmwareVersion: TARGET_FIRMWARE_VERSION,
      expectedProtocolVersion: TARGET_PROTOCOL_VERSION,
    }),
    finalDeviceConnected: check(
      samples.at(-1) === lastSuccessful &&
      lastSuccessful?.device?.connected === true,
      samples.at(-1)?.device ?? null,
    ),
    codexConnected: check(
      successful.length > 0 &&
      successful.filter((sample) => sample.bridge.codexConnected).length /
        successful.length >= 0.95,
      {
        connectedSamples: successful.filter((sample) =>
          sample.bridge.codexConnected).length,
        totalSamples: successful.length,
      },
    ),
    assistantAvailable: check(
      successful.length > 0 && assistant.assistantAvailableSamples === successful.length,
      {
        availableSamples: assistant.assistantAvailableSamples,
        totalSamples: successful.length,
      },
    ),
    focusLifecycle: check(focusLifecycleComplete, {
      statuses: assistant.focusStatuses,
      reasons: assistant.focusReasons,
      maximumCompletedRounds: assistant.maximumCompletedRounds,
    }),
    focusRestartRecovery: check(
      assistant.focusRestartRecovered,
      { recoveredAcrossBridgeUptimeReset: assistant.focusRestartRecovered },
    ),
    reminderLifecycle: check(reminderLifecycleComplete, {
      reminders: assistant.reminders,
    }),
    sceneExecution: check(assistant.successfulScenes.length > 0, {
      successful: assistant.successfulScenes,
    }),
    calendarPermissionDegrade: check(
      assistant.calendarStatuses.includes("ready") &&
        assistant.calendarStatuses.includes("denied"),
      { statuses: assistant.calendarStatuses },
    ),
    codexEventCards: check(
      requiredCodexEvents.every((type) => assistant.codexEventTypes.includes(type)),
      {
        observed: assistant.codexEventTypes,
        required: requiredCodexEvents,
      },
    ),
    scheduledObservation: check(
      scheduledObservations >= 1,
      { scheduledObservations },
    ),
    fiveRoundConversation: check(
      bestConversation?.userReplies >= 5 &&
      bestConversation?.assistantReplies >= 5,
      bestConversation,
    ),
    requiredActions: check(
      missingActionGroups.length === 0,
      {
        completed: [...completedActionNames].sort(),
        missingGroups: missingActionGroups,
      },
    ),
    noFailedActions: check(
      actions.every((action) => action.ok),
      { failed: actions.filter((action) => !action.ok) },
    ),
    noDuplicateActions: check(duplicates.length === 0, { duplicates }),
    noBusyLoop: check(stuckRuns.length === 0, { stuckRuns }),
    recoveredFinalState: check(
      terminalErrors.length === 0 && observationRecovered,
      { observationFailures, observationRecovered, terminalErrors },
    ),
    memoryStable: check(memoryStable, {
      ...memory,
      maximumGrowthBytes: record.criteria.maximumRssGrowthBytes,
    }),
    temperatureRecorded: check(temperatures.length > 0, {
      samples: temperatures.length,
      minimumC: temperatures.length ? Math.min(...temperatures) : null,
      maximumC: temperatures.length ? Math.max(...temperatures) : null,
    }),
    batteryRecorded: check(batteries.length > 0, {
      samples: batteries.length,
      minimumPercent: batteries.length ? Math.min(...batteries) : null,
      maximumPercent: batteries.length ? Math.max(...batteries) : null,
    }),
    wifiReconnect: check(
      !record.criteria.requireWifiReconnect || connections.wifiReconnects >= 1,
      {
        required: record.criteria.requireWifiReconnect,
        ...connections,
      },
    ),
  };
  return {
    generatedAt: Date.now(),
    passed: Object.values(checks).every((result) => result.ok),
    checks,
    summary: {
      durationMs,
      samples: samples.length,
      careEvents: events.length,
      conversations,
      actions,
      scheduledObservations,
      observationFailures,
      assistant,
      ...connections,
    },
  };
}
