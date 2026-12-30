import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DeviceSession } from "../src/server/device-session.js";
import { compactDesktopAssistant, DeviceHub } from "../src/server/device-hub.js";
import {
  DeviceCredentialRepository,
  PairingCodeManager,
} from "../src/server/device-credential-repository.js";
import { PetCatalog } from "../src/server/pet-catalog.js";
import { DeskStore } from "../src/server/desk-store.js";
import { SettingsRepository } from "../src/server/settings-repository.js";
import { createMemoryTransportPair } from "../src/server/transports/memory-transport.js";
import {
  AtomicPetResourceCache,
  createDeviceInfo,
  createPetResourceManifest,
  createResourceChunks,
} from "../src/shared/device-protocol.js";

const passthroughDeviceConverter = async ({ data }) => ({
  data: Buffer.from(data),
  sha256: "a".repeat(64),
  bytes: data.length,
});

test("standalone agent provisioning is encrypted USB-only and projects no credentials", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-standalone-usb-"));
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  const secret = "6".repeat(64);
  await credentials.pair({ deviceId: "tab5-agent", secret });
  const hub = new DeviceHub({ store: new DeskStore(), bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets"), { deviceAssetConverter: passthroughDeviceConverter }),
    settings: new SettingsRepository(path.join(root, "settings.json")), credentials });
  await hub.start();
  t.after(() => hub.close());
  const transports = createMemoryTransportPair({ kind: "usb" });
  const wire = [];
  const send = transports.left.send.bind(transports.left);
  transports.left.send = (line) => { wire.push(line); return send(line); };
  const bridgeSession = hub.attachTransport(transports.left);
  const received = [];
  const device = new DeviceSession({ role: "device", transport: transports.right, deviceId: "tab5-agent", secret,
    commandHandler: async (command) => {
      received.push(command);
      if (command.command === "life.inspire") return { accepted: true };
      if (command.command === "life.idea") return { version: 1, generation: 19, saved: true };
      if (command.command === "life.reserve" || command.command === "life.query") return {
        version: 1, generation: 18, revision: 2, saved: command.command !== "life.query", matched: true,
        event: command.event, state: 1, until: 1800030000, secret: "strip",
      };
      if (command.command === "agent.status") return { lifeSaved: true, lifePose: 3, lifeRoom: -2, lifeRead: 12, lifeInspiration: true,
        lifeActivity: "画画", lifeStoreError: 0, lifeCommitted: 8, lifeDmaBlock: 9836,
        lifeBackup: 42, lifeBoats: 1, lifeFold: 23, lifeGames: 2, lifePairs: 3,
        lifePanel: { seed: 22, motif: 2, palette: 1, stars: 0, finished: 1800000000, secret: "strip" },
        lifeClock: "wrong", lifeExtra: "untrusted", deepseekApiKey: "hidden" };
      return { enabled: true, configured: true, deepseekApiKey: "do-not-return", context: "private-context" };
    } });
  t.after(() => device.close());
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready);
  const result = await hub.standaloneAgentCommand("tab5-agent", "agent.configure", {
    configuration: { enabled: true, deepseekApiKey: "test-deepseek-secret", speechApiKey: "test-speech-secret" } });
  assert.deepEqual(result, { enabled: true, configured: true });
  assert.equal(received[0].configuration.deepseekApiKey, "test-deepseek-secret");
  assert.equal(wire.join("\n").includes("test-deepseek-secret"), false);
  assert.equal(wire.join("\n").includes("test-speech-secret"), false);
  assert.deepEqual(await hub.standaloneAgentCommand("tab5-agent", "agent.status"),
    { lifeSaved: true, lifePose: 3, lifeActivity: "画画", lifeStoreError: 0, lifeCommitted: 8, lifeDmaBlock: 9836,
      lifeRead: 12, lifeInspiration: true,
      lifeBackup: 42, lifeBoats: 1, lifeFold: 23, lifeGames: 2, lifePairs: 3,
      lifePanel: { seed: 22, motif: 2, palette: 1, stars: 0, finished: 1800000000 } });
  assert.equal(await hub.offerInspiration("tab5-agent", 1, "whale"), true);
  assert.equal(received.at(-1).idea, "whale");
  assert.equal(wire.join("\n").includes("whale"), false);
  assert.equal(await hub.offerInspiration("tab5-agent", 1, "anything"), false);
  assert.equal(await hub.offerInspiration("tab5-agent", -1, "star"), false);
  await assert.rejects(() => hub.standaloneAgentCommand("tab5-agent", "life.inspire"), /无效/);
  const event = "0123456789abcdef0123456789abcdef";
  const at = 1800000000;
  const reserve = { event, at, expected: 1 };
  const accepted = { saved: true, generation: 18, revision: 2, matched: true, event, state: 1, until: 1800030000 };
  assert.deepEqual(await hub.lifeAction("tab5-agent", "reserve", reserve), accepted);
  assert.equal(received.at(-1).version, 1);
  assert.deepEqual(await hub.lifeAction("tab5-agent", "query", { event }), { ...accepted, saved: false });
  const idea = { title: "想听听月亮的声音", need: 3, aim: 0, expected: 2, at };
  assert.deepEqual(await hub.lifeAction("tab5-agent", "idea", idea), { saved: true, generation: 19 });
  const before = received.length;
  for (const [op, invalid] of [["reserve", { ...reserve, event: "bad" }], ["query", reserve], ["life.idea", idea],
    ["idea", { ...idea, tool: "open" }], ["idea", { ...idea, title: "a/b" }], ["idea", { ...idea, need: 0 }],
    ["release", { ...reserve, expected: -1 }]]) assert.equal(await hub.lifeAction("tab5-agent", op, invalid), null);
  assert.equal(received.length, before);
  assert.ok([event, idea.title, "life.reserve"].every(value => !wire.join("\n").includes(value)));
  await assert.rejects(() => hub.standaloneAgentCommand("tab5-agent", "life.reserve", reserve), /无效/);
  device.close();
  assert.equal(await hub.lifeAction("tab5-agent", "query", { event }), null);
  await assert.rejects(() => hub.standaloneAgentCommand("tab5-agent", "agent.status"), /USB/);
  assert.equal(await hub.offerInspiration("tab5-agent", 1, "star"), false);
});

