import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { DeviceSession } from "../src/server/device-session.js";
import { createMemoryTransportPair } from "../src/server/transports/memory-transport.js";
import {
  createEnvelope,
  decryptDesktopFrame,
  isEncryptedEnvelope,
} from "../src/shared/device-protocol.js";

const SECRET = "b".repeat(64);

function closeReasons(session) {
  const reasons = [];
  session.on("closed", (reason) => reasons.push(reason));
  return reasons;
}

async function waitFor(predicate, timeoutMs = 500) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("Timed out waiting for session state");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function createSessions({
  clock = { value: 1_000 },
  snapshotProvider = () => ({ revision: 1, presentation: { state: "ready" } }),
  commandHandler = null,
  deviceSecret = SECRET,
  transportKind = "memory",
  sessionOptions = {},
} = {}) {
  const transports = createMemoryTransportPair({ kind: transportKind });
  const bridge = new DeviceSession({
    role: "bridge",
    transport: transports.left,
    secretResolver: (deviceId) => deviceId === "core-s3-1" ? SECRET : null,
    snapshotProvider,
    commandHandler,
    now: () => clock.value,
    nonceFactory: () => "bridge_nonce_1234567890",
    retry: { baseRetryMs: 10, maxRetryMs: 40, maxAttempts: 5 },
    ...sessionOptions,
  });
  const device = new DeviceSession({
    role: "device",
    transport: transports.right,
    deviceId: "core-s3-1",
    secret: deviceSecret,
    now: () => clock.value,
    nonceFactory: () => "device_nonce_1234567890",
    retry: { baseRetryMs: 10, maxRetryMs: 40, maxAttempts: 5 },
    ...sessionOptions,
  });
  return { bridge, device, transports, clock };
}

test("bridge waits for the encrypted ready acknowledgement before reporting online", async (t) => {
  const { bridge, device, transports } = createSessions({ transportKind: "usb" });
  t.after(() => { bridge.close(); device.close(); });
  let heldAck;
  let readyEvents = 0;
  const send = transports.right.send.bind(transports.right);
  transports.right.send = (message) => {
    if (message.type === "ack" && isEncryptedEnvelope(message)) {
      heldAck = message;
      return;
    }
    send(message);
  };
  bridge.on("ready", () => { readyEvents += 1; });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => heldAck !== undefined);
  assert.equal(bridge.ready, false);
  assert.equal(readyEvents, 0);
  assert.equal(bridge.queuedMessages, 0);
  transports.right.send = send;
  send(heldAck);
  await waitFor(() => bridge.ready && bridge.pendingAcknowledgements === 0);
  send(heldAck);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readyEvents, 1);
});

test("hello diagnostic counters are bounded and cannot expose arbitrary device fields", async (t) => {
  const { bridge, device, transports } = createSessions({ transportKind: "usb" });
  t.after(() => { bridge.close(); device.close(); });
  const send = transports.right.send.bind(transports.right);
  transports.right.send = (message) => {
    if (message.type === "hello") message.payload.diagnostics = {
      uptimeMs: 12000, freeInternalBytes: 24000, failedSends: 3,
      lastSendFailure: 4, lastCryptoStage: 3, lastCryptoResult: -20,
      freePsramBytes: "invalid", largestInternalBlockBytes: 2 ** 40,
      freeDmaBytes: 10000, largestDmaBlockBytes: 5000,
      controlCryptoBackend: 2, controlCryptoSelfTest: 1,
      pollingAesBlocks: 200, runningAppOffset: 65536, firmwareElfId: 0xfabc1234,
      resetReason: 6, rawResetReason: 7, previousLoopStage: 11, loopWatchdogState: 1, loopWatchdogTimeoutMs: 15000,
      bleNotifyFailures: 3, bleLastNotifyStatus: 7, bleLastNotifyCode: 6,
      secret: "must never be exposed", payload: { arbitrary: true },
    };
    send(message);
  };
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready);
  assert.deepEqual(bridge.deviceDiagnostics, {
    uptimeMs: 12000, freeInternalBytes: 24000, failedSends: 3,
    lastSendFailure: 4, lastCryptoStage: 3, lastCryptoResult: -20,
    freeDmaBytes: 10000, largestDmaBlockBytes: 5000,
    controlCryptoBackend: 2, controlCryptoSelfTest: 1,
    pollingAesBlocks: 200, runningAppOffset: 65536, firmwareElfId: 0xfabc1234,
    resetReason: 6, rawResetReason: 7, previousLoopStage: 11, loopWatchdogState: 1, loopWatchdogTimeoutMs: 15000,
    bleNotifyFailures: 3, bleLastNotifyStatus: 7, bleLastNotifyCode: 6,
  });
});

