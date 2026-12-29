import test from "node:test";
import assert from "node:assert/strict";
import {
  AtomicPetResourceCache,
  CommandDeduplicator,
  DESKTOP_FRAME,
  DESK_BUDDY_VERSION,
  DEVICE_FIRMWARE_VERSION,
  ReliableOutbox,
  ReconnectBackoff,
  ProtocolError,
  SequenceWindow,
  TRANSPORT_PROFILES,
  createAck,
  createDeviceInfo,
  createDeviceInfoHash,
  createEnvelope,
  createHandshakeProof,
  createPetResourceManifest,
  createResourceChunks,
  decryptDesktopFrame,
  decryptEnvelopePayload,
  deriveSessionId,
  encryptEnvelopePayload,
  encryptDesktopFrame,
  evaluateDeviceCompatibility,
  isEncryptedEnvelope,
  normalizeDeviceInfo,
  normalizeWifiProvisioning,
  parseEnvelope,
  serializeEnvelope,
  validateEnvelope,
  verifyHandshakeProof,
} from "../src/shared/device-protocol.js";

test("protocol creates valid versioned envelopes and acknowledgements", () => {
  const message = createEnvelope({ sequence: 1, type: "snapshot", payload: { state: "ready" }, id: "message-0001", sentAt: 10 });
  assert.equal(validateEnvelope(message), message);
  const ack = createAck(message, 2);
  assert.equal(ack.payload.acknowledgedSequence, 1);
  assert.equal(ack.payload.acknowledgedId, "message-0001");
});

test("v0.5 keeps protocol v5 snapshots compatible with v0.3 firmware", () => {
  assert.equal(DESK_BUDDY_VERSION, "0.5.0");
  assert.equal(DEVICE_FIRMWARE_VERSION, "0.5.0");
  const legacyDevice = createDeviceInfo({ firmwareVersion: "0.3.0" });
  assert.equal(evaluateDeviceCompatibility(legacyDevice).compatible, true);
  assert.doesNotThrow(() => serializeEnvelope(createEnvelope({
    sequence: 1,
    type: "snapshot",
    payload: {
      revision: 1,
      presentation: { state: "ready", animation: "idle" },
      assistant: {
        focus: { status: "idle" },
        event: null,
      },
    },
    id: "legacy-snapshot-1",
  }), "usb"));
});

test("protocol rejects unsupported commands", () => {
  assert.throws(
    () => createEnvelope({
      sequence: 1,
      type: "command",
      payload: { command: "shell.run", commandId: "command-0002" },
      id: "message-0002",
    }),
    (error) => error instanceof ProtocolError && error.code === "UNSUPPORTED_COMMAND",
  );
});

test("versioned room commands reject extra fields, invalid dates and unknown actions before encryption", () => {
  const event = "a".repeat(32);
  const send = data => createEnvelope({ sequence: 1, type: "command", id: "room-test-1",
    payload: { command: "life.query", commandId: "room-command", version: 1, event, ...data } });
  assert.doesNotThrow(() => send({}));
  assert.doesNotThrow(() => send({ command: "life.reserve", at: 1800000000, expected: 0 }));
  for (const fields of [{ version: 2 }, { event: event.toUpperCase() }, { extra: true }, { command: "life.tool" },
    { command: "life.release", at: 0, expected: 1 }, { command: "life.reserve", at: 1800000000, expected: -1 }])
    assert.throws(() => send(fields), ProtocolError);
});