test("device assistant hides all Codex completions before applying notification limits", () => {
  const completions = Array.from({ length: 6 }, (_, index) => ({
    id: `completed-${index}`,
    type: "codex.completed",
    title: index ? "普通任务完成" : "You are an expert at upholding safety",
  }));
  const retainedTypes = [
    "reminder.due", "focus.completed", "focus.rest-completed",
    "calendar.upcoming", "codex.needs-input", "codex.blocked",
  ];
  for (const lowBandwidth of [false, true]) {
    for (const type of retainedTypes) {
      const notification = { id: type, type, title: "保留提示" };
      const assistant = { event: completions[0], notifications: [...completions, notification] };
      const original = structuredClone(assistant);
      const compacted = compactDesktopAssistant(assistant, { lowBandwidth });
      assert.equal(compacted.event, null);
      assert.deepEqual(compacted.notifications.map(({ type }) => type), [type]);
      assert.deepEqual(assistant, original, "Mac state must remain intact");
      assert.equal(compactDesktopAssistant({ event: notification }, { lowBandwidth }).event.type, type);
    }
  }
});

test("BLE assistant snapshot keeps live data while removing low-priority payload", () => {
  const assistant = {
    weather: {
      hourly: Array.from({ length: 4 }, (_, index) => ({
        time: index,
        temperatureC: 20 + index,
        weatherCode: 1,
      })),
    },
    media: {
      album: "专辑",
      lyricLines: Array.from({ length: 5 }, (_, index) => ({
        startMs: index * 1_000,
        text: "歌词".repeat(30),
        active: index === 2,
      })),
    },
    clipboard: {
      items: Array.from({ length: 3 }, (_, index) => ({
        id: String(index),
        preview: `剪贴板 ${index}`,
      })),
    },
    macStatus: {
      cpuPercent: 12,
      memoryPercent: 34,
      memoryUsedBytes: 1_000,
      memoryTotalBytes: 2_000,
      diskPercent: 56,
      diskFreeBytes: 3_000,
      batteryPercent: 78,
      charging: true,
      ipAddress: "192.0.2.1",
      uptimeSeconds: 4_000,
    },
    notifications: Array.from({ length: 3 }, (_, index) => ({
      id: String(index),
      title: `通知 ${index}`,
      detail: "详情",
    })),
  };

  const compacted = compactDesktopAssistant(assistant, { lowBandwidth: true });
  assert.equal(compacted.weather.hourly.length, 2);
  assert.equal(compacted.media.album, "");
  assert.equal(compacted.media.lyricLines.length, 3);
  assert.equal(Array.from(compacted.media.lyricLines[0].text).length, 36);
  assert.equal(compacted.clipboard.items.length, 1);
  assert.equal(compacted.notifications.length, 1);
  assert.equal(compacted.notifications[0].detail, "");
  assert.equal(compacted.macStatus.cpuPercent, 12);
  assert.equal(Object.hasOwn(compacted.macStatus, "memoryUsedBytes"), false);
  assert.equal(Object.hasOwn(compacted.macStatus, "ipAddress"), false);
});

test("BLE snapshots skip progress-only refreshes while keeping song and lyric changes immediate", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-ble-snapshot-"));
  await mkdir(path.join(root, "pets"));
  const secret = "7".repeat(64);
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  await credentials.pair({ deviceId: "tab5-ble-snapshot", secret });
  const store = new DeskStore();
  const hub = new DeviceHub({
    store,
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets"), {
      deviceAssetConverter: passthroughDeviceConverter,
    }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());

  const transports = createMemoryTransportPair({ kind: "ble" });
  const bridgeSession = hub.attachTransport(transports.left);
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "tab5-ble-snapshot",
    secret,
    deviceInfo: createDeviceInfo({ firmwareVersion: "0.5.0" }),
  });
  t.after(() => device.close());
  const snapshots = [];
  device.on("snapshot", (snapshot) => snapshots.push(snapshot));
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready && snapshots.length === 1);

  store.setAssistant({
    media: {
      status: "playing",
      title: "第一首歌",
      artist: "歌手",
      durationMs: 180_000,
      positionMs: 1_000,
      lyricsStatus: "synced",
      lyricLines: [{ startMs: 0, text: "第一句", active: true }],
      updatedAt: 1_000,
    },
  });
  await waitFor(() => snapshots.at(-1)?.assistant?.media?.title === "第一首歌");
  const afterSongChange = snapshots.length;

  store.setAssistant({ media: { positionMs: 2_500, updatedAt: 2_500 } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(snapshots.length, afterSongChange);

  store.setAssistant({ media: { positionMs: 5_100, updatedAt: 5_100 } });
  await waitFor(() => snapshots.length === afterSongChange + 1);
  assert.equal(snapshots.at(-1).assistant.media.positionMs, 5_100);

  store.setAssistant({
    media: {
      positionMs: 5_500,
      lyricLines: [{ startMs: 5_000, text: "第二句", active: true }],
      updatedAt: 5_500,
    },
  });
  await waitFor(() => snapshots.at(-1)?.assistant?.media?.lyricLines?.[0]?.text === "第二句");
});