test("missing final handshake acknowledgement times out without an online event", async (t) => {
  const { bridge, device, transports, clock } = createSessions({ transportKind: "usb" });
  const closed = closeReasons(bridge);
  t.after(() => { bridge.close(); device.close(); });
  let readyEvents = 0;
  let blocked = false;
  const send = transports.right.send.bind(transports.right);
  transports.right.send = (message) => {
    if (message.type === "ack" && isEncryptedEnvelope(message)) { blocked = true; return; }
    send(message);
  };
  bridge.on("ready", () => { readyEvents += 1; });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => blocked);
  clock.value += bridge.handshakeTimeoutMs;
  bridge.tick();
  assert.equal(bridge.state, "closed");
  assert.equal(readyEvents, 0);
  assert.equal(bridge.pendingAcknowledgements, 0);
  assert.deepEqual(closed, ["handshake-timeout"]);
});

test("device and bridge mutually authenticate before the encrypted initial snapshot", async (t) => {
  const { bridge, device, transports } = createSessions();
  t.after(() => {
    bridge.close();
    device.close();
  });
  const snapshots = [];
  const wireSnapshots = [];
  device.on("snapshot", (snapshot) => snapshots.push(snapshot));
  transports.right.on("message", (envelope) => {
    if (envelope.type === "snapshot") wireSnapshots.push(envelope);
  });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });

  await waitFor(() => bridge.ready && device.ready && snapshots.length === 1);
  assert.equal(bridge.sessionId, device.sessionId);
  assert.equal(snapshots[0].revision, 1);
  assert.equal(wireSnapshots.length, 1);
  assert.equal(isEncryptedEnvelope(wireSnapshots[0]), true);
  assert.equal(JSON.stringify(wireSnapshots[0]).includes("\"revision\":1"), false);
  await waitFor(() => bridge.pendingAcknowledgements === 0 && device.pendingAcknowledgements === 0);
});

for (const transportKind of ["usb", "wifi"]) {
  test(`authenticated ${transportKind} sessions send encrypted desktop frames outside the reliable JSON queue`, async (t) => {
    const { bridge, device, transports, clock } = createSessions({ transportKind });
    t.after(() => {
      bridge.close();
      device.close();
    });
    let binary = null;
    transports.left.sendBinary = (frame) => {
      binary = Buffer.from(frame);
      return true;
    };
    const wireTypes = [];
    transports.right.on("message", (envelope) => wireTypes.push(envelope.type));
    bridge.start({ autoTick: false });
    device.start({ autoTick: false });
    await waitFor(() => bridge.ready && device.ready && bridge.pendingAcknowledgements === 0);
    const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
    let diagnostic = null;
    bridge.once("desktopFrameDiagnostic", (details) => {
      diagnostic = details;
    });
    assert.equal(bridge.sendDesktopFrame({
      jpeg,
      streamId: "1234567890abcdef",
      frameId: 1,
      width: 1280,
      height: 720,
    }), true);
    assert.ok(binary);
    assert.deepEqual(diagnostic, {
      streamId: "1234567890abcdef",
      frameId: 1,
      bytes: binary.length,
      sha256: createHash("sha256").update(binary).digest("hex").slice(0, 16),
    });
    const decoded = decryptDesktopFrame(binary, {
      secret: SECRET,
      deviceId: "core-s3-1",
      deviceNonce: "device_nonce_1234567890",
      bridgeNonce: "bridge_nonce_1234567890",
      direction: "bridge-to-device",
    }, bridge.sessionId);
    assert.deepEqual(decoded.jpeg, jpeg);
    assert.equal(bridge.pendingAcknowledgements, 0);

    wireTypes.length = 0;
    for (let second = 1; second <= 6; second += 1) {
      clock.value += 1_000;
      bridge.sendDesktopFrame({
        jpeg,
        streamId: "1234567890abcdef",
        frameId: second + 1,
        width: 1280,
        height: 720,
      });
      bridge.tick(clock.value);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(wireTypes.includes("heartbeat"));
  });
}

test("authenticated pointer input uses encrypted non-reliable heartbeats", async (t) => {
  const { bridge, device } = createSessions({ transportKind: "usb" });
  t.after(() => {
    bridge.close();
    device.close();
  });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready && bridge.pendingAcknowledgements === 0);

  const received = new Promise((resolve) => device.once("heartbeat", resolve));
  bridge.sendPointer({
    streamId: "1234567890abcdef",
    x: 640,
    y: 360,
    buttons: 1,
    inside: true,
    scroll: -2,
  });
  assert.deepEqual((await received).pointer, {
    streamId: "1234567890abcdef",
    x: 640,
    y: 360,
    buttons: 1,
    inside: true,
    scroll: -2,
  });
  assert.equal(bridge.pendingAcknowledgements, 0);
  assert.throws(() => bridge.sendPointer({
    streamId: "1234567890abcdef",
    x: 1_280,
    y: 360,
  }), /invalid/);
});