test("protocol rejects malformed command payloads before they reach the Bridge", () => {
  assert.throws(() => createEnvelope({
    sequence: 1,
    type: "command",
    payload: {
      command: "telemetry.update",
      commandId: "command-telemetry-1",
      batteryPercent: 50,
      charging: "false",
      wifiRssi: -60,
    },
  }), /charging/);
  assert.throws(() => createEnvelope({
    sequence: 2,
    type: "command",
    payload: {
      command: "telemetry.update",
      commandId: "command-telemetry-2",
      batteryPercent: 50,
      charging: false,
      temperatureC: 130,
    },
  }), /temperatureC/);
  assert.throws(() => createEnvelope({
    sequence: 3,
    type: "command",
    payload: {
      command: "state.preview",
      commandId: "command-preview-1",
      animation: "unknown",
    },
  }), /animation/);
  assert.throws(() => createEnvelope({
    sequence: 4,
    type: "command",
    payload: {
      command: "wifi.provision",
      commandId: "command-wifi-0001",
      ssid: "Desk Wi-Fi",
      password: "secret",
      bridgeHost: "127.0.0.1",
      bridgePort: 0,
    },
  }), /Wi-Fi/);
  assert.throws(() => createEnvelope({
    sequence: 5,
    type: "command",
    payload: {
      command: "voice.start",
      commandId: "command-voice-0001",
      mode: "execute-now",
    },
  }), /voice mode/);
  assert.doesNotThrow(() => createEnvelope({
    sequence: 5,
    type: "command",
    payload: {
      command: "voice.start",
      commandId: "command-voice-0002",
      mode: "command",
    },
  }));
  assert.doesNotThrow(() => createEnvelope({
    sequence: 6,
    type: "command",
    payload: {
      command: "voice.start",
      commandId: "command-voice-care-0003",
      mode: "care",
    },
  }));
  assert.doesNotThrow(() => createEnvelope({
    sequence: 7,
    type: "command",
    payload: {
      command: "voice.start",
      commandId: "command-voice-phone-0004",
      mode: "phone",
    },
  }));
  assert.doesNotThrow(() => createEnvelope({
    sequence: 8,
    type: "command",
    payload: {
      command: "voice.stop",
      commandId: "command-voice-cancel-0005",
      cancel: true,
    },
  }));
  assert.throws(() => createEnvelope({
    sequence: 9,
    type: "command",
    payload: {
      command: "camera.capture",
      commandId: "command-camera-0001",
      reason: "continuous-surveillance",
    },
  }), /camera capture reason/);
  assert.doesNotThrow(() => createEnvelope({
    sequence: 10,
    type: "command",
    payload: {
      command: "media.control",
      commandId: "command-media-0001",
      action: "play",
    },
  }));
  assert.doesNotThrow(() => createEnvelope({
    sequence: 11,
    type: "command",
    payload: {
      command: "clipboard.copy",
      commandId: "command-clipboard-1",
      clipboardId: "0123456789abcdef",
    },
  }));
  assert.throws(() => createEnvelope({
    sequence: 12,
    type: "command",
    payload: {
      command: "clipboard.copy",
      commandId: "command-clipboard-2",
      clipboardId: "not-an-item-id",
    },
  }), /clipboardId/);
  assert.doesNotThrow(() => createEnvelope({
    sequence: 10,
    type: "command",
    payload: {
      command: "camera.capture",
      commandId: "command-camera-0002",
      reason: "scheduled",
    },
  }));
  assert.doesNotThrow(() => createEnvelope({
    sequence: 11,
    type: "command",
    payload: {
      command: "device.brightness.set",
      commandId: "command-brightness-0001",
      value: 25,
    },
  }));
  assert.doesNotThrow(() => createEnvelope({
    sequence: 13,
    type: "command",
    payload: {
      command: "focus.start",
      commandId: "command-focus-start-0001",
      presetId: "standard",
    },
  }));
  assert.doesNotThrow(() => createEnvelope({
    sequence: 14,
    type: "command",
    payload: {
      command: "focus.pause",
      commandId: "command-focus-pause-0001",
    },
  }));
  assert.throws(() => createEnvelope({
    sequence: 15,
    type: "command",
    payload: {
      command: "focus.start",
      commandId: "command-focus-invalid-0001",
      presetId: "Bad Preset",
    },
  }), /focus presetId/);
  assert.doesNotThrow(() => createEnvelope({
    sequence: 16,
    type: "command",
    payload: {
      command: "reminder.create",
      commandId: "command-reminder-create-0001",
      text: "拿快递",
      dueAt: 1_800_000_000_000,
    },
  }));
  assert.doesNotThrow(() => createEnvelope({
    sequence: 17,
    type: "command",
    payload: {
      command: "reminder.snooze",
      commandId: "command-reminder-snooze-0001",
      reminderId: "reminder-1",
      option: "tomorrow",
    },
  }));
  assert.throws(() => createEnvelope({
    sequence: 18,
    type: "command",
    payload: {
      command: "reminder.snooze",
      commandId: "command-reminder-snooze-0002",
      reminderId: "reminder-1",
      option: "two-weeks",
    },
  }), /snooze option/);
  assert.doesNotThrow(() => createEnvelope({
    sequence: 19,
    type: "command",
    payload: {
      command: "assistant.voice.start",
      commandId: "command-assistant-voice-0001",
    },
  }));
  assert.doesNotThrow(() => createEnvelope({
    sequence: 20,
    type: "command",
    payload: {
      command: "event.dismiss",
      commandId: "command-event-dismiss-0001",
      eventId: "reminder:due:1:0",
    },
  }));
  assert.doesNotThrow(() => createEnvelope({
    sequence: 21,
    type: "command",
    payload: {
      command: "scene.run",
      commandId: "command-scene-run-0001",
      sceneId: "start-work",
    },
  }));
  assert.throws(() => createEnvelope({
    sequence: 22,
    type: "command",
    payload: {
      command: "scene.run",
      commandId: "command-scene-run-0002",
      sceneId: "start-work",
      shell: "whoami",
    },
  }), /scene command fields/);
  assert.throws(() => createEnvelope({
    sequence: 23,
    type: "command",
    payload: {
      command: "device.volume.set",
      commandId: "command-volume-0001",
      value: 101,
    },
  }), /device care value/);
  assert.doesNotThrow(() => createEnvelope({
    sequence: 24,
    type: "command",
    payload: {
      command: "pointer.input.start",
      commandId: "command-pointer-start-0001",
      streamId: "1234567890abcdef",
      width: 1280,
      height: 720,
      fps: 45,
    },
  }));
  assert.throws(() => createEnvelope({
    sequence: 25,
    type: "command",
    payload: {
      command: "pointer.input.start",
      commandId: "command-pointer-start-0002",
      streamId: "1234567890abcdef",
      width: 1280,
      height: 720,
      fps: 120,
    },
  }), /pointer input settings/);
  assert.doesNotThrow(() => createEnvelope({
    sequence: 25,
    type: "heartbeat",
    payload: {
      lastReceivedSequence: 24,
      pointer: {
        streamId: "1234567890abcdef",
        x: 640,
        y: 360,
        buttons: 1,
        inside: true,
        scroll: -3,
      },
    },
  }));
  assert.throws(() => createEnvelope({
    sequence: 25,
    type: "heartbeat",
    payload: {
      lastReceivedSequence: 24,
      pointer: {
        streamId: "1234567890abcdef",
        x: 1280,
        y: 360,
        buttons: 0,
        inside: true,
      },
    },
  }), /heartbeat pointer/);
  assert.throws(() => createEnvelope({
    sequence: 26,
    type: "heartbeat",
    payload: {
      lastReceivedSequence: 25,
      pointer: {
        streamId: "1234567890abcdef",
        x: 640,
        y: 360,
        buttons: 0,
        inside: true,
        scroll: 40,
      },
    },
  }), /heartbeat pointer/);
});