test("legacy firmware keeps its task snapshot and does not receive v0.5 assistant fields", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-legacy-"));
  await mkdir(path.join(root, "pets"));
  const secret = "f".repeat(64);
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  await credentials.pair({ deviceId: "legacy-tab5", secret });
  const store = new DeskStore();
  store.replaceThreads([{
    id: "legacy-task",
    name: "旧固件任务",
    updatedAt: Date.now(),
    status: { type: "active", activeFlags: [] },
    turns: [],
  }]);
  const hub = new DeviceHub({
    store,
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets"), {
      deviceAssetConverter: passthroughDeviceConverter,
    }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());

  const transports = createMemoryTransportPair({ kind: "usb" });
  const bridgeSession = hub.attachTransport(transports.left);
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "legacy-tab5",
    secret,
    deviceInfo: createDeviceInfo({ firmwareVersion: "0.4.0" }),
    nonceFactory: () => "legacy_device_nonce_1234",
  });
  t.after(() => device.close());
  let received = null;
  device.on("snapshot", (snapshot) => { received = snapshot; });
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready && received !== null);
  assert.equal(received.task.title, "旧固件任务");
  assert.equal(received.tasks.length, 1);
  assert.equal(Object.hasOwn(received, "assistant"), false);
});

async function waitFor(predicate, timeoutMs = 750) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("Timed out waiting for hub state");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function makeV2Webp(bytes = 30) {
  const file = Buffer.alloc(bytes);
  file.write("RIFF", 0, "ascii");
  file.writeUInt32LE(file.length - 8, 4);
  file.write("WEBP", 8, "ascii");
  file.write("VP8X", 12, "ascii");
  file.writeUInt32LE(10, 16);
  file.writeUIntLE(1536 - 1, 24, 3);
  file.writeUIntLE(2288 - 1, 27, 3);
  return file;
}

