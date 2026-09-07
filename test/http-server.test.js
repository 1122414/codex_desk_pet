import test from "node:test";
import assert from "node:assert/strict";
import { get, ServerResponse } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexBridge } from "../src/server/codex-bridge.js";
import { DeskStore } from "../src/server/desk-store.js";
import { DeskHttpServer } from "../src/server/http-server.js";
import { DailySummaryService } from "../src/server/daily-summary-service.js";
import { HookApprovalBroker } from "../src/server/hook-approval-broker.js";
import { FocusRepository } from "../src/server/focus-repository.js";
import { FocusService } from "../src/server/focus-service.js";
import { ReminderRepository } from "../src/server/reminder-repository.js";
import { ReminderScheduler } from "../src/server/reminder-scheduler.js";
import { SceneExecutionRepository } from "../src/server/scene-execution-repository.js";
import { SceneService } from "../src/server/scene-service.js";
import { PetCatalog } from "../src/server/pet-catalog.js";
import { SettingsRepository } from "../src/server/settings-repository.js";

test("stalled event subscribers cannot accumulate unbounded snapshots", async (t) => {
  const store = new DeskStore();
  const server = new DeskHttpServer({ store });
  const address = await server.listen({ port: 0 });
  let stream;
  const write = ServerResponse.prototype.write;
  t.mock.method(ServerResponse.prototype, "write", function (...args) {
    if (this.req.url === "/api/events") stream = this;
    return write.apply(this, args);
  });
  const request = get(`http://127.0.0.1:${address.port}/api/events`, (response) => {
    response.pause();
    response.on("error", () => {});
  });
  request.on("error", () => {});
  t.after(async () => { request.destroy(); stream?.destroy(); await server.close(); });
  await waitFor(() => stream);
  for (let revision = 0; revision < 500; revision += 1) {
    store.emit("change", { revision, data: "x".repeat(32 * 1024) });
  }
  assert.ok(stream.destroyed, "a blocked subscriber is disconnected before exhausting memory");
  const health = await fetch(`http://127.0.0.1:${address.port}/api/health`);
  assert.equal(health.status, 200);
});

function makeV1Webp() {
  const file = Buffer.alloc(30);
  file.write("RIFF", 0, "ascii");
  file.writeUInt32LE(file.length - 8, 4);
  file.write("WEBP", 8, "ascii");
  file.write("VP8X", 12, "ascii");
  file.writeUInt32LE(10, 16);
  file.writeUIntLE(1536 - 1, 24, 3);
  file.writeUIntLE(1872 - 1, 27, 3);
  return file;
}

async function waitFor(check, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for HTTP state");
}