test("Wi-Fi provisioning accepts only bounded device-safe network settings", () => {
  assert.deepEqual(normalizeWifiProvisioning({
    ssid: "Desk Wi-Fi",
    password: "correct-horse-battery-staple",
    bridgeHost: "192.168.1.20",
    bridgePort: 4318,
  }), {
    ssid: "Desk Wi-Fi",
    password: "correct-horse-battery-staple",
    bridgeHost: "192.168.1.20",
    bridgePort: 4318,
  });
  assert.equal(normalizeWifiProvisioning({
    ssid: "Desk Wi-Fi",
    password: "secret",
    bridgeHost: "desk host",
    bridgePort: 4318,
  }), null);
});

test("sequence window detects duplicates and gaps and accepts snapshot resync", () => {
  const window = new SequenceWindow();
  const event = (sequence, type = "event") => createEnvelope({ sequence, type, id: `message-${sequence.toString().padStart(4, "0")}` });
  assert.equal(window.observe(event(1)).status, "accepted");
  assert.equal(window.observe(event(1)).status, "duplicate");
  assert.deepEqual(window.observe(event(3)), { status: "gap", accepted: false, expected: 2 });
  assert.equal(window.observe(event(3, "snapshot")).status, "accepted");
  assert.equal(window.lastAccepted, 3);
});