test("USB pairing provisions a secret and authenticated device commands update the Bridge store", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-"));
  await mkdir(path.join(root, "pets"));
  const store = new DeskStore();
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  const pairingCodes = new PairingCodeManager({ randomCode: () => 123456 });
  const bridge = { decideApproval: async () => null };
  const focusCommands = [];
  const focusService = {
    available: true,
    execute: async (action, args, options) => {
      focusCommands.push({ action, args, options });
      return { ok: true };
    },
  };
  const reminderCommands = [];
  const reminderScheduler = {
    available: true,
    execute: async (action, args, options) => {
      reminderCommands.push({ action, args, options });
      return { ok: true };
    },
  };
  const sceneCommands = [];
  const sceneService = {
    available: true,
    run: async (sceneId, options) => {
      sceneCommands.push({ sceneId, options });
      return { ok: true };
    },
  };
  const desktopCommands = [];
  const thumbnailData = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const desktopInformationService = {
    available: true,
    mediaControl: async (action) => {
      desktopCommands.push({ type: "media", action });
      return { ok: true };
    },
    copyClipboard: async (clipboardId) => {
      desktopCommands.push({ type: "clipboard", clipboardId });
      return { ok: true };
    },
    clipboardThumbnail: async (clipboardId) => ({
      clipboardId,
      data: thumbnailData,
      width: 176,
      height: 72,
      sha256: "b".repeat(64),
    }),
  };
  const hub = new DeviceHub({
    store,
    bridge,
    catalog: new PetCatalog(path.join(root, "pets"), { deviceAssetConverter: passthroughDeviceConverter }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
    pairingCodes,
    focusService,
    reminderScheduler,
    sceneService,
    desktopInformationService,
  });
  await hub.start();
  t.after(() => hub.close());

  const offer = hub.createPairingOffer();
  const transports = createMemoryTransportPair({ kind: "usb" });
  const bridgeSession = hub.attachTransport(transports.left);
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "core-s3-1",
    pairingCode: offer.code,
    nonceFactory: () => "device_nonce_1234567890",
  });
  t.after(() => device.close());
  let provisionedSecret = null;
  let lastDeviceSnapshot = null;
  const thumbnailEvents = [];
  device.on("paired", ({ secret }) => { provisionedSecret = secret; });
  device.on("snapshot", (snapshot) => { lastDeviceSnapshot = snapshot; });
  device.on("event", (event) => {
    if (event.event?.startsWith("clipboard.thumbnail.")) thumbnailEvents.push(event);
  });
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready && provisionedSecret !== null);

  store.replaceThreads([{
    id: "private-work-thread",
    name: "不应常驻下发的任务标题",
    updatedAt: Date.now(),
    status: { type: "active", activeFlags: [] },
    turns: [],
  }]);
  await waitFor(() => lastDeviceSnapshot?.revision === store.revision);
  assert.equal(lastDeviceSnapshot.task, null);
  assert.deepEqual(lastDeviceSnapshot.tasks, []);
  assert.equal(lastDeviceSnapshot.assistant.focus.status, "idle");

  store.handleNotification("thread/status/changed", {
    threadId: "private-work-thread",
    status: { type: "idle" },
  });
  store.handleCodexHook({
    version: 1,
    event: "Stop",
    sessionId: "private-work-thread",
    turnId: "completed-turn",
    occurredAt: Date.now(),
  });
  await waitFor(() => lastDeviceSnapshot?.revision === store.revision);
  assert.equal(store.snapshot().assistant.event.type, "codex.completed");
  assert.equal(lastDeviceSnapshot.assistant.event, null);
  assert.deepEqual(lastDeviceSnapshot.assistant.notifications, []);
  assert.equal(lastDeviceSnapshot.presentation.state, "ready");
  assert.equal(lastDeviceSnapshot.presentation.animation, "idle");

  store.setAssistant({
    media: {
      status: "playing",
      title: "歌".repeat(80),
      artist: "歌手".repeat(40),
      album: "专辑".repeat(40),
      durationMs: 180_000,
      positionMs: 30_000,
      lyricsStatus: "synced",
      lyricLines: Array.from({ length: 5 }, (_, index) => ({
        startMs: index * 3_000,
        text: "歌词".repeat(60),
        active: index === 2,
      })),
    },
    clipboard: {
      status: "ready",
      source: "tiez",
      items: Array.from({ length: 10 }, (_, index) => ({
        id: `${index}`.padStart(16, "0"),
        preview: "剪贴板".repeat(80),
        kind: index === 0 ? "image" : "text",
        capturedAt: Date.now(),
      })),
    },
  });
  for (let index = 0; index < 4; index += 1) {
    store.addAssistantEvent({
      id: `desktop-summary-cap-test-${index}`,
      type: "focus.completed",
      title: "完成标题".repeat(30),
      detail: "完成详情".repeat(60),
      occurredAt: Date.now() + index,
      actions: ["dismiss"],
    });
  }
  await waitFor(() => lastDeviceSnapshot?.assistant?.notifications?.length === 3, 2_000);
  assert.equal(Array.from(lastDeviceSnapshot.assistant.media.title).length, 32);
  assert.equal(Array.from(lastDeviceSnapshot.assistant.media.lyricLines[0].text).length, 72);
  assert.equal(lastDeviceSnapshot.assistant.clipboard.source, "tiez");
  assert.equal(lastDeviceSnapshot.assistant.clipboard.items.length, 10);
  assert.equal(lastDeviceSnapshot.assistant.clipboard.items[0].kind, "image");
  assert.equal(Array.from(lastDeviceSnapshot.assistant.clipboard.items[0].preview).length, 64);
  await waitFor(() => thumbnailEvents.at(-1)?.event === "clipboard.thumbnail.end");
  assert.deepEqual(thumbnailEvents.map((event) => event.event), [
    "clipboard.thumbnail.begin",
    "clipboard.thumbnail.chunk",
    "clipboard.thumbnail.end",
  ]);
  assert.equal(thumbnailEvents[1].data, thumbnailData.toString("base64"));
  assert.equal(Array.from(lastDeviceSnapshot.assistant.notifications[0].detail).length, 36);
  assert.equal(lastDeviceSnapshot.assistant.notifications.some(
    ({ id }) => id === lastDeviceSnapshot.assistant.event.id,
  ), false);

  store.setAssistant({
    media: {
      status: "playing",
      title: "测试（现场版）",
      artist: "歌手",
      album: "专辑",
      durationMs: 180_000,
      positionMs: 31_000,
      lyricsStatus: "synced",
      lyricLines: [{ startMs: 30_000, text: "别怕黑夜（我在）…", active: true }],
    },
  });
  await waitFor(() => lastDeviceSnapshot?.assistant?.media?.positionMs === 31_000);
  assert.equal(lastDeviceSnapshot.assistant.media.title, "测试(现场版)");
  assert.equal(lastDeviceSnapshot.assistant.media.lyricLines[0].text, "别怕黑夜(我在)...");

  store.addApproval({
    id: "approval-compact-1",
    rpcId: 99,
    threadId: "approval-thread",
    kind: "command",
    title: "Codex 请求执行命令",
    command: "npm test",
    displayDetail: "npm test",
    deviceDetail: "npm test",
    reason: "运行测试",
    requestedPermissions: {
      fileSystem: { write: ["/private/project"] },
    },
    availableDecisions: ["accept", "decline"],
    safeToApprove: true,
    deviceSafeToApprove: true,
  });
  await waitFor(() => lastDeviceSnapshot?.approval?.id === "approval-compact-1");
  assert.equal(lastDeviceSnapshot.approval.detail, "npm test");
  assert.equal(lastDeviceSnapshot.approval.safeToApprove, true);
  assert.equal(Object.hasOwn(lastDeviceSnapshot.approval, "requestedPermissions"), false);

  store.resolveApproval("approval-compact-1", "resolved-elsewhere");
  store.addApproval({
    id: "approval-complex-1",
    rpcId: 100,
    threadId: "approval-thread",
    kind: "permission",
    title: "Codex 请求额外权限",
    displayDetail: "读写很多路径",
    deviceDetail: "读写很多路径",
    reason: "需要复杂权限",
    availableDecisions: ["accept", "decline"],
    safeToApprove: true,
    deviceSafeToApprove: false,
  });
  await waitFor(() => lastDeviceSnapshot?.approval?.id === "approval-complex-1");
  assert.equal(lastDeviceSnapshot.approval.safeToApprove, false);
  assert.deepEqual(lastDeviceSnapshot.approval.availableDecisions, ["decline"]);
  assert.equal(lastDeviceSnapshot.approval.detail, "详情较复杂，请在 Mac 端完整检查");
  store.resolveApproval("approval-complex-1", "decline");

  device.sendCommand("pet.select", { petId: "codex-core" }, randomUUID());
  device.sendCommand("telemetry.update", {
    batteryPercent: 63,
    charging: false,
    wifiRssi: -61,
    temperatureC: 42.75,
  }, randomUUID());
  const focusCommandId = randomUUID();
  device.sendCommand("focus.start", { presetId: "standard" }, focusCommandId);
  const reminderCommandId = randomUUID();
  const reminderDueAt = Date.now() + 60_000;
  device.sendCommand("reminder.create", {
    text: "拿快递",
    dueAt: reminderDueAt,
  }, reminderCommandId);
  const sceneCommandId = randomUUID();
  device.sendCommand("scene.run", { sceneId: "start-work" }, sceneCommandId);
  device.sendCommand("media.control", { action: "play" }, randomUUID());
  device.sendCommand("clipboard.copy", { clipboardId: "0123456789abcdef" }, randomUUID());
  await waitFor(() => store.snapshot().telemetry.batteryPercent === 63);
  await waitFor(() => focusCommands.length === 1);
  await waitFor(() => reminderCommands.length === 1);
  await waitFor(() => sceneCommands.length === 1);
  await waitFor(() => desktopCommands.length === 2);
  assert.deepEqual(focusCommands[0], {
    action: "start",
    args: { presetId: "standard" },
    options: { commandId: focusCommandId },
  });
  assert.deepEqual(reminderCommands[0], {
    action: "create",
    args: { text: "拿快递", dueAt: reminderDueAt },
    options: { commandId: reminderCommandId },
  });
  assert.deepEqual(sceneCommands[0], {
    sceneId: "start-work",
    options: { commandId: sceneCommandId, deviceId: "core-s3-1" },
  });
  assert.deepEqual(desktopCommands, [
    { type: "media", action: "play" },
    { type: "clipboard", clipboardId: "0123456789abcdef" },
  ]);
  assert.equal(store.snapshot().telemetry.transport, "usb");
  assert.equal(store.snapshot().telemetry.temperatureC, 42.8);
  assert.equal(hub.listDevices()[0].primaryTransport, "usb");
  assert.equal(hub.listDevices()[0].deviceInfo.boardId, "m5stack-tab5-k145");
  assert.equal(hub.listDevices()[0].compatibility.status, "compatible");
  assert.equal(await credentials.getSecret("core-s3-1"), provisionedSecret);
});