test("HTTP API requires a same-origin session for state changes", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-http-"));
  const petsRoot = path.join(root, "pets");
  const customPetDir = path.join(petsRoot, "http-pet");
  await mkdir(customPetDir, { recursive: true });
  await writeFile(path.join(customPetDir, "pet.json"), JSON.stringify({
    id: "http-pet",
    displayName: "HTTP Pet",
    spritesheetPath: "spritesheet.webp",
  }));
  const spritesheet = makeV1Webp();
  await writeFile(path.join(customPetDir, "spritesheet.webp"), spritesheet);
  const catalog = new PetCatalog(petsRoot);
  await catalog.refresh();
  const settings = new SettingsRepository(path.join(root, "settings.json"));
  const store = new DeskStore();
  const focusService = new FocusService({
    repository: new FocusRepository(path.join(root, "focus.json")),
    settings,
    store,
  });
  await focusService.start();
  t.after(() => focusService.close());
  const reminderScheduler = new ReminderScheduler({
    repository: new ReminderRepository(path.join(root, "reminders.json")),
    store,
  });
  await reminderScheduler.start();
  t.after(() => reminderScheduler.close());
  const dailySummaryService = new DailySummaryService({
    reader: {
      read: async () => {
        const now = Date.now();
        return {
          status: "ready",
          events: [{
            id: "http-calendar-event",
            title: "HTTP 日程",
            startsAt: now + 30 * 60_000,
            endsAt: now + 60 * 60_000,
          }],
          allDayCount: 1,
          error: null,
          updatedAt: now,
        };
      },
    },
    settings,
    store,
    focusService,
    reminderScheduler,
  });
  await dailySummaryService.start();
  t.after(() => dailySummaryService.close());
  let sceneActionRuns = 0;
  const sceneService = new SceneService({
    repository: new SceneExecutionRepository(path.join(root, "scene-executions.json")),
    settings,
    store,
    focusService,
    macosActions: {
      openApp: async () => ({ message: "已打开应用" }),
      openMediaPreset: async () => ({ message: "已打开媒体" }),
      setVolume: async () => {
        sceneActionRuns += 1;
        return { message: "Mac 音量已调整" };
      },
    },
    deviceActions: {
      setBrightness: async () => ({ message: "Tab5 亮度已调整" }),
      setVolume: async () => ({ message: "Tab5 音量已调整" }),
    },
  });
  await sceneService.start();
  t.after(() => sceneService.close());
  const hookApprovalBroker = new HookApprovalBroker({ store });
  const bridge = new CodexBridge({ store, mode: "mock", hookApprovalBroker });
  await bridge.start();
  const deviceHub = {
    listDevices: () => [{ deviceId: "core-s3-1", displayName: "Desk Unit", connected: false, transports: [] }],
    createPairingOffer: () => ({ code: "123456", expiresAt: 123_000 }),
    revokeDevice: async (deviceId) => deviceId === "core-s3-1",
    provisionWifi: (deviceId, provisioning) => ({
      deviceId,
      transport: provisioning.ssid === "Desk Wi-Fi" ? "usb" : "invalid",
    }),
    stopCareConversation: () => ({ notifiedDevices: 1 }),
  };
  const hookToken = "9".repeat(64);
  const petAgent = {
    pendingCommand: null,
    chat: async (text) => ({ reply: `宠物回复：${text}` }),
    queueCommand(text) {
      this.pendingCommand = { requestId: "pet-command-1", prompt: text, createdAt: Date.now() };
      return this.pendingCommand;
    },
    decideCommand: async (requestId, decision) => ({ requestId, decision }),
  };
  let settingsRefreshes = 0;
  let homeInformationRefreshes = 0;
  let immediateObservations = 0;
  let careStops = 0;
  let voiceStops = 0;
  const observationScheduler = {
    refreshSettings: async () => { settingsRefreshes += 1; },
    requestNow: async () => {
      immediateObservations += 1;
      return {
        accepted: true,
        deviceId: "core-s3-1",
        reason: "manual",
        commandId: "camera-command-1",
      };
    },
  };
  const careAgent = {
    stopConversation: () => {
      careStops += 1;
      store.setCare({ status: "idle", conversationId: null });
      return { stopped: true, conversationId: "care-thread-1" };
    },
  };
  const voiceAgent = {
    stopCareConversation: async () => {
      voiceStops += 1;
      return { stoppedSessions: 1 };
    },
  };
  const careMemory = {
    load: async () => null,
    listEvents: ({ limit }) => [{
      id: "care-event-1",
      type: "conversation.assistant_reply",
      occurredAt: 1_800_000_000_000,
      summary: "记得休息一下",
      data: { private: true },
    }].slice(-limit),
  };
  const homeInformationService = {
    refresh: async () => ({
      weather: { enabled: false, status: "disabled" },
      quote: { enabled: true, status: "ready", text: "行到水穷处，坐看云起时。" },
    }),
    refreshSettings: async () => { homeInformationRefreshes += 1; },
  };
  let displayStatus = {
    available: true,
    state: "idle",
    deviceId: null,
    displayId: null,
    displayName: null,
    width: null,
    height: null,
    fps: null,
    framesSent: 0,
    framesDropped: 0,
    startedAt: null,
    error: null,
  };
  const desktopDisplayService = {
    status: () => displayStatus,
    listDisplays: async () => [{
      id: "7",
      name: "Tab5 Virtual",
      width: 1280,
      height: 720,
      x: 1280,
      y: 0,
    }],
    start: async ({ deviceId, displayId, fps }) => {
      displayStatus = {
        ...displayStatus,
        state: "running",
        deviceId,
        displayId,
        displayName: "Tab5 Virtual",
        width: 1280,
        height: 720,
        fps,
        startedAt: 1_800_000_000_000,
      };
      return displayStatus;
    },
    stop: async () => {
      displayStatus = { ...displayStatus, state: "idle", deviceId: null, displayId: null };
      return { ...displayStatus, stopped: true };
    },
  };
  const server = new DeskHttpServer({
    store,
    bridge,
    catalog,
    settings,
    deviceHub,
    hookToken,
    hookApprovalBroker,
    petAgent,
    careAgent,
    voiceAgent,
    observationScheduler,
    careMemory,
    focusService,
    reminderScheduler,
    dailySummaryService,
    homeInformationService,
    sceneService,
    desktopDisplayService,
  });
  const address = await server.listen({ port: 0 });
  t.after(async () => server.close());
  const base = `http://127.0.0.1:${address.port}`;

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
  const pageText = await page.text();
  assert.match(pageText, /今天想怎么工作/);
  assert.match(pageText, /id="focus-presets"/);
  assert.match(pageText, /id="reminder-form"/);
  assert.match(pageText, /id="scene-list"/);
  assert.match(pageText, /id="calendar-toggle"/);
  assert.match(pageText, /id="care-persona"/);
  assert.match(pageText, /id="care-app-presets"/);
  assert.match(pageText, /id="weather-location"/);
  assert.match(pageText, /id="quote-enabled"/);
  assert.doesNotMatch(pageText, /id="news-feeds"/);
  assert.match(pageText, /id="start-pairing"/);
  assert.match(pageText, /id="display-start"/);
  assert.match(pageText, /href="\/debug"/);
  assert.doesNotMatch(pageText, /ANIMATION LAB/);
  assert.doesNotMatch(pageText, /id="screen-task"/);

  const appModule = await fetch(`${base}/app.js`);
  const appModuleText = await appModule.text();
  assert.match(appModuleText, /\/api\/focus/);
  assert.match(appModuleText, /\/api\/reminders/);
  assert.match(appModuleText, /\/api\/scenes/);
  assert.match(appModuleText, /\/api\/display\/start/);
  assert.match(appModuleText, /USB 或 Wi-Fi/);
  assert.match(appModuleText, /macStatus\?\.ipAddress/);
  assert.match(appModuleText, /"127\.0\.0\.1"/);

  const debugPage = await fetch(`${base}/debug`);
  assert.equal(debugPage.status, 200);
  assert.equal(debugPage.headers.get("cache-control"), "no-store");
  const debugPageText = await debugPage.text();
  assert.match(debugPageText, /开发诊断/);
  assert.match(debugPageText, /id="device-screen"/);
  assert.match(debugPageText, /ANIMATION LAB/);
  assert.match(debugPageText, /id="diagnostics-output"/);
  assert.match(debugPageText, /href="\/"/);
  assert.doesNotMatch(debugPageText, /id="care-persona"/);
  assert.doesNotMatch(debugPageText, /id="start-pairing"/);
  const debugModule = await fetch(`${base}/debug.js`);
  const debugModuleText = await debugModule.text();
  assert.match(debugModuleText, /STANDARD_ANIMATIONS/);
  assert.match(debugModuleText, /\/api\/diagnostics/);

  const sharedModule = await fetch(`${base}/shared/pet-spec.js`);
  assert.equal(sharedModule.status, 200);
  assert.match(await sharedModule.text(), /STANDARD_ANIMATIONS/);

  const petList = await fetch(`${base}/api/pets`);
  const { pets } = await petList.json();
  const customPet = pets.find((pet) => pet.id === "http-pet");
  assert.equal(customPet.spriteVersionNumber, 1);
  assert.equal(customPet.atlasHeight, 1872);

  const petAsset = await fetch(`${base}${customPet.assetUrl}`);
  assert.equal(petAsset.status, 200);
  assert.equal(petAsset.headers.get("content-type"), "image/webp");
  assert.deepEqual(Buffer.from(await petAsset.arrayBuffer()), spritesheet);
  const notModified = await fetch(`${base}${customPet.assetUrl}`, {
    headers: { "If-None-Match": petAsset.headers.get("etag") },
  });
  assert.equal(notModified.status, 304);

  const devices = await fetch(`${base}/api/devices`);
  assert.equal((await devices.json()).devices[0].deviceId, "core-s3-1");
  const displayResponse = await fetch(`${base}/api/display`);
  assert.equal((await displayResponse.json()).display.state, "idle");
  const diagnostics = await fetch(`${base}/api/diagnostics`);
  const diagnosticBody = await diagnostics.json();
  assert.equal(diagnosticBody.bridgeVersion, "0.5.0");
  assert.equal(diagnosticBody.target.boardId, "m5stack-tab5-k145");
  assert.equal(diagnosticBody.target.protocolVersion, 5);
  assert.ok(diagnosticBody.runtime.memory.rssBytes > 0);
  assert.equal(diagnosticBody.codex.appServerUserAgent, "codex-desk-mock");
  assert.equal(diagnosticBody.hooks.endpointReady, true);
  assert.equal(diagnosticBody.hooks.approvalReady, true);
  assert.equal(diagnosticBody.companion.available, true);

  const careSettingsResponse = await fetch(`${base}/api/care/settings`);
  assert.equal(careSettingsResponse.status, 200);
  assert.equal((await careSettingsResponse.json()).care.duplicateGuardSeconds, 90);
  const assistantSettingsResponse = await fetch(`${base}/api/assistant/settings`);
  assert.equal(assistantSettingsResponse.status, 200);
  const initialAssistantSettings = (await assistantSettingsResponse.json()).assistant;
  assert.equal(initialAssistantSettings.calendarEnabled, false);
  assert.equal(initialAssistantSettings.focusPresets.length, 2);
  const homeInformationResponse = await fetch(`${base}/api/home-information`);
  assert.equal(homeInformationResponse.status, 200);
  assert.equal((await homeInformationResponse.json()).weather.status, "disabled");
  const initialFocusResponse = await fetch(`${base}/api/focus`);
  assert.equal(initialFocusResponse.status, 200);
  assert.equal((await initialFocusResponse.json()).focus.status, "idle");
  const initialRemindersResponse = await fetch(`${base}/api/reminders`);
  assert.equal(initialRemindersResponse.status, 200);
  assert.deepEqual((await initialRemindersResponse.json()).reminders, []);
  const initialCalendarResponse = await fetch(`${base}/api/calendar`);
  assert.equal(initialCalendarResponse.status, 200);
  assert.equal((await initialCalendarResponse.json()).calendar.status, "disabled");
  const initialSummaryResponse = await fetch(`${base}/api/assistant/summary?period=morning`);
  assert.equal(initialSummaryResponse.status, 200);
  assert.equal((await initialSummaryResponse.json()).summary.period, "morning");
  assert.equal((await fetch(`${base}/api/assistant/summary?period=invalid`)).status, 400);
  const careEventsResponse = await fetch(`${base}/api/care/events?limit=1`);
  assert.deepEqual(await careEventsResponse.json(), {
    events: [{
      id: "care-event-1",
      type: "conversation.assistant_reply",
      occurredAt: 1_800_000_000_000,
      summary: "记得休息一下",
    }],
  });
  assert.equal((await fetch(`${base}/api/care/events?limit=101`)).status, 400);

  const deniedHook = await fetch(`${base}/api/hooks/codex`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      version: 1,
      event: "UserPromptSubmit",
      sessionId: "hook-http-session",
      title: "跨客户端任务",
      occurredAt: Date.now(),
    }),
  });
  assert.equal(deniedHook.status, 403);
  const acceptedHook = await fetch(`${base}/api/hooks/codex`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Codex-Desk-Hook-Token": hookToken,
    },
    body: JSON.stringify({
      version: 1,
      event: "UserPromptSubmit",
      sessionId: "hook-http-session",
      title: "跨客户端任务",
      occurredAt: Date.now(),
    }),
  });
  assert.equal(acceptedHook.status, 202);
  const hookSnapshot = await (await fetch(`${base}/api/snapshot`)).json();
  assert.equal(hookSnapshot.task.title, "跨客户端任务");
  assert.equal(hookSnapshot.presentation.state, "running");

  const hookApprovalResponse = fetch(`${base}/api/hooks/codex/permission`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Codex-Desk-Hook-Token": hookToken,
    },
    body: JSON.stringify({
      version: 1,
      event: "PermissionRequest",
      requestId: "hook-http-request-1",
      sessionId: "hook-http-session",
      turnId: "hook-http-turn",
      toolName: "Bash",
      detail: "npm test",
      detailComplete: true,
      reason: "运行测试",
      occurredAt: Date.now(),
    }),
  });
  const hookApproval = await waitFor(() => store.snapshot().approval);
  assert.equal(hookApproval.source, "codex-hook");
  await bridge.decideApproval(hookApproval.id, "accept");
  assert.deepEqual(await (await hookApprovalResponse).json(), {
    decision: "allow",
  });
  const hookDenialResponse = fetch(`${base}/api/hooks/codex/permission`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Codex-Desk-Hook-Token": hookToken,
    },
    body: JSON.stringify({
      version: 1,
      event: "PermissionRequest",
      requestId: "hook-http-request-2",
      sessionId: "hook-http-session",
      turnId: "hook-http-turn",
      toolName: "apply_patch",
      detail: "*** Begin Patch\n*** End Patch",
      detailComplete: true,
      occurredAt: Date.now(),
    }),
  });
  const hookDenial = await waitFor(() => {
    const approval = store.snapshot().approval;
    return approval?.hookRequestId === "hook-http-request-2" ? approval : null;
  });
  await bridge.decideApproval(hookDenial.id, "decline");
  assert.deepEqual(await (await hookDenialResponse).json(), {
    decision: "deny",
  });

  const denied = await fetch(`${base}/api/pet/select`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ commandId: "command-0001", petId: "codex-core" }),
  });
  assert.equal(denied.status, 403);

  const session = await fetch(`${base}/api/session`);
  const cookie = session.headers.get("set-cookie").split(";")[0];
  const { csrfToken } = await session.json();
  const selected = await fetch(`${base}/api/pet/select`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({ commandId: "command-0002", petId: "codex-core" }),
  });
  assert.equal(selected.status, 200);
  assert.equal((await selected.json()).selectedId, "codex-core");

  const focusHeaders = {
    "Content-Type": "application/json",
    Cookie: cookie,
    "X-Codex-Desk-CSRF": csrfToken,
    Origin: base,
  };
  const displayListResponse = await fetch(`${base}/api/display/displays`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({ commandId: "display-list-0001" }),
  });
  assert.equal((await displayListResponse.json()).displays[0].name, "Tab5 Virtual");
  const displayStartResponse = await fetch(`${base}/api/display/start`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({
      commandId: "display-start-0001",
      deviceId: "core-s3-1",
      displayId: "7",
      fps: 15,
    }),
  });
  assert.equal((await displayStartResponse.json()).display.state, "running");
  const displayStopResponse = await fetch(`${base}/api/display/stop`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({ commandId: "display-stop-0001" }),
  });
  assert.equal((await displayStopResponse.json()).display.state, "idle");
  const missingFocusPreset = await fetch(`${base}/api/focus/start`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({ commandId: "focus-http-invalid-0001", presetId: "missing" }),
  });
  assert.equal(missingFocusPreset.status, 400);
  const retriedMissingFocusPreset = await fetch(`${base}/api/focus/start`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({ commandId: "focus-http-invalid-0001", presetId: "missing" }),
  });
  assert.equal(retriedMissingFocusPreset.status, 400);
  const startedFocus = await fetch(`${base}/api/focus/start`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({ commandId: "focus-http-start-0001", presetId: "standard" }),
  });
  assert.equal(startedFocus.status, 200);
  assert.equal((await startedFocus.json()).focus.status, "focusing");
  const conflictingFocus = await fetch(`${base}/api/focus/start`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({ commandId: "focus-http-start-0002", presetId: "standard" }),
  });
  assert.equal(conflictingFocus.status, 409);
  for (const [action, commandId, expectedStatus] of [
    ["pause", "focus-http-pause-0001", "paused"],
    ["resume", "focus-http-resume-0001", "focusing"],
    ["stop", "focus-http-stop-0001", "idle"],
  ]) {
    const response = await fetch(`${base}/api/focus/${action}`, {
      method: "POST",
      headers: focusHeaders,
      body: JSON.stringify({ commandId }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).focus.status, expectedStatus);
  }

  const reminderDueAt = Date.now() + 60 * 60_000;
  const invalidReminder = await fetch(`${base}/api/reminders`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({
      commandId: "reminder-http-invalid-0001",
      text: "过去的提醒",
      dueAt: Date.now() - 1,
    }),
  });
  assert.equal(invalidReminder.status, 400);
  const createdReminderResponse = await fetch(`${base}/api/reminders`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({
      commandId: "reminder-http-create-0001",
      text: "拿快递",
      dueAt: reminderDueAt,
    }),
  });
  assert.equal(createdReminderResponse.status, 201);
  const createdReminder = (await createdReminderResponse.json()).reminder;
  assert.equal(createdReminder.text, "拿快递");
  assert.equal((await (await fetch(`${base}/api/reminders`)).json()).reminders.length, 1);
  const snoozedReminder = await fetch(`${base}/api/reminders/${createdReminder.id}/snooze`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({ commandId: "reminder-http-snooze-0001", option: "10m" }),
  });
  assert.equal(snoozedReminder.status, 200);
  assert.equal((await snoozedReminder.json()).reminder.snoozeCount, 1);
  const completedReminder = await fetch(`${base}/api/reminders/${createdReminder.id}/complete`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({ commandId: "reminder-http-complete-0001" }),
  });
  assert.equal(completedReminder.status, 200);
  assert.equal((await completedReminder.json()).reminder.status, "completed");

  const secondReminderResponse = await fetch(`${base}/api/reminders`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({
      commandId: "reminder-http-create-0002",
      text: "明天继续排查 USB",
      dueAt: reminderDueAt,
    }),
  });
  const secondReminder = (await secondReminderResponse.json()).reminder;
  const dismissedReminder = await fetch(`${base}/api/reminders/${secondReminder.id}/dismiss`, {
    method: "POST",
    headers: focusHeaders,
    body: JSON.stringify({ commandId: "reminder-http-dismiss-0001" }),
  });
  assert.equal((await dismissedReminder.json()).reminder.status, "dismissed");

  const invalidAssistantSettings = await fetch(`${base}/api/assistant/settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({
      commandId: "assistant-settings-invalid-0001",
      assistant: {
        scenes: [{
          id: "unsafe",
          label: "不安全",
          icon: "warning",
          actions: [{ type: "shell.run", command: "whoami" }],
        }],
      },
    }),
  });
  assert.equal(invalidAssistantSettings.status, 400);

  const savedAssistantSettings = await fetch(`${base}/api/assistant/settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({
      commandId: "assistant-settings-save-0001",
      assistant: {
        calendarEnabled: true,
        eventSpeechEnabled: false,
        scenes: [{
          id: "quiet",
          label: "安静模式",
          icon: "volume",
          actions: [{ type: "set_macos_volume", value: 25 }],
        }],
      },
    }),
  });
  assert.equal(savedAssistantSettings.status, 200);
  const savedAssistant = (await savedAssistantSettings.json()).assistant;
  assert.equal(savedAssistant.calendarEnabled, true);
  assert.equal(savedAssistant.eventSpeechEnabled, false);
  assert.equal(homeInformationRefreshes, 1);
  assert.equal(store.snapshot().assistant.calendar.enabled, true);
  assert.equal(store.snapshot().assistant.calendar.status, "ready");
  const calendarResponse = await fetch(`${base}/api/calendar`);
  const calendarBody = (await calendarResponse.json()).calendar;
  assert.equal(calendarBody.nextEvent.title, "HTTP 日程");
  assert.equal(calendarBody.allDayCount, 1);
  const sceneList = await (await fetch(`${base}/api/scenes`)).json();
  assert.equal(sceneList.scenes[0].id, "quiet");
  assert.equal(sceneList.scenes[0].ready, true);
  const sceneHeaders = {
    "Content-Type": "application/json",
    Cookie: cookie,
    "X-Codex-Desk-CSRF": csrfToken,
    Origin: base,
  };
  const sceneRun = await fetch(`${base}/api/scenes/quiet/run`, {
    method: "POST",
    headers: sceneHeaders,
    body: JSON.stringify({ commandId: "scene-http-run-0001" }),
  });
  assert.equal(sceneRun.status, 200);
  assert.equal((await sceneRun.json()).execution.status, "succeeded");
  const duplicateSceneRun = await fetch(`${base}/api/scenes/quiet/run`, {
    method: "POST",
    headers: sceneHeaders,
    body: JSON.stringify({ commandId: "scene-http-run-0001" }),
  });
  assert.equal((await duplicateSceneRun.json()).duplicate, true);
  assert.equal(sceneActionRuns, 1);
  const unsafeSceneRun = await fetch(`${base}/api/scenes/quiet/run`, {
    method: "POST",
    headers: sceneHeaders,
    body: JSON.stringify({ commandId: "scene-http-run-0002", shell: "whoami" }),
  });
  assert.equal(unsafeSceneRun.status, 400);

  const invalidCareSettings = await fetch(`${base}/api/care/settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({
      commandId: "care-settings-invalid-0001",
      care: {
        observationMinimumMinutes: 40,
        observationMaximumMinutes: 10,
      },
    }),
  });
  assert.equal(invalidCareSettings.status, 400);

  const savedCareSettings = await fetch(`${base}/api/care/settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({
      commandId: "care-settings-save-0001",
      care: {
        observationMinimumMinutes: 4,
        observationMaximumMinutes: 9,
        autoListenSeconds: 15,
        allowedActions: ["schedule_follow_up"],
      },
    }),
  });
  assert.equal(savedCareSettings.status, 200);
  const savedCare = (await savedCareSettings.json()).care;
  assert.equal(savedCare.observationMinimumMinutes, 4);
  assert.equal(savedCare.observationMaximumMinutes, 9);
  assert.deepEqual(savedCare.allowedActions, ["schedule_follow_up"]);
  assert.equal(settingsRefreshes, 1);

  const immediateObservation = await fetch(`${base}/api/care/observe`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({ commandId: "care-observe-now-0001" }),
  });
  assert.equal(immediateObservation.status, 202);
  assert.equal((await immediateObservation.json()).deviceId, "core-s3-1");
  assert.equal(immediateObservations, 1);

  store.setCare({
    status: "listening",
    enabled: true,
    conversationId: "care-thread-1",
  });
  const stoppedCare = await fetch(`${base}/api/care/stop`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({ commandId: "care-stop-now-0001" }),
  });
  assert.equal(stoppedCare.status, 200);
  const stoppedCareBody = await stoppedCare.json();
  assert.equal(stoppedCareBody.enabled, true);
  assert.equal(stoppedCareBody.devices.notifiedDevices, 1);
  assert.equal(careStops, 1);
  assert.equal(voiceStops, 1);

  const companionChat = await fetch(`${base}/api/companion/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({ commandId: "companion-chat-0001", text: "你好" }),
  });
  assert.deepEqual(await companionChat.json(), { ok: true, reply: "宠物回复：你好" });

  const companionCommand = await fetch(`${base}/api/companion/command`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({ commandId: "companion-command-0001", text: "运行测试" }),
  });
  assert.equal(companionCommand.status, 202);
  const queuedCommand = await companionCommand.json();
  assert.equal(queuedCommand.command.requestId, "pet-command-1");

  const companionDecision = await fetch(`${base}/api/companion/command/decide`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({
      commandId: "companion-decision-0001",
      requestId: "pet-command-1",
      decision: "accept",
    }),
  });
  assert.deepEqual(await companionDecision.json(), {
    ok: true,
    requestId: "pet-command-1",
    decision: "accept",
  });

  const pairing = await fetch(`${base}/api/devices/pairing`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({ commandId: "command-0003" }),
  });
  assert.deepEqual(await pairing.json(), { ok: true, code: "123456", expiresAt: 123_000 });

  const wifiProvisioning = await fetch(`${base}/api/devices/wifi`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({
      commandId: "command-wifi-0001",
      deviceId: "core-s3-1",
      ssid: "Desk Wi-Fi",
      password: "secret",
      bridgeHost: "192.168.1.20",
      bridgePort: 4318,
    }),
  });
  assert.equal(wifiProvisioning.status, 202);
  assert.deepEqual(await wifiProvisioning.json(), {
    ok: true,
    deviceId: "core-s3-1",
    transport: "usb",
  });

  const revoked = await fetch(`${base}/api/devices/revoke`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Codex-Desk-CSRF": csrfToken,
      Origin: base,
    },
    body: JSON.stringify({ commandId: "command-0004", deviceId: "core-s3-1" }),
  });
  assert.equal(revoked.status, 200);
});