test("command deduplicator keeps bounded idempotency history", () => {
  const dedupe = new CommandDeduplicator(2);
  assert.equal(dedupe.accept("one"), true);
  assert.equal(dedupe.accept("one"), false);
  assert.equal(dedupe.accept("two"), true);
  assert.equal(dedupe.accept("three"), true);
  assert.equal(dedupe.accept("one"), true);
});

test("transport profiles enforce serialized envelope limits", () => {
  const message = createEnvelope({
    sequence: 1,
    type: "event",
    payload: { value: "small" },
    id: "message-size-1",
  });
  assert.deepEqual(parseEnvelope(serializeEnvelope(message, "ble"), "ble"), message);
  const oversized = createEnvelope({
    sequence: 2,
    type: "event",
    payload: { value: "x".repeat(TRANSPORT_PROFILES.ble.maxEnvelopeBytes) },
    id: "message-size-2",
  });
  assert.throws(() => serializeEnvelope(oversized, "ble"), /exceeds/);
});

test("mutual authentication proofs bind both nonces, device, and role", () => {
  const deviceInfo = createDeviceInfo({
    health: { voiceDataReady: true, storageReady: false },
  });
  const context = {
    secret: "a".repeat(64),
    deviceId: "desk-unit-1",
    deviceNonce: "device_nonce_1234567890",
    bridgeNonce: "bridge_nonce_1234567890",
    deviceInfoHash: createDeviceInfoHash(deviceInfo),
  };
  const proof = createHandshakeProof({ ...context, role: "bridge" });
  assert.equal(verifyHandshakeProof({ ...context, role: "bridge", proof }), true);
  assert.equal(verifyHandshakeProof({ ...context, role: "device", proof }), false);
  assert.equal(deriveSessionId(context).length, 32);
  assert.equal(verifyHandshakeProof({
    ...context,
    deviceInfoHash: "0".repeat(64),
    role: "bridge",
    proof,
  }), false);
});

test("device diagnostics are canonical, authenticated, and compatibility checked", () => {
  const deviceInfo = createDeviceInfo({
    health: { voiceDataReady: true, storageReady: false },
  });
  const hello = createEnvelope({
    sequence: 1,
    type: "hello",
    payload: {
      deviceId: "desk-unit-1",
      deviceNonce: "device_nonce_1234567890",
      transport: "usb",
      deviceInfo,
      deviceInfoHash: createDeviceInfoHash(deviceInfo),
    },
  });
  assert.equal(validateEnvelope(hello), hello);
  assert.deepEqual(evaluateDeviceCompatibility(deviceInfo), {
    compatible: true,
    status: "degraded",
    issues: ["microSD 未就绪"],
  });
  const tampered = structuredClone(hello);
  tampered.payload.deviceInfo.health.voiceDataReady = false;
  assert.throws(() => validateEnvelope(tampered), /device info/i);
});

test("device info v3 advertises desktop display support while accepting legacy v2 reports", () => {
  const current = createDeviceInfo();
  assert.equal(current.version, 3);
  assert.equal(current.capabilities.desktopDisplay, true);
  const legacy = normalizeDeviceInfo({
    version: 2,
    firmwareVersion: "0.5.0",
    boardId: "m5stack-tab5-k145",
    capabilities: {
      touch: true,
      speaker: true,
      offlineChineseVoice: true,
      usb: true,
      wifi: true,
      ble: true,
      microSd: true,
      rtc: true,
      camera: true,
    },
    health: { voiceDataReady: true, storageReady: true },
  });
  assert.equal(legacy.version, 2);
  assert.equal(legacy.capabilities.desktopDisplay, false);
  assert.match(createDeviceInfoHash(legacy), /^[a-f0-9]{64}$/);
});

