import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { DeviceCredentialRepository } from "../src/server/device-credential-repository.js";
import { DeviceHub } from "../src/server/device-hub.js";
import { DeviceSession } from "../src/server/device-session.js";
import { DeskStore } from "../src/server/desk-store.js";
import { DailySummaryService } from "../src/server/daily-summary-service.js";
import { FocusRepository } from "../src/server/focus-repository.js";
import { FocusService } from "../src/server/focus-service.js";
import { PetCatalog } from "../src/server/pet-catalog.js";
import { ReminderRepository } from "../src/server/reminder-repository.js";
import { ReminderScheduler } from "../src/server/reminder-scheduler.js";
import { SceneExecutionRepository } from "../src/server/scene-execution-repository.js";
import { SceneService } from "../src/server/scene-service.js";
import { SettingsRepository } from "../src/server/settings-repository.js";
import { createMemoryTransportPair } from "../src/server/transports/memory-transport.js";
import { verifyVirtualCare } from "./verify-virtual-care.mjs";

async function waitFor(predicate, message, timeoutMs = 1_500) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt >= timeoutMs) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

export async function verifyVirtualTab5() {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-virtual-tab5-"));
  const petRoot = path.join(root, "pets");
  const petDirectory = path.join(petRoot, "virtual-pet");
  await mkdir(petDirectory, { recursive: true });
  const spritesheet = await sharp({
    create: {
      width: 1536,
      height: 2288,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  }).webp({ lossless: true }).toBuffer();
  await Promise.all([
    writeFile(path.join(petDirectory, "pet.json"), JSON.stringify({
      id: "virtual-pet",
      displayName: "Virtual Pet",
      description: "离线验收使用的临时 V2 Pet",
      spriteVersionNumber: 2,
      spritesheetPath: "spritesheet.webp",
    })),
    writeFile(path.join(petDirectory, "spritesheet.webp"), spritesheet),
  ]);

  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  const settings = new SettingsRepository(path.join(root, "settings.json"));
  await settings.save({
    assistant: {
      calendarEnabled: true,
      scenes: [{
        id: "start-work",
        label: "开始工作",
        icon: "work",
        actions: [
          { type: "set_macos_volume", value: 25 },
          { type: "start_focus", presetId: "standard" },
        ],
      }],
    },
  });
  const savedSettings = await settings.load();
  const store = new DeskStore({ assistant: savedSettings.assistant });
  const catalog = new PetCatalog(petRoot);
  let now = Date.now();
  const timers = new Set();
  const setTimer = (callback, delay) => {
    const timer = { callback, delay };
    timers.add(timer);
    return timer;
  };
  const clearTimer = (timer) => timers.delete(timer);
  const focusService = new FocusService({
    repository: new FocusRepository(path.join(root, "focus.json"), { now: () => now }),
    settings,
    store,
    now: () => now,
    setTimer,
    clearTimer,
  });
  const reminderScheduler = new ReminderScheduler({
    repository: new ReminderRepository(path.join(root, "reminders.json"), { now: () => now }),
    store,
    now: () => now,
    setTimer,
    clearTimer,
  });
  const sceneCalls = [];
  const sceneService = new SceneService({
    repository: new SceneExecutionRepository(path.join(root, "scene-executions.json"), {
      now: () => now,
    }),
    settings,
    store,
    now: () => now,
    macosActions: {
      openApp: async () => ({ message: "虚拟应用已打开" }),
      openMediaPreset: async () => ({ message: "虚拟媒体已打开" }),
      setVolume: async (value) => {
        sceneCalls.push({ type: "set_macos_volume", value });
        return { message: "虚拟 Mac 音量已调整" };
      },
    },
    deviceActions: {
      setVolume: async () => ({ message: "虚拟 Tab5 音量已调整" }),
      setBrightness: async () => ({ message: "虚拟 Tab5 亮度已调整" }),
    },
    focusService,
  });
  let calendarResult = {
    status: "ready",
    events: [{
      id: "virtual-calendar-event",
      title: "虚拟日程",
      startsAt: now + 8 * 60_000,
      endsAt: now + 38 * 60_000,
    }],
    allDayCount: 0,
    error: null,
    updatedAt: now,
  };
  const dailySummaryService = new DailySummaryService({
    reader: { read: async () => structuredClone(calendarResult) },
    settings,
    store,
    focusService,
    reminderScheduler,
    now: () => now,
    setTimer,
    clearTimer,
  });
  const decisions = [];
  const bridge = {
    decideApproval: async (requestId, decision) => {
      decisions.push({ requestId, decision });
      store.resolveApproval(requestId, decision);
    },
  };
  const hub = new DeviceHub({
    store,
    bridge,
    catalog,
    settings,
    credentials,
    focusService,
    reminderScheduler,
    sceneService,
  });
  const devices = [];

  try {
    await catalog.refresh();
    await focusService.start();
    await reminderScheduler.start();
    await sceneService.start();
    await dailySummaryService.start();
    await hub.start();

    const offer = hub.createPairingOffer();
    const usb = createMemoryTransportPair({ kind: "usb" });
    const bridgeUsb = hub.attachTransport(usb.left);
    const usbCommands = [];
    let pairedSecret = null;
    let latestSnapshot = null;
    const deviceUsb = new DeviceSession({
      role: "device",
      transport: usb.right,
      deviceId: "virtual-tab5",
      pairingCode: offer.code,
      commandHandler: async (command) => {
        usbCommands.push(command);
        return { accepted: true };
      },
    });
    devices.push(deviceUsb);
    deviceUsb.on("paired", ({ secret }) => { pairedSecret = secret; });
    deviceUsb.on("snapshot", (snapshot) => { latestSnapshot = snapshot; });
    deviceUsb.start();

    await waitFor(
      () => bridgeUsb.ready && deviceUsb.ready && pairedSecret && latestSnapshot,
      "虚拟 Tab5 未能通过 USB 配对并收到初始快照",
    );
    assert.equal(await credentials.getSecret("virtual-tab5"), pairedSecret);
    assert.equal(latestSnapshot.pet.selectedId, "codex-core");
    assert.equal(
      latestSnapshot.pet.available.some((pet) => pet.id === "virtual-pet"),
      true,
    );

    deviceUsb.sendCommand("telemetry.update", {
      batteryPercent: 73,
      charging: true,
      wifiRssi: -55,
    }, randomUUID());
    deviceUsb.sendCommand("pet.select", { petId: "virtual-pet" }, randomUUID());
    deviceUsb.sendCommand("state.preview", { animation: "review" }, randomUUID());
    await waitFor(
      () =>
        store.snapshot().telemetry.batteryPercent === 73 &&
        store.snapshot().pet.selectedId === "virtual-pet" &&
        store.snapshot().presentation.animation === "review",
      "虚拟 Tab5 遥测、Pet 或状态预览未同步到 Bridge",
    );

    hub.provisionWifi("virtual-tab5", {
      ssid: "Virtual Lab",
      password: "temporary-test-only",
      bridgeHost: "192.168.1.20",
      bridgePort: 4318,
    });
    await waitFor(() => usbCommands.length === 1, "虚拟 Tab5 未收到加密 Wi-Fi 配置命令");
    assert.equal(usbCommands[0].command, "wifi.provision");

    const wifi = createMemoryTransportPair({ kind: "wifi" });
    const bridgeWifi = hub.attachTransport(wifi.left);
    const deviceWifi = new DeviceSession({
      role: "device",
      transport: wifi.right,
      deviceId: "virtual-tab5",
      secret: pairedSecret,
    });
    devices.push(deviceWifi);
    let wifiApproval = null;
    let latestWifiSnapshot = null;
    const commandResults = [];
    deviceWifi.on("snapshot", (snapshot) => {
      wifiApproval = snapshot.approval;
      latestWifiSnapshot = snapshot;
    });
    deviceWifi.on("event", (event) => {
      if (event?.event === "command.result") commandResults.push(event);
    });
    deviceWifi.start();
    await waitFor(
      () => bridgeWifi.ready && deviceWifi.ready && hub.listDevices()[0]?.transports.length === 2,
      "虚拟 Tab5 未能使用配对密钥建立 Wi-Fi 会话",
    );
    assert.deepEqual(hub.listDevices()[0].transports, ["usb", "wifi"]);

    const focusStartId = "virtual-focus-start-0001";
    deviceUsb.sendCommand("focus.start", { presetId: "standard" }, focusStartId);
    await waitFor(
      () => focusService.snapshot().status === "focusing",
      "虚拟 Tab5 未能开始专注",
    );
    deviceWifi.sendCommand("focus.start", { presetId: "standard" }, focusStartId);
    await waitFor(
      () => commandResults.some(event => event.commandId === focusStartId && event.ok && event.result?.duplicate),
      "虚拟 Tab5 未收到重复专注命令的确认",
    );
    assert.equal(focusService.snapshot().status, "focusing");

    const focusPauseId = "virtual-focus-pause-0001";
    deviceWifi.sendCommand("focus.pause", {}, focusPauseId);
    await waitFor(() => focusService.snapshot().status === "paused", "虚拟 Tab5 未能暂停专注");
    await waitFor(
      () => commandResults.some((event) => event.commandId === focusPauseId && event.ok),
      "虚拟 Tab5 专注暂停结果未完成",
    );
    const pausedRemainingMs = focusService.snapshot().remainingMs;
    focusService.close();
    await focusService.start();
    assert.equal(focusService.snapshot().status, "paused");
    assert.equal(focusService.snapshot().remainingMs, pausedRemainingMs);
    deviceWifi.sendCommand("focus.resume", {}, "virtual-focus-resume-0001");
    await waitFor(() => focusService.snapshot().status === "focusing", "虚拟 Tab5 未能恢复专注");
    deviceWifi.sendCommand("focus.stop", {}, "virtual-focus-stop-0001");
    await waitFor(() => focusService.snapshot().status === "idle", "虚拟 Tab5 未能结束专注");

    const reminderDueAt = now + 60_000;
    const reminderCreateId = "virtual-reminder-create-0001";
    deviceUsb.sendCommand("reminder.create", {
      text: "虚拟提醒",
      dueAt: reminderDueAt,
    }, reminderCreateId);
    await waitFor(() => reminderScheduler.list().length === 1, "虚拟 Tab5 未能创建提醒");
    deviceWifi.sendCommand("reminder.create", {
      text: "虚拟提醒",
      dueAt: reminderDueAt,
    }, reminderCreateId);
    await waitFor(
      () => commandResults.some(event => event.commandId === reminderCreateId && event.ok && event.result?.duplicate),
      "虚拟 Tab5 未收到重复提醒命令的确认",
    );
    assert.equal(reminderScheduler.list().length, 1);
    const reminderId = reminderScheduler.list()[0].id;
    reminderScheduler.close();
    now = reminderDueAt + 1_000;
    await reminderScheduler.start();
    assert.equal(reminderScheduler.list()[0].status, "fired");
    const reminderSnoozeId = "virtual-reminder-snooze-0001";
    deviceWifi.sendCommand("reminder.snooze", {
      reminderId,
      option: "10m",
    }, reminderSnoozeId);
    await waitFor(
      () => reminderScheduler.list()[0]?.status === "pending" && reminderScheduler.list()[0]?.snoozeCount === 1,
      "虚拟 Tab5 未能稍后提醒",
    );
    await waitFor(
      () => commandResults.some((event) => event.commandId === reminderSnoozeId && event.ok),
      "虚拟 Tab5 提醒推迟结果未完成",
    );
    reminderScheduler.close();
    await reminderScheduler.start();
    assert.equal(reminderScheduler.list()[0].snoozeCount, 1);
    deviceWifi.sendCommand("reminder.complete", {
      reminderId,
    }, "virtual-reminder-complete-0001");
    await waitFor(() => reminderScheduler.list().length === 0, "虚拟 Tab5 未能完成提醒");

    assert.equal(store.snapshot().assistant.calendar.status, "ready");
    calendarResult = {
      status: "denied",
      events: [],
      allDayCount: 0,
      error: "日历权限已拒绝",
      updatedAt: now,
    };
    await dailySummaryService.refresh();
    assert.equal(store.snapshot().assistant.calendar.status, "denied");
    assert.equal(focusService.available, true);
    assert.equal(reminderScheduler.available, true);

    store.upsertThread({
      id: "virtual-codex-thread",
      name: "虚拟 Codex 工作",
      status: { type: "active", activeFlags: ["waitingOnUserInput"] },
      pendingUserInput: true,
      updatedAt: now,
      turns: [],
    });
    await waitFor(
      () => store.snapshot().assistant.event?.type === "codex.needs-input",
      "虚拟 Tab5 未收到有限 Codex 工作事件",
    );

    const sceneCommandId = "virtual-scene-run-0001";
    deviceUsb.sendCommand("scene.run", { sceneId: "start-work" }, sceneCommandId);
    deviceWifi.sendCommand("scene.run", { sceneId: "start-work" }, sceneCommandId);
    await waitFor(
      () => sceneService.recentExecutions()[0]?.status === "succeeded",
      "虚拟 Tab5 未能执行桌面场景",
    );
    assert.equal(sceneService.recentExecutions().length, 1);
    assert.deepEqual(sceneCalls, [{ type: "set_macos_volume", value: 25 }]);
    assert.equal(focusService.snapshot().status, "focusing");
    await focusService.stopFocus({ commandId: "virtual-scene-focus-stop-0001" });

    await waitFor(
      () => latestWifiSnapshot?.assistant?.event?.type === "codex.needs-input",
      "虚拟 Tab5 未同步 v0.5 助理快照",
    );
    const observedCodexEventType = latestWifiSnapshot.assistant.event.type;
    assert.equal(latestWifiSnapshot.task, null);
    assert.deepEqual(latestWifiSnapshot.tasks, []);
    store.patchThread("virtual-codex-thread", {
      pendingUserInput: false,
      status: { type: "idle" },
    });

    const corruptReminderPath = path.join(root, "corrupt-reminders.json");
    await writeFile(corruptReminderPath, "{broken", "utf8");
    const corruptScheduler = new ReminderScheduler({
      repository: new ReminderRepository(corruptReminderPath, { now: () => now }),
      store: new DeskStore(),
      now: () => now,
      setTimer,
      clearTimer,
    });
    await assert.rejects(() => corruptScheduler.start(), SyntaxError);
    assert.equal(await readFile(corruptReminderPath, "utf8"), "{broken");

    let installedResource = null;
    deviceWifi.on("resourceInstalled", (manifest) => {
      installedResource = manifest;
    });
    deviceWifi.requestResource("virtual-pet");
    await waitFor(
      () => installedResource !== null && deviceWifi.resourceCache.get("virtual-pet") !== null,
      "最大规格 V2 Pet 未能通过加密 Wi-Fi 安装到虚拟 Tab5",
      30_000,
    );
    const cachedResource = deviceWifi.resourceCache.get("virtual-pet");
    assert.equal(installedResource.bytes, 28_114_944);
    assert.equal(cachedResource.data.length, 28_114_944);
    assert.match(installedResource.sha256, /^[a-f0-9]{64}$/);

    store.addApproval({
      id: "virtual-approval",
      rpcId: "virtual-rpc",
      threadId: "virtual-thread",
      kind: "command",
      title: "Codex 请求执行命令",
      command: "npm test",
      displayDetail: "npm test",
      deviceDetail: "npm test",
      reason: "验证虚拟设备审批链路",
      requestedPermissions: {},
      availableDecisions: ["accept", "decline"],
      safeToApprove: true,
      deviceSafeToApprove: true,
    });
    await waitFor(
      () => wifiApproval?.id === "virtual-approval",
      "虚拟 Tab5 未收到审批快照",
    );
    deviceWifi.sendCommand("approval.decide", {
      requestId: "virtual-approval",
      decision: "decline",
    }, randomUUID());
    await waitFor(() => decisions.length === 1, "虚拟 Tab5 审批决定未返回 Bridge");
    assert.deepEqual(decisions, [{ requestId: "virtual-approval", decision: "decline" }]);

    deviceUsb.close();
    await waitFor(
      () => hub.listDevices()[0]?.primaryTransport === "wifi",
      "USB 断开后虚拟 Tab5 未切换到 Wi-Fi 主链路",
    );

    return {
      pairing: "single-use-usb",
      authenticated: true,
      encryptedSession: true,
      transportsBeforeUsbDisconnect: ["usb", "wifi"],
      primaryTransportAfterUsbDisconnect: "wifi",
      telemetry: {
        batteryPercent: store.snapshot().telemetry.batteryPercent,
        charging: store.snapshot().telemetry.charging,
      },
      petSelection: store.snapshot().pet.selectedId,
      customPetResource: {
        bytes: installedResource.bytes,
        sha256: installedResource.sha256,
        installedOver: "wifi",
      },
      previewAnimation: store.snapshot().presentation.animation,
      approvalDecision: decisions[0].decision,
      credentialsIsolated: root.startsWith(os.tmpdir()),
      assistant: {
        focusRestartRecovered: pausedRemainingMs > 0,
        reminderRestartRecovered: true,
        reminderTimeJumpFired: true,
        duplicateCommandsSuppressed: sceneService.recentExecutions().length === 1,
        sceneSteps: sceneService.recentExecutions()[0].steps.map((step) => step.type),
        calendarReadyThenDenied: store.snapshot().assistant.calendar.status === "denied",
        calendarFailureIsolated: focusService.available && reminderScheduler.available,
        codexEventType: observedCodexEventType,
        deviceTaskListHidden: latestWifiSnapshot.task === null && latestWifiSnapshot.tasks.length === 0,
        corruptStorageRejected: true,
        commandResults: commandResults.filter((event) => event.ok).length,
      },
      care: await verifyVirtualCare(),
    };
  } finally {
    for (const device of devices) device.close();
    await hub.close();
    dailySummaryService.close();
    sceneService.close();
    focusService.close();
    reminderScheduler.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await verifyVirtualTab5();
  process.stdout.write(`虚拟 Tab5 端到端验收通过\n${JSON.stringify(report, null, 2)}\n`);
}