test("BLE sends one reliable envelope at a time and waits for its slower acknowledgement", async (t) => {
  const { bridge, device, transports, clock } = createSessions({
    transportKind: "ble",
    sessionOptions: { retry: undefined },
  });
  t.after(() => {
    bridge.close();
    device.close();
  });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready && bridge.pendingAcknowledgements === 0);

  transports.right.holdNext();
  bridge.sendEvent({ event: "first" });
  bridge.sendEvent({ event: "second" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bridge.pendingAcknowledgements, 1);
  assert.equal(bridge.queuedMessages, 1);

  let retries = 0;
  bridge.on("retry", () => { retries += 1; });
  clock.value += 1_000;
  bridge.tick(clock.value);
  assert.equal(retries, 0);
  clock.value += 500;
  bridge.tick(clock.value);
  assert.equal(retries, 1);
  await waitFor(() => bridge.pendingAcknowledgements === 0 && bridge.queuedMessages === 0);
});

test("an authenticated session rejects a plaintext downgrade and closes the link", async (t) => {
  const { bridge, device, transports } = createSessions();
  const closed = closeReasons(bridge);
  t.after(() => {
    bridge.close();
    device.close();
  });
  let highestDeviceSequence = 0;
  let sessionError = null;
  transports.left.on("message", (envelope) => {
    highestDeviceSequence = Math.max(highestDeviceSequence, envelope.sequence);
  });
  bridge.on("sessionError", (error) => { sessionError = error; });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() =>
    bridge.ready &&
    device.ready &&
    bridge.pendingAcknowledgements === 0 &&
    device.pendingAcknowledgements === 0,
  );

  transports.right.send(createEnvelope({
    sequence: highestDeviceSequence + 1,
    type: "heartbeat",
    payload: { lastReceivedSequence: 0 },
    id: "plaintext-downgrade-0001",
    sentAt: 5_000,
    sessionId: bridge.sessionId,
  }));
  await waitFor(() => sessionError !== null && bridge.state === "closed");
  assert.equal(sessionError.code, "ENCRYPTION_REQUIRED");
  assert.deepEqual(closed, ["authentication"]);
  assert.equal(transports.left.open, false);
});

test("device rejects a bridge proof produced with a different pairing secret", async (t) => {
  const { bridge, device } = createSessions({ deviceSecret: "c".repeat(64) });
  t.after(() => {
    bridge.close();
    device.close();
  });
  let failed = null;
  device.on("authenticationFailed", (result) => { failed = result; });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => failed !== null);
  assert.equal(device.state, "rejected");
  assert.equal(failed.reason, "bridge-proof");
});

test("duplicate device commands execute once and return a correlated result", async (t) => {
  const commands = [];
  const { bridge, device, transports } = createSessions({
    commandHandler: async (payload) => {
      commands.push(payload);
      return { selectedId: payload.petId };
    },
  });
  t.after(() => {
    bridge.close();
    device.close();
  });
  const results = [];
  device.on("event", (event) => {
    if (event.event === "command.result") results.push(event);
  });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready);

  transports.right.duplicateNext();
  const commandId = randomUUID();
  device.sendCommand("pet.select", { petId: "codex-core" }, commandId);
  await waitFor(() => results.length === 1 && device.pendingAcknowledgements === 0);
  assert.equal(commands.length, 1);
  assert.equal(results[0].commandId, commandId);
  assert.equal(results[0].ok, true);
});