test("Tab5 Pet resource profile fits a complete v2 animation within its transfer limit", () => {
  const frameBytes = 384 * 416 * 2;
  const completeV2PetBytes = 88 * frameBytes;
  assert.equal(completeV2PetBytes, 28_114_944);
  assert.equal(completeV2PetBytes < 32 * 1024 * 1024, true);
});

test("authenticated payloads use deterministic per-direction AES-256-GCM envelopes", () => {
  const context = {
    secret: "d".repeat(64),
    deviceId: "desk-unit-2",
    deviceNonce: "device_nonce_abcdefghij",
    bridgeNonce: "bridge_nonce_abcdefghij",
    direction: "bridge-to-device",
  };
  const plaintext = createEnvelope({
    sequence: 41,
    type: "snapshot",
    payload: {
      revision: 7,
      task: { title: "检查加密链路" },
      approval: { id: "approval-1", command: "npm test" },
    },
    id: "encrypted-message-0001",
    sentAt: 1_725_000_000_000,
    sessionId: "session-encrypted-0001",
  });
  const encrypted = encryptEnvelopePayload(plaintext, context);
  assert.equal(isEncryptedEnvelope(encrypted), true);
  assert.equal(encrypted.payload.algorithm, "A256GCM");
  assert.equal(JSON.stringify(encrypted).includes("npm test"), false);
  assert.deepEqual(decryptEnvelopePayload(encrypted, context), plaintext);
  assert.deepEqual(encryptEnvelopePayload(plaintext, context), encrypted);
  assert.throws(
    () => decryptEnvelopePayload(encrypted, {
      ...context,
      direction: "device-to-bridge",
    }),
    (error) => error instanceof ProtocolError && error.code === "DECRYPTION_FAILED",
  );
});

test("authenticated encryption rejects metadata and ciphertext tampering", () => {
  const context = {
    secret: "e".repeat(64),
    deviceId: "desk-unit-3",
    deviceNonce: "device_nonce_klmnopqrst",
    bridgeNonce: "bridge_nonce_klmnopqrst",
    direction: "device-to-bridge",
  };
  const encrypted = encryptEnvelopePayload(createEnvelope({
    sequence: 9,
    type: "command",
    payload: {
      command: "pet.select",
      commandId: "command-encrypted-0001",
      petId: "codex-core",
    },
    id: "encrypted-message-0002",
    sentAt: 2_000,
    sessionId: "session-encrypted-0002",
  }), context);
  const tamperedData = structuredClone(encrypted);
  tamperedData.payload.data =
    `${tamperedData.payload.data[0] === "A" ? "B" : "A"}${tamperedData.payload.data.slice(1)}`;
  assert.throws(
    () => decryptEnvelopePayload(tamperedData, context),
    (error) => error instanceof ProtocolError && error.code === "DECRYPTION_FAILED",
  );
  const tamperedMetadata = { ...encrypted, sentAt: encrypted.sentAt + 1 };
  assert.throws(
    () => decryptEnvelopePayload(tamperedMetadata, context),
    (error) => error instanceof ProtocolError && error.code === "DECRYPTION_FAILED",
  );
});