test("Wi-Fi provisioning is sent only through an authenticated USB session", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-wifi-"));
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  await credentials.pair({ deviceId: "tab5-wifi-1", secret: "f".repeat(64) });
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets"), { deviceAssetConverter: passthroughDeviceConverter }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());

  const transports = createMemoryTransportPair({ kind: "usb" });
  const bridgeSession = hub.attachTransport(transports.left);
  const receivedCommands = [];
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "tab5-wifi-1",
    secret: "f".repeat(64),
    commandHandler: async (command) => {
      receivedCommands.push(command);
      return { accepted: true };
    },
  });
  t.after(() => device.close());
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready);

  assert.deepEqual(hub.provisionWifi("tab5-wifi-1", {
    ssid: "Desk Wi-Fi",
    password: "secret",
    bridgeHost: "192.168.1.20",
    bridgePort: 4318,
  }), { deviceId: "tab5-wifi-1", transport: "usb" });
  await waitFor(() => receivedCommands.length === 1);
  assert.deepEqual(receivedCommands[0], {
    command: "wifi.provision",
    commandId: receivedCommands[0].commandId,
    ssid: "Desk Wi-Fi",
    password: "secret",
    bridgeHost: "192.168.1.20",
    bridgePort: 4318,
  });
  assert.throws(() => hub.provisionWifi("tab5-wifi-1", {
    ssid: "Desk Wi-Fi",
    password: "secret",
    bridgeHost: "invalid host",
    bridgePort: 4318,
  }), /Wi-Fi 配置无效/);
});

test("desktop display prefers a capable USB session and correlates stream commands", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-display-"));
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  const secret = "7".repeat(64);
  await credentials.pair({ deviceId: "tab5-display-1", secret });
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets"), { deviceAssetConverter: passthroughDeviceConverter }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());

  const transports = createMemoryTransportPair({ kind: "usb" });
  const binaryFrames = [];
  transports.left.sendBinary = (frame) => {
    binaryFrames.push(frame);
    return true;
  };
  const bridgeSession = hub.attachTransport(transports.left);
  const commands = [];
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "tab5-display-1",
    secret,
    commandHandler: async (command) => {
      commands.push(command);
      return { streamId: command.streamId };
    },
  });
  t.after(() => device.close());
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready);

  const streamId = "0123456789abcdef";
  assert.deepEqual(await hub.startDesktopStream("tab5-display-1", { streamId, fps: 15 }), {
    deviceId: "tab5-display-1",
    streamId,
    transport: "usb",
    width: 1280,
    height: 720,
    fps: 15,
  });
  const frameResult = hub.sendDesktopFrame(
    "tab5-display-1",
    streamId,
    Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]),
  );
  assert.equal(frameResult.sent, true);
  assert.equal(frameResult.frameId, 1);
  assert.equal(binaryFrames.length, 1);
  assert.equal((await hub.stopDesktopStream("tab5-display-1", streamId)).stopped, true);
  assert.deepEqual(commands.map(({ command }) => command), [
    "display.stream.start",
    "display.stream.stop",
  ]);
});

test("native Tab5 pointer input uses authenticated control events instead of desktop frames", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-pointer-"));
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  const secret = "8".repeat(64);
  await credentials.pair({ deviceId: "tab5-pointer-1", secret });
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets"), { deviceAssetConverter: passthroughDeviceConverter }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());

  const transports = createMemoryTransportPair({ kind: "usb" });
  const bridgeSession = hub.attachTransport(transports.left);
  const commands = [];
  const pointerEvents = [];
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "tab5-pointer-1",
    secret,
    commandHandler: async (command) => {
      commands.push(command);
      return { streamId: command.streamId };
    },
  });
  device.on("heartbeat", ({ pointer }) => {
    if (pointer) pointerEvents.push(pointer);
  });
  t.after(() => device.close());
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready);

  const streamId = "1123456789abcdef";
  assert.deepEqual(await hub.startPointerInput("tab5-pointer-1", { streamId, fps: 45 }), {
    deviceId: "tab5-pointer-1",
    streamId,
    transport: "usb",
    width: 1280,
    height: 720,
    fps: 45,
  });
  assert.equal(hub.sendPointerInput("tab5-pointer-1", streamId, {
    x: 640,
    y: 360,
    buttons: 1,
    inside: true,
  }).sent, true);
  await waitFor(() => pointerEvents.length === 1);
  assert.deepEqual(pointerEvents[0], {
    streamId,
    x: 640,
    y: 360,
    buttons: 1,
    inside: true,
  });
  assert.equal((await hub.stopPointerInput("tab5-pointer-1", streamId)).stopped, true);
  assert.deepEqual(commands.map(({ command }) => command), [
    "pointer.input.start",
    "pointer.input.stop",
  ]);
});