test("a lost ACK retries without resync or duplicate execution", async (t) => {
  const commands = [];
  const snapshots = [];
  const { bridge, device, transports, clock } = createSessions({
    commandHandler: async (payload) => {
      commands.push(payload);
      return null;
    },
  });
  t.after(() => {
    bridge.close();
    device.close();
  });
  device.on("snapshot", (snapshot) => snapshots.push(snapshot));
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready && snapshots.length === 1);

  transports.left.dropNext();
  device.sendCommand("telemetry.update", {
    batteryPercent: 80,
    charging: false,
    wifiRssi: -60,
  }, randomUUID());
  await waitFor(() => commands.length === 1);
  clock.value += 20;
  device.tick(clock.value);
  await waitFor(() => device.pendingAcknowledgements === 0);
  assert.equal(commands.length, 1);
  assert.equal(snapshots.length, 1);
});

test("USB heartbeats do not confirm a stalled event or release queued work", async (t) => {
  const { bridge, device, transports, clock } = createSessions({
    transportKind: "usb",
    sessionOptions: { retry: undefined, heartbeatIntervalMs: 1_000 },
  });
  t.after(() => { bridge.close(); device.close(); });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready && bridge.pendingAcknowledgements === 0);

  const send = transports.right.send.bind(transports.right);
  transports.right.send = (message) => {
    if (message.type !== "ack") send(message);
  };
  const received = [];
  const failures = [];
  const closed = closeReasons(bridge);
  let lastHeartbeat = 0;
  device.on("event", ({ event }) => received.push(event));
  bridge.on("heartbeat", () => { lastHeartbeat = clock.value; });
  bridge.on("reliabilityFailure", (batch) => failures.push(...batch.map(({ type }) => type)));
  const deliveries = Promise.allSettled([
    bridge.sendEventTracked({ event: "first" }),
    bridge.sendEventTracked({ event: "second" }),
  ]);

  const start = clock.value;
  // Default USB retry deadlines are 250, 750, 1,750, 3,750 and 7,750 ms, then close at 11,750 ms.
  while (clock.value - start < 11_750) {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bridge.ready, true);
    assert.equal(bridge.pendingAcknowledgements, 1);
    assert.equal(bridge.queuedMessages, 1);
    clock.value += 250;
    device.tick();
    bridge.tick();
  }
  assert.ok(clock.value - lastHeartbeat < 1_500);
  assert.equal(bridge.state, "closed");
  assert.deepEqual(failures, ["event"]);
  assert.deepEqual(closed, ["ack-event"]);
  assert.deepEqual(received, ["first"]);
  for (const result of await deliveries) {
    assert.equal(result.status, "rejected");
    assert.match(result.reason.message, /closed before device confirmation/);
  }
});

test("a remote sequence gap closes the bridge transport for a clean reconnect", async (t) => {
  const { bridge, device, transports } = createSessions();
  const closed = closeReasons(bridge);
  t.after(() => {
    bridge.close();
    device.close();
  });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() =>
    bridge.ready &&
    device.ready &&
    bridge.pendingAcknowledgements === 0 &&
    device.pendingAcknowledgements === 0,
  );

  transports.left.dropNext();
  bridge.sendEvent({ event: "test.dropped" });
  bridge.sendEvent({ event: "test.gap" });
  await waitFor(() => bridge.state === "closed");

  assert.deepEqual(closed, ["peer-resync"]);
  assert.equal(device.state, "closed");
  assert.equal(transports.left.open, false);
  assert.equal(transports.right.open, false);
});

test("a transport error closes the session so its host can reconnect", async (t) => {
  const { bridge, device, transports } = createSessions();
  const closed = closeReasons(bridge);
  t.after(() => {
    bridge.close();
    device.close();
  });
  let sessionError = null;
  bridge.on("sessionError", (error) => { sessionError = error; });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready);

  transports.left.emit("error", new Error("corrupt USB frame"));

  await waitFor(() => bridge.state === "closed" && device.state === "closed");
  assert.match(sessionError.message, /corrupt USB frame/);
  assert.deepEqual(closed, ["transport-error"]);
  assert.equal(transports.left.open, false);
});