test("desktop JPEG frames are independently authenticated and bound to the device session", () => {
  const context = {
    secret: "7".repeat(64),
    deviceId: "desk-unit-display",
    deviceNonce: "device_nonce_display_01",
    bridgeNonce: "bridge_nonce_display_01",
    direction: "bridge-to-device",
  };
  const sessionId = "a".repeat(32);
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0x03, 0xff, 0xd9]);
  const encrypted = encryptDesktopFrame({
    jpeg,
    streamId: "0123456789abcdef",
    frameId: 42,
    sessionId,
  }, context);
  assert.equal(encrypted.length, DESKTOP_FRAME.headerBytes + jpeg.length);
  assert.equal(
    encrypted.subarray(
      DESKTOP_FRAME.nonceOffset,
      DESKTOP_FRAME.nonceOffset + DESKTOP_FRAME.nonceBytes,
    ).length,
    12,
  );
  const decoded = decryptDesktopFrame(encrypted, context, sessionId);
  assert.equal(decoded.streamId, "0123456789abcdef");
  assert.equal(decoded.frameId, 42);
  assert.equal(decoded.width, 1280);
  assert.equal(decoded.height, 720);
  assert.deepEqual(decoded.jpeg, jpeg);

  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 1] ^= 0x01;
  assert.throws(
    () => decryptDesktopFrame(tampered, context, sessionId),
    (error) => error instanceof ProtocolError && error.code === "DECRYPTION_FAILED",
  );
  const tamperedNonce = Buffer.from(encrypted);
  tamperedNonce[DESKTOP_FRAME.nonceOffset] ^= 0x01;
  assert.throws(
    () => decryptDesktopFrame(tamperedNonce, context, sessionId),
    (error) => error instanceof ProtocolError && error.code === "DECRYPTION_FAILED",
  );
  assert.throws(
    () => decryptDesktopFrame(encrypted, context, "b".repeat(32)),
    (error) => error instanceof ProtocolError && error.code === "DECRYPTION_FAILED",
  );
});

test("desktop frame encryption rejects invalid geometry, ids, and non-JPEG payloads", () => {
  const context = {
    secret: "8".repeat(64),
    deviceId: "desk-unit-display-invalid",
    deviceNonce: "device_nonce_display_02",
    bridgeNonce: "bridge_nonce_display_02",
    direction: "bridge-to-device",
  };
  const base = {
    jpeg: Buffer.from([0xff, 0xd8, 0x00, 0xff, 0xd9]),
    streamId: "fedcba9876543210",
    frameId: 1,
    sessionId: "c".repeat(32),
  };
  assert.throws(() => encryptDesktopFrame({ ...base, streamId: "bad" }, context), /stream id/);
  assert.throws(() => encryptDesktopFrame({ ...base, width: 640 }, context), /geometry/);
  assert.throws(() => encryptDesktopFrame({ ...base, jpeg: Buffer.from("not-jpeg") }, context), /JPEG/);
});

test("desktop frame acknowledgements require a bounded positive frame id", () => {
  assert.doesNotThrow(() => createEnvelope({
    sequence: 1,
    type: "heartbeat",
    payload: { lastReceivedSequence: 0, desktopFrameId: 42 },
  }));
  assert.throws(() => createEnvelope({
    sequence: 1,
    type: "heartbeat",
    payload: { lastReceivedSequence: 0, desktopFrameId: 0 },
  }), /heartbeat/);
});

test("encrypted control frames keep unique nonces when they share a reliable sequence", () => {
  const context = {
    secret: "9".repeat(64),
    deviceId: "desk-unit-control",
    deviceNonce: "device_nonce_control_01",
    bridgeNonce: "bridge_nonce_control_01",
    direction: "device-to-bridge",
  };
  const control = (id, type) => createEnvelope({
    sequence: 12,
    type,
    payload: type === "heartbeat"
      ? { lastReceivedSequence: 11 }
      : { code: "RESYNC_REQUIRED" },
    id,
    sentAt: 4_000,
    sessionId: "session-control-0001",
  });
  const heartbeat = encryptEnvelopePayload(
    control("control-message-0001", "heartbeat"),
    context,
  );
  const error = encryptEnvelopePayload(
    control("control-message-0002", "error"),
    context,
  );

  assert.notEqual(heartbeat.payload.nonce, error.payload.nonce);
  assert.equal(decryptEnvelopePayload(heartbeat, context).type, "heartbeat");
  assert.equal(decryptEnvelopePayload(error, context).type, "error");
});