test("native Tab5 pointer input falls back to BLE at a bounded rate", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-pointer-ble-"));
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  const secret = "6".repeat(64);
  await credentials.pair({ deviceId: "tab5-pointer-ble", secret });
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets"), { deviceAssetConverter: passthroughDeviceConverter }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());

  const transports = createMemoryTransportPair({ kind: "ble" });
  const bridgeSession = hub.attachTransport(transports.left);
  const commands = [];
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "tab5-pointer-ble",
    secret,
    commandHandler: async (command) => {
      commands.push(command);
      return { streamId: command.streamId, fps: command.fps };
    },
  });
  t.after(() => device.close());
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready);

  const streamId = "2123456789abcdef";
  assert.deepEqual(await hub.startPointerInput("tab5-pointer-ble", { streamId, fps: 45 }), {
    deviceId: "tab5-pointer-ble",
    streamId,
    transport: "ble",
    width: 1280,
    height: 720,
    fps: 15,
  });
  assert.equal(commands[0].fps, 15);
  assert.equal((await hub.stopPointerInput("tab5-pointer-ble", streamId)).stopped, true);
});

test("care device controls are correlated, bounded, and return previous values", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-care-"));
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  const secret = "9".repeat(64);
  await credentials.pair({ deviceId: "tab5-care-1", secret });
  const store = new DeskStore();
  const hub = new DeviceHub({
    store,
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets"), {
      deviceAssetConverter: passthroughDeviceConverter,
    }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());

  const transports = createMemoryTransportPair({ kind: "usb" });
  const bridgeSession = hub.attachTransport(transports.left);
  const received = [];
  const events = [];
  const snapshots = [];
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "tab5-care-1",
    secret,
    commandHandler: async (command) => {
      received.push(command);
      return {
        value: command.value,
        previousValue: command.command === "device.brightness.set" ? 50 : 30,
      };
    },
  });
  t.after(() => device.close());
  device.on("event", (event) => events.push(event));
  device.on("snapshot", (snapshot) => snapshots.push(snapshot));
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready);

  assert.deepEqual(await hub.setDeviceBrightness("tab5-care-1", 25), {
    deviceId: "tab5-care-1",
    command: "device.brightness.set",
    transport: "usb",
    value: 25,
    previousValue: 50,
  });
  assert.deepEqual(await hub.setDeviceVolume("tab5-care-1", 80), {
    deviceId: "tab5-care-1",
    command: "device.volume.set",
    transport: "usb",
    value: 80,
    previousValue: 30,
  });
  assert.deepEqual(
    received.map(({ command, value }) => ({ command, value })),
    [
      { command: "device.brightness.set", value: 25 },
      { command: "device.volume.set", value: 80 },
    ],
  );
  assert.throws(
    () => hub.setDeviceVolume("tab5-care-1", 101),
    /控制参数/,
  );

  store.setCare({ status: "listening" });
  await waitFor(() => snapshots.at(-1)?.presentation?.animation === "waiting");
  assert.equal(snapshots.at(-1).presentation.state, "needs-input");
  assert.deepEqual(hub.stopCareConversation(), { notifiedDevices: 1 });
  await waitFor(() => events.some(({ event }) => event === "care.stop"));
});

test("proactive camera capture uses the highest-priority USB/Wi-Fi session and correlates its result", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-camera-"));
  const secret = "c".repeat(64);
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  await credentials.pair({ deviceId: "tab5-camera-1", secret });
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets"), {
      deviceAssetConverter: passthroughDeviceConverter,
    }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());

  const received = { usb: [], wifi: [] };
  const devices = [];
  for (const kind of ["wifi", "usb"]) {
    const transports = createMemoryTransportPair({ kind });
    const bridgeSession = hub.attachTransport(transports.left);
    const device = new DeviceSession({
      role: "device",
      transport: transports.right,
      deviceId: "tab5-camera-1",
      secret,
      commandHandler: async (payload) => {
        received[kind].push(payload);
        return { captureId: `${kind}0123456789ab` };
      },
      nonceFactory: () => `device_nonce_${kind}_1234567890`,
    });
    devices.push(device);
    t.after(() => device.close());
    device.start();
    await waitFor(() => bridgeSession.ready && device.ready);
  }

  const results = [];
  hub.on("cameraCaptureResult", (result) => results.push(result));
  assert.equal(hub.primaryCameraDeviceId(), "tab5-camera-1");
  const request = hub.requestCameraCapture("tab5-camera-1", {
    reason: "scheduled",
  });
  assert.equal(request.transport, "usb");
  await waitFor(() => results.length === 1);

  assert.equal(received.usb.length, 1);
  assert.equal(received.wifi.length, 0);
  assert.equal(received.usb[0].command, "camera.capture");
  assert.equal(received.usb[0].reason, "scheduled");
  assert.deepEqual(results[0], {
    commandId: request.commandId,
    deviceId: "tab5-camera-1",
    ok: true,
    captureId: "usb0123456789ab",
    error: null,
  });
  assert.throws(
    () => hub.requestCameraCapture("tab5-camera-1", { reason: "invalid" }),
    /拍照原因/,
  );
});

test("global command deduplication prevents dual-link duplicate approval execution", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-dedupe-"));
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  await credentials.pair({ deviceId: "core-s3-1", secret: "e".repeat(64) });
  const decisions = [];
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: {
      decideApproval: async (requestId, decision) => {
        decisions.push({ requestId, decision });
      },
    },
    catalog: new PetCatalog(path.join(root, "pets"), { deviceAssetConverter: passthroughDeviceConverter }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());

  const usb = createMemoryTransportPair({ kind: "usb" });
  const wifi = createMemoryTransportPair({ kind: "wifi" });
  const bridgeUsb = hub.attachTransport(usb.left);
  const bridgeWifi = hub.attachTransport(wifi.left);
  const deviceUsb = new DeviceSession({
    role: "device",
    transport: usb.right,
    deviceId: "core-s3-1",
    secret: "e".repeat(64),
  });
  const deviceWifi = new DeviceSession({
    role: "device",
    transport: wifi.right,
    deviceId: "core-s3-1",
    secret: "e".repeat(64),
  });
  t.after(() => {
    deviceUsb.close();
    deviceWifi.close();
  });
  deviceUsb.start();
  deviceWifi.start();
  await waitFor(() => bridgeUsb.ready && bridgeWifi.ready && deviceUsb.ready && deviceWifi.ready);

  const commandId = randomUUID();
  const command = { requestId: "approval-1", decision: "decline" };
  deviceUsb.sendCommand("approval.decide", command, commandId);
  deviceWifi.sendCommand("approval.decide", command, commandId);
  await waitFor(() => decisions.length === 1);
  assert.deepEqual(decisions, [{ requestId: "approval-1", decision: "decline" }]);
  assert.deepEqual(hub.listDevices()[0].transports, ["usb", "wifi"]);
});