test("a failed heartbeat write closes the session without throwing from tick", async (t) => {
  const { bridge, device, transports, clock } = createSessions();
  t.after(() => {
    bridge.close();
    device.close();
  });
  let sessionError = null;
  bridge.on("sessionError", (error) => { sessionError = error; });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() =>
    bridge.ready &&
    device.ready &&
    bridge.pendingAcknowledgements === 0 &&
    device.pendingAcknowledgements === 0,
  );

  transports.left.send = () => {
    throw new Error("BLE helper unavailable");
  };
  clock.value += 6_000;

  assert.doesNotThrow(() => bridge.tick(clock.value));
  await waitFor(() => bridge.state === "closed" && device.state === "closed");
  assert.match(sessionError.message, /BLE helper unavailable/);
});

test("pet resources transfer in chunks and install on the device cache", async (t) => {
  const { bridge, device } = createSessions();
  t.after(() => {
    bridge.close();
    device.close();
  });
  let installed = null;
  device.on("resourceInstalled", (manifest) => { installed = manifest; });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready);

  const data = Buffer.alloc(25_000, 0x2a);
  const pet = { id: "resource-pet", displayName: "Resource Pet", spriteVersionNumber: 2 };
  const manifest = bridge.sendResource(pet, data);
  await waitFor(() => installed !== null);
  assert.equal(installed.sha256, manifest.sha256);
  assert.deepEqual(device.resourceCache.get(pet.id).data, data);
});

test("large pet transfers use a bounded ACK window before installing", async (t) => {
  const { bridge, device } = createSessions({
    transportKind: "usb",
    sessionOptions: { maxReliableInFlight: 4 },
  });
  t.after(() => {
    bridge.close();
    device.close();
  });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready);
  const data = Buffer.alloc(256_000, 0x3c);
  bridge.sendResource({ id: "large-pet", displayName: "Large Pet", spriteVersionNumber: 2 }, data);
  assert.equal(bridge.pendingAcknowledgements, 4);
  assert.ok(bridge.queuedMessages > 0);
  await waitFor(() => device.resourceCache.get("large-pet") !== null, 1_500);
  assert.deepEqual(device.resourceCache.get("large-pet").data, data);
  assert.equal(bridge.queuedMessages, 0);
});

test("pet transfer streams beyond the reliable queue limit without buffering every chunk", async (t) => {
  const { bridge, device, transports } = createSessions({
    transportKind: "usb",
    sessionOptions: { maxQueuedReliable: 2 },
  });
  t.after(() => {
    bridge.close();
    device.close();
  });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready && bridge.pendingAcknowledgements === 0);

  transports.right.holdNext();
  const resourceStarted = new Promise((resolve) => device.once("resourceStarted", resolve));
  assert.doesNotThrow(() => {
    bridge.sendResource(
      { id: "streamed-pet", displayName: "Streamed Pet", spriteVersionNumber: 2 },
      Buffer.alloc(64_000, 0x5e),
    );
  });
  assert.equal(bridge.pendingAcknowledgements, 1);
  assert.equal(bridge.queuedMessages, 1);

  await resourceStarted;
  transports.right.flushHeld();
  await waitFor(() => device.resourceCache.get("streamed-pet") !== null, 1_500);
  assert.equal(bridge.queuedMessages, 0);
});

test("an overflowing reliable queue closes only the unhealthy link", async (t) => {
  const { bridge, device, transports } = createSessions({
    transportKind: "usb",
    sessionOptions: { maxReliableInFlight: 1, maxQueuedReliable: 1 },
  });
  const closed = closeReasons(bridge);
  t.after(() => {
    bridge.close();
    device.close();
  });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready && bridge.pendingAcknowledgements === 0);

  let sessionError = null;
  bridge.on("sessionError", (error) => { sessionError = error; });
  transports.right.holdNext();
  bridge.sendEvent({ event: "queue.first" });
  bridge.sendEvent({ event: "queue.second" });
  assert.doesNotThrow(() => bridge.sendEvent({ event: "queue.overflow" }));
  assert.equal(bridge.state, "closed");
  assert.match(sessionError.message, /queue exceeded/);
  assert.deepEqual(closed, ["queue-limit"]);
});