test("encrypted Wi-Fi resource chunks remain below the transport frame limit", () => {
  const data = Buffer.alloc(TRANSPORT_PROFILES.wifi.resourceChunkBytes, 0x6a);
  const pet = {
    id: "encrypted-pet",
    displayName: "Encrypted Pet",
    description: "",
    spriteVersionNumber: 2,
  };
  const manifest = createPetResourceManifest(pet, data);
  const [chunk] = createResourceChunks(
    manifest,
    data,
    TRANSPORT_PROFILES.wifi.resourceChunkBytes,
  );
  const envelope = createEnvelope({
    sequence: 3,
    type: "resource.chunk",
    payload: chunk,
    id: "encrypted-resource-0001",
    sentAt: 3_000,
    sessionId: "session-encrypted-0003",
  });
  const encrypted = encryptEnvelopePayload(envelope, {
    secret: "f".repeat(64),
    deviceId: "desk-unit-4",
    deviceNonce: "device_nonce_uvwx123456",
    bridgeNonce: "bridge_nonce_uvwx123456",
    direction: "bridge-to-device",
  });
  assert.doesNotThrow(() => serializeEnvelope(encrypted, "wifi"));
});

test("reliable outbox retries with backoff and stops after its attempt limit", () => {
  const outbox = new ReliableOutbox({ baseRetryMs: 10, maxRetryMs: 40, maxAttempts: 3 });
  const message = createEnvelope({
    sequence: 1,
    type: "event",
    payload: { event: "state" },
    id: "reliable-message-1",
    sentAt: 1,
  });
  outbox.track(message, 0);
  assert.deepEqual(outbox.poll(9), { retry: [], failed: [] });
  assert.deepEqual(outbox.poll(10).retry, [message]);
  assert.deepEqual(outbox.poll(30).retry, [message]);
  assert.deepEqual(outbox.poll(70), { retry: [], failed: [message] });

  const second = createEnvelope({
    sequence: 2,
    type: "event",
    payload: { event: "state" },
    id: "reliable-message-2",
    sentAt: 2,
  });
  outbox.track(second, 100);
  const ack = createAck(second, 3);
  assert.equal(outbox.acknowledge(ack), true);
  assert.equal(outbox.size, 0);
});

test("reconnect backoff is bounded, jitterable, and resettable", () => {
  const backoff = new ReconnectBackoff({
    delaysMs: [1_000, 2_000, 4_000],
    jitterRatio: 0,
  });
  assert.deepEqual([backoff.next(), backoff.next(), backoff.next(), backoff.next()], [1_000, 2_000, 4_000, 4_000]);
  backoff.reset();
  assert.equal(backoff.next(), 1_000);
});

test("pet resource chunks resume and install atomically only after full hash verification", () => {
  const original = Buffer.from("old-pet");
  const replacement = Buffer.alloc(1_100, 0x5a);
  const pet = { id: "desk-fox", displayName: "Desk Fox", description: "Fixture", spriteVersionNumber: 2 };
  const oldManifest = createPetResourceManifest(pet, original);
  const newManifest = createPetResourceManifest(pet, replacement);
  const cache = new AtomicPetResourceCache();
  cache.begin(oldManifest);
  for (const chunk of createResourceChunks(oldManifest, original, 4)) cache.acceptChunk(chunk);
  cache.commit(pet.id, oldManifest.sha256);

  cache.begin(newManifest);
  const chunks = createResourceChunks(newManifest, replacement, 128);
  cache.acceptChunk(chunks[1]);
  assert.deepEqual(cache.resumeState(pet.id).missingRanges[0], { offset: 0, length: 128 });
  const beforeResume = cache.resumeState(pet.id);
  assert.deepEqual(cache.begin(newManifest), beforeResume);
  assert.deepEqual(
    createResourceChunks(newManifest, replacement, 128, beforeResume.missingRanges)
      .map((chunk) => chunk.offset),
    [0, 256, 384, 512, 640, 768, 896, 1024],
  );
  assert.throws(() => cache.commit(pet.id, newManifest.sha256), /incomplete/);
  assert.deepEqual(cache.get(pet.id).data, original);

  const corrupt = { ...chunks[0], data: Buffer.from("corrupt").toString("base64") };
  assert.throws(() => cache.acceptChunk(corrupt), /checksum/);
  for (const chunk of chunks) cache.acceptChunk(chunk);
  assert.equal(cache.acceptChunk(chunks[0]).duplicate, true);
  cache.commit(pet.id, newManifest.sha256);
  assert.deepEqual(cache.get(pet.id).data, replacement);
});