test("device resource requests stream a validated custom Pet into the atomic cache", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-resource-"));
  const petDir = path.join(root, "pets", "hub-pet");
  await mkdir(petDir, { recursive: true });
  await writeFile(path.join(petDir, "pet.json"), JSON.stringify({
    id: "hub-pet",
    displayName: "Hub Pet",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  }));
  const resource = makeV2Webp();
  await writeFile(path.join(petDir, "spritesheet.webp"), resource);
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  await credentials.pair({ deviceId: "core-s3-resource", secret: "1".repeat(64) });
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets"), { deviceAssetConverter: passthroughDeviceConverter }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());
  const transports = createMemoryTransportPair({ kind: "wifi" });
  const bridgeSession = hub.attachTransport(transports.left);
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "core-s3-resource",
    secret: "1".repeat(64),
  });
  t.after(() => device.close());
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready);
  device.requestResource("hub-pet");
  await waitFor(() => device.resourceCache.get("hub-pet") !== null);
  assert.deepEqual(device.resourceCache.get("hub-pet").data, resource);
});

test("a disconnected device does not crash the Bridge when its resource request fails", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-resource-close-"));
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  const secret = "8".repeat(64);
  await credentials.pair({ deviceId: "core-s3-resource-close", secret });
  let refreshStarted = false;
  let releaseRefresh;
  const catalog = {
    async refresh() {
      refreshStarted = true;
      await new Promise((resolve) => { releaseRefresh = resolve; });
      throw new Error("catalog refresh failed");
    },
  };
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog,
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());
  const transports = createMemoryTransportPair({ kind: "usb" });
  const bridgeSession = hub.attachTransport(transports.left);
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "core-s3-resource-close",
    secret,
  });
  t.after(() => device.close());
  const diagnostics = [];
  hub.on("diagnostic", (message) => diagnostics.push(message));
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready);

  device.requestResource("missing-pet");
  await waitFor(() => refreshStarted);
  bridgeSession.close();
  releaseRefresh();

  await waitFor(() => diagnostics.some((message) => message.includes("Pet resource transfer stopped")));
  assert.equal(bridgeSession.ready, false);
});

test("BLE resource requests require USB or Wi-Fi instead of starting an impractical large transfer", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-ble-resource-"));
  const petDir = path.join(root, "pets", "hub-pet");
  await mkdir(petDir, { recursive: true });
  await writeFile(path.join(petDir, "pet.json"), JSON.stringify({
    id: "hub-pet",
    displayName: "Hub Pet",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  }));
  await writeFile(path.join(petDir, "spritesheet.webp"), makeV2Webp());
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  await credentials.pair({ deviceId: "core-s3-ble-resource", secret: "3".repeat(64) });
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets"), { deviceAssetConverter: passthroughDeviceConverter }),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());
  const transports = createMemoryTransportPair({ kind: "ble" });
  const bridgeSession = hub.attachTransport(transports.left);
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "core-s3-ble-resource",
    secret: "3".repeat(64),
  });
  t.after(() => device.close());
  const events = [];
  device.on("event", (event) => events.push(event));
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready);
  device.requestResource("hub-pet");
  await waitFor(() => events.some((event) => event.event === "resource.requires-high-bandwidth"));
  assert.deepEqual(events.at(-1).allowedTransports, ["usb", "wifi"]);
  assert.equal(device.resourceCache.get("hub-pet"), null);
});

test("an interrupted Pet transfer resumes only its missing byte ranges", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-resume-"));
  const petDir = path.join(root, "pets", "hub-pet");
  await mkdir(petDir, { recursive: true });
  await writeFile(path.join(petDir, "pet.json"), JSON.stringify({
    id: "hub-pet",
    displayName: "Hub Pet",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  }));
  const resource = makeV2Webp(10_000);
  await writeFile(path.join(petDir, "spritesheet.webp"), resource);
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  await credentials.pair({ deviceId: "core-s3-resume", secret: "5".repeat(64) });
  const catalog = new PetCatalog(path.join(root, "pets"), { deviceAssetConverter: passthroughDeviceConverter });
  const pets = await catalog.refresh();
  const pet = pets.find((candidate) => candidate.id === "hub-pet");
  const manifest = createPetResourceManifest(pet, resource);
  const cache = new AtomicPetResourceCache();
  cache.begin(manifest);
  cache.acceptChunk(createResourceChunks(manifest, resource, 3_072)[0]);

  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog,
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());
  const transports = createMemoryTransportPair({ kind: "usb" });
  const bridgeSession = hub.attachTransport(transports.left);
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "core-s3-resume",
    secret: "5".repeat(64),
    resourceCache: cache,
  });
  t.after(() => device.close());
  device.start();
  await waitFor(() => bridgeSession.ready && device.ready);
  const before = cache.resumeState("hub-pet");
  assert.deepEqual(before.missingRanges, [{ offset: 3_072, length: resource.length - 3_072 }]);
  device.requestResource("hub-pet");
  await waitFor(() => cache.get("hub-pet") !== null);
  assert.deepEqual(cache.get("hub-pet").data, resource);
});