test("snapshots remain responsive while a large resource waits in the reliable queue", async (t) => {
  const { bridge, device, transports } = createSessions({
    transportKind: "usb",
  });
  t.after(() => {
    bridge.close();
    device.close();
  });
  const order = [];
  device.on("snapshot", (snapshot) => {
    if (snapshot.revision === 99) order.push("snapshot");
  });
  device.on("resourceInstalled", () => order.push("resource"));
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready && bridge.pendingAcknowledgements === 0);
  const resourceStarted = new Promise((resolve) => device.once("resourceStarted", resolve));
  transports.right.holdNext();
  bridge.sendResource(
    { id: "priority-pet", displayName: "Priority Pet", spriteVersionNumber: 2 },
    Buffer.alloc(32_000, 0x4d),
  );
  await resourceStarted;
  bridge.sendSnapshot({ revision: 99, presentation: { state: "running" } });
  transports.right.flushHeld();
  await waitFor(() => order.includes("resource"));
  assert.deepEqual(order, ["snapshot", "resource"]);
});

test("tracked events wait for the device ACK and run before queued resource chunks", async (t) => {
  const { bridge, device, transports } = createSessions({ transportKind: "usb" });
  t.after(() => {
    bridge.close();
    device.close();
  });
  const received = [];
  device.on("event", (event) => received.push(event));
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready && bridge.pendingAcknowledgements === 0);

  const resourceStarted = new Promise((resolve) => device.once("resourceStarted", resolve));
  transports.right.holdNext();
  bridge.sendResource(
    { id: "tracked-pet", displayName: "Tracked Pet", spriteVersionNumber: 2 },
    Buffer.alloc(32_000, 0x5b),
  );
  await resourceStarted;
  const delivered = bridge.sendEventTracked({ event: "voice.audio.chunk", audioId: 1 });
  transports.right.flushHeld();
  await delivered;

  assert.deepEqual(received, [{ event: "voice.audio.chunk", audioId: 1 }]);
});

test("heartbeat timeout closes an authenticated session so its transport can reconnect", async (t) => {
  const { bridge, device, clock } = createSessions();
  const timedOut = closeReasons(device);
  const disconnected = closeReasons(bridge);
  t.after(() => {
    bridge.close();
    device.close();
  });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready);
  clock.value += 16_000;
  device.tick(clock.value);
  assert.equal(device.state, "closed");
  assert.equal(bridge.state, "closed");
  assert.deepEqual(timedOut, ["connection-timeout"]);
  assert.deepEqual(disconnected, ["transport-close"]);
});

test("an idle unauthenticated transport is closed after the handshake deadline", () => {
  const clock = { value: 1_000 };
  const transports = createMemoryTransportPair();
  const bridge = new DeviceSession({
    role: "bridge",
    transport: transports.left,
    secretResolver: async () => null,
    now: () => clock.value,
    handshakeTimeoutMs: 1_000,
  });
  bridge.start({ autoTick: false });
  clock.value += 1_001;
  bridge.tick(clock.value);
  assert.equal(bridge.state, "closed");
  assert.equal(transports.left.open, false);
});

function sendHello({ device, transports }, sequence) {
  transports.right.send(createEnvelope({
    sequence,
    type: "hello",
    payload: {
      deviceId: device.deviceId,
      deviceNonce: randomUUID(),
      transport: transports.right.kind,
      deviceInfo: device.deviceInfo,
      deviceInfoHash: device.deviceInfoHash,
    },
  }));
}

test("fresh BLE hellos every ten seconds cannot keep an unanswered challenge open forever", async (t) => {
  const pair = createSessions({ transportKind: "ble", sessionOptions: { retry: undefined } });
  const { bridge, transports, clock } = pair;
  t.after(() => bridge.close());
  const timeouts = [];
  const challenges = [];
  bridge.on("timeout", ({ phase }) => timeouts.push(phase));
  transports.right.on("message", (message) => {
    if (message.type === "challenge") challenges.push(message.sequence);
  });
  bridge.start({ autoTick: false });
  for (let sequence = 1; sequence <= 3; sequence += 1) {
    sendHello(pair, sequence);
    await waitFor(() => challenges.includes(sequence));
    assert.equal(bridge.pendingAcknowledgements, 1);
    assert.equal(bridge.ready, false);
    clock.value += 10_000;
    bridge.tick();
  }
  assert.deepEqual(timeouts, ["handshake"]);
  assert.equal(bridge.state, "closed");
  assert.equal(transports.left.open, false);
  assert.equal(bridge.pendingAcknowledgements, 0);
});