test("unauthenticated Wi-Fi sessions cannot use the local pairing-code flow", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-wifi-pair-"));
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets")),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials: new DeviceCredentialRepository(path.join(root, "devices.json")),
    pairingCodes: new PairingCodeManager({ randomCode: () => 654321 }),
  });
  await hub.start();
  t.after(() => hub.close());
  const offer = hub.createPairingOffer();
  const transports = createMemoryTransportPair({ kind: "wifi" });
  hub.attachTransport(transports.left);
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "core-s3-unpaired",
    pairingCode: offer.code,
  });
  t.after(() => device.close());
  let failure = null;
  device.on("authenticationFailed", (result) => { failure = result; });
  device.start();
  await waitFor(() => failure !== null);
  assert.equal(failure.reason, "pairing-not-allowed-on-this-transport");
});

test("a USB snapshot with no ACK leaves only a bounded cause on the disconnect event", async (t) => {
  const secret = "2".repeat(64);
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: {},
    catalog: { list: () => [] },
    settings: {},
    credentials: { load: async () => {}, getSecret: () => secret, touch: async () => {} },
  });
  await hub.start();
  t.after(() => hub.close());
  const disconnected = [];
  hub.on("deviceDisconnected", (details) => disconnected.push(details));
  const { left, right } = createMemoryTransportPair({ kind: "usb" });
  const bridge = hub.attachTransport(left);
  const device = new DeviceSession({ role: "device", transport: right, deviceId: "tab5-ack", secret });
  t.after(() => device.close());
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready && bridge.pendingAcknowledgements === 0);

  const deviceClosed = [];
  device.on("closed", (reason) => deviceClosed.push(reason));
  right.dropNext(6);
  bridge.sendSnapshot({ revision: 99, title: "private contents" });
  const start = Date.now();
  for (let elapsed = 250; elapsed <= 12_000; elapsed += 250) {
    await new Promise((resolve) => setImmediate(resolve));
    bridge.tick(start + elapsed);
  }
  assert.equal(bridge.state, "closed");
  assert.deepEqual(disconnected, [{ deviceId: "tab5-ack", transport: "usb", reason: "ack-snapshot" }]);
  assert.deepEqual(deviceClosed, ["transport-close"]);
});

test("a reconnecting device receives a fresh snapshot instead of stale offline state", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-reconnect-"));
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  await credentials.pair({ deviceId: "core-s3-reconnect", secret: "2".repeat(64) });
  const store = new DeskStore();
  const hub = new DeviceHub({
    store,
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets")),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());

  const firstLink = createMemoryTransportPair({ kind: "wifi" });
  const firstBridge = hub.attachTransport(firstLink.left);
  const firstDevice = new DeviceSession({
    role: "device",
    transport: firstLink.right,
    deviceId: "core-s3-reconnect",
    secret: "2".repeat(64),
  });
  firstDevice.start();
  await waitFor(() => firstBridge.ready && firstDevice.ready);
  const closed = [];
  firstDevice.on("closed", (reason) => closed.push(reason));
  firstDevice.close();
  assert.deepEqual(closed, ["local"]);

  store.setTelemetry({ batteryPercent: 41, transport: "wifi" });
  const secondLink = createMemoryTransportPair({ kind: "wifi" });
  const secondBridge = hub.attachTransport(secondLink.left);
  const secondDevice = new DeviceSession({
    role: "device",
    transport: secondLink.right,
    deviceId: "core-s3-reconnect",
    secret: "2".repeat(64),
  });
  t.after(() => secondDevice.close());
  let snapshot = null;
  secondDevice.on("snapshot", (value) => { snapshot = value; });
  secondDevice.start();
  await waitFor(() => secondBridge.ready && secondDevice.ready && snapshot !== null);
  assert.equal(snapshot.telemetry.batteryPercent, 41);
  assert.equal(snapshot.revision, store.revision);
});

test("a new connection replaces an older session for the same device and transport", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-replace-"));
  const credentials = new DeviceCredentialRepository(path.join(root, "devices.json"));
  await credentials.pair({ deviceId: "core-s3-replace", secret: "4".repeat(64) });
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets")),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials,
  });
  await hub.start();
  t.after(() => hub.close());

  const firstLink = createMemoryTransportPair({ kind: "wifi" });
  const firstBridge = hub.attachTransport(firstLink.left);
  const firstDevice = new DeviceSession({
    role: "device",
    transport: firstLink.right,
    deviceId: "core-s3-replace",
    secret: "4".repeat(64),
  });
  firstDevice.start();
  await waitFor(() => firstBridge.ready && firstDevice.ready);

  const secondLink = createMemoryTransportPair({ kind: "wifi" });
  const secondBridge = hub.attachTransport(secondLink.left);
  const secondDevice = new DeviceSession({
    role: "device",
    transport: secondLink.right,
    deviceId: "core-s3-replace",
    secret: "4".repeat(64),
  });
  t.after(() => secondDevice.close());
  secondDevice.start();
  await waitFor(() => secondBridge.ready && secondDevice.ready && firstDevice.state === "closed");
  assert.deepEqual(hub.listDevices()[0].transports, ["wifi"]);
});

test("device hub rejects excess pending connections and closes their transports", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hub-limit-"));
  const hub = new DeviceHub({
    store: new DeskStore(),
    bridge: { decideApproval: async () => null },
    catalog: new PetCatalog(path.join(root, "pets")),
    settings: new SettingsRepository(path.join(root, "settings.json")),
    credentials: new DeviceCredentialRepository(path.join(root, "devices.json")),
    maxSessions: 1,
  });
  await hub.start();
  t.after(() => hub.close());
  const first = createMemoryTransportPair({ kind: "wifi" });
  hub.attachTransport(first.left);
  const excess = createMemoryTransportPair({ kind: "wifi" });
  assert.throws(() => hub.attachTransport(excess.left), /session limit/);
  assert.equal(excess.left.open, false);
  assert.equal(excess.right.open, false);
});