test("BLE reauthentication after a healthy session gets its own bounded deadline", async (t) => {
  const pair = createSessions({ transportKind: "ble", sessionOptions: { snapshotProvider: null } });
  const { bridge, device, clock, transports } = pair;
  t.after(() => bridge.close());
  let online = 0;
  bridge.on("ready", () => { online += 1; });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready);
  transports.left.dropNext(2);
  clock.value += 60_000;
  sendHello(pair, 3);
  await waitFor(() => bridge.state === "handshaking");
  bridge.tick();
  assert.equal(transports.left.open, true);
  clock.value += bridge.handshakeTimeoutMs;
  bridge.tick();
  assert.equal(bridge.state, "closed");
  assert.equal(online, 1);
});

test("a lost BLE ready followed by new hellos expires the gap without accepting a skipped sequence", async (t) => {
  const pair = createSessions({ transportKind: "ble" });
  const { bridge, device, clock, transports } = pair;
  t.after(() => bridge.close());
  const gaps = [];
  let online = 0;
  const send = transports.left.send.bind(transports.left);
  transports.left.send = (frame) => {
    if (frame.type !== "ready") send(frame);
  };
  bridge.on("ready", () => { online += 1; });
  bridge.on("remoteError", (error) => gaps.push(error));
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.state === "confirming");
  // The board restarts its handshake on the same connection, retaining both windows.
  for (const sequence of [3, 4]) {
    clock.value += 10_000;
    sendHello(pair, sequence);
    await waitFor(() => gaps.length === sequence - 2);
    assert.equal(gaps.at(-1).code, "RESYNC_REQUIRED");
    assert.equal(gaps.at(-1).expectedSequence, 2);
    assert.equal(gaps.at(-1).receivedSequence, sequence);
  }
  clock.value += 10_000;
  bridge.tick();
  assert.equal(bridge.state, "closed");
  assert.equal(online, 0);
  assert.equal(device.ready, false);
});

test("a credential lookup resolving after the BLE deadline cannot reopen the closed session", async (t) => {
  let finish;
  const pair = createSessions({ transportKind: "ble", sessionOptions: {
    secretResolver: () => new Promise((resolve) => { finish = resolve; }),
  } });
  const { bridge, clock } = pair;
  t.after(() => bridge.close());
  bridge.start({ autoTick: false });
  sendHello(pair, 1);
  await waitFor(() => !!finish);
  clock.value += bridge.handshakeTimeoutMs;
  bridge.tick();
  assert.equal(bridge.state, "closed");
  finish(SECRET);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bridge.state, "closed");
  assert.equal(bridge.pendingAcknowledgements, 0);
});

test("an unauthenticated error is not answered with another error", async (t) => {
  const transports = createMemoryTransportPair();
  const bridge = new DeviceSession({
    role: "bridge",
    transport: transports.left,
    secretResolver: async () => null,
  });
  t.after(() => bridge.close());
  const replies = [];
  transports.right.on("message", (message) => replies.push(message));
  bridge.start({ autoTick: false });

  transports.right.send(createEnvelope({
    sequence: 1,
    type: "error",
    payload: { code: "AUTHENTICATION_REQUIRED" },
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(replies, []);
});

test("a fresh USB hello cannot extend an unanswered handshake or reset the board's sequence window", async t => {
  const pair = createSessions({ transportKind: "usb", sessionOptions: { retry: undefined } });
  const { bridge, clock, transports } = pair;
  t.after(() => bridge.close());
  const reasons = closeReasons(bridge);
  let wakes = 0, online = 0;
  transports.left.wakeDevice = () => { wakes++; };
  bridge.on("ready", () => { online++; });
  bridge.start({ autoTick: false });
  // The first hello can arrive late. The board retries after ten seconds on the same link.
  clock.value += 9_000;
  sendHello(pair, 1);
  await waitFor(() => bridge.pendingAcknowledgements === 1);
  const first = clock.value;
  while (clock.value - first < 10_000) {
    bridge.tick();
    assert.equal(bridge.state, "handshaking");
    clock.value += 250;
  }
  sendHello(pair, 2);
  await new Promise(resolve => setImmediate(resolve));
  bridge.tick();
  assert.deepEqual(reasons, ["handshake-timeout"]);
  assert.equal(wakes, 0);
  assert.equal(online, 0);
  assert.equal(bridge.pendingAcknowledgements, 0);
});

test("USB reauthentication gets a new deadline only after a ready session", async t => {
  const pair = createSessions({ transportKind: "usb", sessionOptions: { snapshotProvider: null, retry: undefined } });
  const { bridge, device, clock, transports } = pair;
  t.after(() => { bridge.close(); device.close(); });
  const reasons = closeReasons(bridge);
  let online = 0;
  bridge.on("ready", () => { online++; });
  bridge.start({ autoTick: false });
  device.start({ autoTick: false });
  await waitFor(() => bridge.ready && device.ready);
  clock.value += 60_000;
  transports.left.dropNext(10);
  sendHello(pair, 3);
  await waitFor(() => bridge.state === "handshaking");
  bridge.tick();
  assert.equal(transports.left.open, true);
  clock.value += bridge.handshakeTimeoutMs;
  sendHello(pair, 4);
  await new Promise(resolve => setImmediate(resolve));
  bridge.tick();
  assert.equal(online, 1);
  assert.deepEqual(reasons, ["handshake-timeout"]);
  assert.equal(device.state, "closed");
});

test("a silent USB port can still wake and authenticate before the recovery deadline", async t => {
  const { bridge, device, clock, transports } = createSessions({ transportKind: "usb" });
  t.after(() => { bridge.close(); device.close(); });
  let wakes = 0;
  transports.left.wakeDevice = () => {
    wakes++;
    device.start({ autoTick: false });
  };
  bridge.start({ autoTick: false });
  clock.value += bridge.handshakeTimeoutMs;
  bridge.tick();
  assert.equal(bridge.ready, false);
  await waitFor(() => bridge.ready && device.ready && !bridge.pendingAcknowledgements);
  assert.equal(wakes, 1);
  clock.value += bridge.handshakeTimeoutMs;
  bridge.tick();
  assert.equal(bridge.ready, true);
  assert.equal(wakes, 1);
});

test("an idle USB bridge wakes once and then releases the stale transport", () => {
  const clock = { value: 1_000 };
  const transports = createMemoryTransportPair({ kind: "usb" });
  let wakeCount = 0;
  transports.left.wakeDevice = () => {
    wakeCount += 1;
  };
  const bridge = new DeviceSession({
    role: "bridge",
    transport: transports.left,
    secretResolver: async () => null,
    now: () => clock.value,
    handshakeTimeoutMs: 1_000,
  });
  bridge.start({ autoTick: false });

  clock.value += 1_001;
  bridge.tick(clock.value);
  assert.equal(bridge.state, "handshaking");
  assert.equal(transports.left.open, true);
  assert.equal(wakeCount, 1);

  clock.value += 1_001;
  bridge.tick(clock.value);
  assert.equal(bridge.state, "closed");
  assert.equal(transports.left.open, false);
  assert.equal(wakeCount, 1);
});

test("a USB bridge uses a shorter default handshake recovery window", () => {
  const clock = { value: 1_000 };
  const transports = createMemoryTransportPair({ kind: "usb" });
  let wakeCount = 0;
  transports.left.wakeDevice = () => {
    wakeCount += 1;
  };
  const bridge = new DeviceSession({
    role: "bridge",
    transport: transports.left,
    secretResolver: async () => null,
    now: () => clock.value,
  });
  bridge.start({ autoTick: false });

  clock.value += 10_001;
  bridge.tick(clock.value);
  assert.equal(wakeCount, 1);
  assert.equal(bridge.state, "handshaking");

  clock.value += 10_001;
  bridge.tick(clock.value);
  assert.equal(bridge.state, "closed");
  assert.equal(transports.left.open, false);
});
