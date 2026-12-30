import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import {
  AtomicPetResourceCache,
  CommandDeduplicator,
  CONNECTION_TIMEOUT_MS,
  DESKTOP_FRAME,
  HANDSHAKE_MESSAGE_TYPES,
  HEARTBEAT_INTERVAL_MS,
  PetResourceAssembler,
  ProtocolError,
  RELIABLE_MESSAGE_TYPES,
  ReliableOutbox,
  SequenceWindow,
  TRANSPORT_PROFILES,
  createEnvelope,
  createDeviceInfo,
  createDeviceInfoHash,
  createHandshakeNonce,
  createHandshakeProof,
  createPetResourceManifest,
  decryptEnvelopePayload,
  deriveSessionId,
  encryptEnvelopePayload,
  encryptDesktopFrame,
  isEncryptedEnvelope,
  iterateResourceChunks,
  normalizeDeviceInfo,
  validateEnvelope,
  verifyHandshakeProof,
} from "../shared/device-protocol.js";

const HANDSHAKE_TYPES = new Set(HANDSHAKE_MESSAGE_TYPES);

function deviceDiagnostics(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = {};
  for (const field of ["uptimeMs", "freeInternalBytes", "largestInternalBlockBytes", "freePsramBytes",
    "failedSends", "lastSendFailure", "lastCryptoStage", "lastCryptoResult",
    "freeDmaBytes", "largestDmaBlockBytes", "controlCryptoBackend", "controlCryptoSelfTest",
    "pollingAesBlocks", "runningAppOffset", "firmwareElfId",
    "resetReason", "rawResetReason", "previousLoopStage", "loopWatchdogState", "loopWatchdogTimeoutMs",
    "bleNotifyFailures", "bleLastNotifyStatus", "bleLastNotifyCode"]) {
    const number = value[field];
    if (Number.isInteger(number) && number >= (field === "lastCryptoResult" ? -2147483648 : 0) &&
        number <= 4294967295) result[field] = number;
  }
  return Object.keys(result).length ? result : null;
}

const DEFAULT_RELIABLE_WINDOWS = Object.freeze({
  usb: 1,
  wifi: 24,
  ble: 1,
  memory: 64,
});

const DEFAULT_RETRY_OPTIONS = Object.freeze({
  ble: Object.freeze({ baseRetryMs: 1_500, maxRetryMs: 8_000, maxAttempts: 6 }),
});

export class DeviceSession extends EventEmitter {
  #nextSequence = 1;
  #receiveWindow = new SequenceWindow();
  #outbox;
  #commandDeduplicator;
  #timer = null;
  #handshake = null;
  #readyEnvelopeId = null;
  #started = false;
  #handshakeStartedAt = 0;
  #usbHandshakeWakeAttempts = 0;
  #reliableQueue = [];
  #resourceTransfers = [];
  #resourcePumpActive = false;
  #deliveryWaiters = new Map();
  #desktopDiagnosticStreamId = null;

  constructor({
    role,
    transport,
    deviceId = null,
    secret = null,
    pairingCode = null,
    deviceInfo = null,
    secretResolver = null,
    pairClaimHandler = null,
    snapshotProvider = null,
    commandHandler = null,
    resourceCache = new AtomicPetResourceCache(),
    now = Date.now,
    nonceFactory = createHandshakeNonce,
    heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
    connectionTimeoutMs = CONNECTION_TIMEOUT_MS,
    handshakeTimeoutMs = role === "bridge" && transport?.kind === "usb" ? 10_000 : 30_000,
    maxUsbHandshakeWakeAttempts = 1,
    maxReliableInFlight = DEFAULT_RELIABLE_WINDOWS[transport?.kind] ?? 16,
    maxQueuedReliable = 8_192,
    retry = DEFAULT_RETRY_OPTIONS[transport?.kind] ?? {},
  } = {}) {
    super();
    if (!["bridge", "device"].includes(role)) throw new TypeError("DeviceSession role must be bridge or device");
    if (!transport?.on || typeof transport.send !== "function") throw new TypeError("DeviceSession requires a transport");
    if (role === "device" && (!deviceId || (!secret && !pairingCode))) {
      throw new TypeError("Device sessions require deviceId and either a secret or pairing code");
    }
    if (role === "bridge" && typeof secretResolver !== "function") {
      throw new TypeError("Bridge sessions require a secretResolver");
    }
    if (connectionTimeoutMs <= heartbeatIntervalMs) throw new RangeError("Connection timeout must exceed heartbeat interval");
    if (!Number.isFinite(handshakeTimeoutMs) || handshakeTimeoutMs < 1_000) {
      throw new RangeError("Handshake timeout must be at least one second");
    }
    if (!Number.isInteger(maxUsbHandshakeWakeAttempts) || maxUsbHandshakeWakeAttempts < 0) {
      throw new RangeError("USB handshake wake attempt limit cannot be negative");
    }
    if (!Number.isInteger(maxReliableInFlight) || maxReliableInFlight < 1) {
      throw new RangeError("Reliable in-flight limit must be positive");
    }
    if (!Number.isInteger(maxQueuedReliable) || maxQueuedReliable < 1) {
      throw new RangeError("Reliable queue limit must be positive");
    }
    this.role = role;
    this.transport = transport;
    this.deviceId = deviceId;
    this.secret = secret;
    this.pairingCode = pairingCode;
    this.deviceInfo = role === "device"
      ? normalizeDeviceInfo(deviceInfo) ?? createDeviceInfo()
      : null;
    this.deviceInfoHash = this.deviceInfo ? createDeviceInfoHash(this.deviceInfo) : null;
    this.secretResolver = secretResolver;
    this.pairClaimHandler = pairClaimHandler;
    this.snapshotProvider = snapshotProvider;
    this.commandHandler = commandHandler;
    this.resourceCache = resourceCache;
    this.now = now;
    this.nonceFactory = nonceFactory;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.connectionTimeoutMs = connectionTimeoutMs;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.maxUsbHandshakeWakeAttempts = maxUsbHandshakeWakeAttempts;
    this.maxReliableInFlight = maxReliableInFlight;
    this.maxQueuedReliable = maxQueuedReliable;
    this.state = "idle";
    this.sessionId = null;
    this.deviceDiagnostics = null;
    this.lastReceivedAt = 0;
    this.lastSentAt = 0;
    this.#outbox = new ReliableOutbox(retry);
    this.#commandDeduplicator = new CommandDeduplicator(512);
    this.onTransportMessage = (message) => {
      this.#receive(message).catch((error) => {
        if (!this.#started) return;
        this.emit("sessionError", error);
        if (["DECRYPTION_FAILED", "ENCRYPTION_REQUIRED"].includes(error?.code)) {
          this.emit("authenticationFailed", {
            deviceId: this.deviceId,
            reason: error.code,
          });
          this.#close("authentication");
        }
      });
    };
    this.onTransportClose = () => this.#handleClose();
    this.onTransportError = (error) => this.#handleTransportFailure(error);
  }

  get ready() {
    return this.state === "ready";
  }

  get #authenticated() {
    return this.ready || this.state === "confirming";
  }

  get pendingAcknowledgements() {
    return this.#outbox.size;
  }

  get queuedMessages() {
    return this.#reliableQueue.length + this.#resourceTransfers.length;
  }

  start({ autoTick = true } = {}) {
    if (this.#started) return;
    this.#started = true;
    this.state = "handshaking";
    this.lastReceivedAt = this.now();
    this.lastSentAt = this.now();
    this.#handshakeStartedAt = this.now();
    this.transport.on("message", this.onTransportMessage);
    this.transport.on("close", this.onTransportClose);
    this.transport.on("error", this.onTransportError);
    if (autoTick) {
      this.#timer = setInterval(() => this.tick(), Math.min(250, Math.max(50, this.heartbeatIntervalMs / 4)));
      this.#timer.unref?.();
    }
    if (this.role === "device") {
      const deviceNonce = this.nonceFactory();
      this.#handshake = {
        deviceId: this.deviceId,
        deviceNonce,
        bridgeNonce: null,
        deviceInfoHash: this.deviceInfoHash,
      };
      if (this.secret) this.#sendHello();
      else {
        this.#send("pair.request", {
          deviceId: this.deviceId,
          deviceNonce,
          pairingCode: this.pairingCode,
        });
      }
    }
  }

  tick(now = this.now()) {
    if (!this.#started || ["closed", "rejected"].includes(this.state)) return;
    const { retry, failed } = this.#outbox.poll(now);
    for (const envelope of retry) {
      try {
        this.transport.send(envelope);
      } catch (error) {
        this.#handleTransportFailure(error);
        return;
      }
      this.lastSentAt = now;
      this.emit("retry", envelope);
    }
    if (failed.length) {
      this.state = "stale";
      const type = failed.length === 1 ? failed[0].type : null;
      const reason = ["snapshot", "command", "event", "ready"].includes(type) ? `ack-${type}` : "ack-other";
      this.emit("reliabilityFailure", failed);
      this.#close(reason);
      return;
    }
    if (!this.ready && now - this.#handshakeStartedAt >= this.handshakeTimeoutMs) {
      if (
        this.role === "bridge" &&
        this.transport.kind === "usb" &&
        // An empty line resets the board's sequences. Only wake a silent port.
        this.#receiveWindow.lastAccepted === 0 &&
        this.#usbHandshakeWakeAttempts < this.maxUsbHandshakeWakeAttempts
      ) {
        this.#usbHandshakeWakeAttempts += 1;
        this.#handshakeStartedAt = now;
        this.transport.wakeDevice?.();
        return;
      }
      this.state = "stale";
      this.emit("timeout", { phase: "handshake" });
      this.#close("handshake-timeout");
      return;
    }
    if (this.ready && now - this.lastReceivedAt >= this.connectionTimeoutMs) {
      this.state = "stale";
      this.emit("timeout", { phase: "connection" });
      this.#close("connection-timeout");
      return;
    }
    if (this.ready && now - this.lastSentAt >= this.heartbeatIntervalMs) {
      try {
        this.#send("heartbeat", { lastReceivedSequence: this.#receiveWindow.lastAccepted }, false);
      } catch (error) {
        this.#handleTransportFailure(error);
      }
    }
  }

  sendSnapshot(snapshot = this.snapshotProvider?.()) {
    if (this.role !== "bridge" || !this.ready) throw new Error("Only an authenticated bridge can send snapshots");
    if (!snapshot || typeof snapshot !== "object") throw new TypeError("Snapshot is required");
    return this.#send("snapshot", snapshot);
  }

  sendEvent(event) {
    if (!this.ready) throw new Error("Session is not authenticated");
    return this.#send("event", event);
  }

  sendEventTracked(event) {
    if (!this.ready) return Promise.reject(new Error("Session is not authenticated"));
    return new Promise((resolve, reject) => {
      try {
        this.#send("event", event, true, { resolve, reject });
      } catch (error) {
        reject(error);
      }
    });
  }

  sendCommand(command, args = {}, commandId) {
    if (!this.ready) throw new Error("Session is not authenticated");
    return this.#send("command", { command, commandId, ...args });
  }

  sendPointer({ streamId, x, y, buttons = 0, inside = true, scroll = 0 } = {}) {
    if (this.role !== "bridge" || !this.ready) {
      throw new Error("Only an authenticated bridge can send pointer input");
    }
    if (
      typeof streamId !== "string" || !/^[a-f0-9]{16}$/.test(streamId) ||
      !Number.isInteger(x) || x < 0 || x >= DESKTOP_FRAME.width ||
      !Number.isInteger(y) || y < 0 || y >= DESKTOP_FRAME.height ||
      !Number.isInteger(buttons) || buttons < 0 || buttons > 1 ||
      !Number.isInteger(scroll) || scroll < -32 || scroll > 32 ||
      typeof inside !== "boolean" || (!inside && (buttons !== 0 || scroll !== 0))
    ) {
      throw new TypeError("Pointer input is invalid");
    }
    return this.#send("heartbeat", {
      lastReceivedSequence: this.#receiveWindow.lastAccepted,
      pointer: { streamId, x, y, buttons, inside, ...(scroll ? { scroll } : {}) },
    }, false);
  }

  sendDesktopFrame({ jpeg, streamId, frameId, width, height, flags = 0 }) {
    if (this.role !== "bridge" || !this.ready) {
      throw new Error("Only an authenticated bridge can send desktop frames");
    }
    if (!["usb", "wifi"].includes(this.transport.kind) || typeof this.transport.sendBinary !== "function") {
      throw new Error("Desktop frames require an authenticated USB or Wi-Fi binary transport");
    }
    const frame = encryptDesktopFrame({
      jpeg,
      streamId,
      frameId,
      width,
      height,
      flags,
      sessionId: this.sessionId,
    }, this.#encryptionContext("outgoing"));
    if (this.#desktopDiagnosticStreamId !== streamId) {
      this.#desktopDiagnosticStreamId = streamId;
      this.emit("desktopFrameDiagnostic", {
        streamId,
        frameId,
        bytes: frame.length,
        sha256: createHash("sha256").update(frame).digest("hex").slice(0, 16),
      });
    }
    // Binary display frames are not part of the reliable protocol and the
    // device does not count them as connection heartbeats. Keep JSON
    // heartbeats running even while the display stream is continuously busy.
    return this.transport.sendBinary(frame);
  }

  requestResource(petId, sha256 = null) {
    if (this.role !== "device" || !this.ready) throw new Error("Only an authenticated device can request resources");
    const resume = this.resourceCache.resumeState(petId);
    return this.#send("resource.request", {
      petId,
      sha256,
      ...(resume?.sha256 ? {
        resumeSha256: resume.sha256,
        missingRanges: resume.missingRanges,
      } : {}),
    });
  }

  sendResource(pet, data, { missingRanges = null } = {}) {
    if (this.role !== "bridge" || !this.ready) throw new Error("Only an authenticated bridge can send resources");
    const manifest = createPetResourceManifest(pet, data);
    const existing = this.#resourceTransfers.find((transfer) => (
      transfer.manifest.petId === manifest.petId &&
      transfer.manifest.sha256 === manifest.sha256
    ));
    if (existing) return existing.manifest;
    const profile = TRANSPORT_PROFILES[this.transport.kind] ?? TRANSPORT_PROFILES.memory;
    this.#resourceTransfers.push({
      manifest,
      phase: "manifest",
      chunks: iterateResourceChunks(
        manifest,
        data,
        profile.resourceChunkBytes,
        missingRanges ?? [{ offset: 0, length: data.length }],
      ),
    });
    this.#pumpResourceTransfers();
    return manifest;
  }

  close() {
    this.#close("local");
  }

  #close(reason) {
    if (!this.#started) return;
    this.#started = false;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#rejectDeliveryWaiters(new Error("Session closed before device confirmation"));
    this.#outbox.clear();
    this.#readyEnvelopeId = null;
    this.#reliableQueue = [];
    this.#resourceTransfers = [];
    this.#desktopDiagnosticStreamId = null;
    this.transport.off("message", this.onTransportMessage);
    this.transport.off("close", this.onTransportClose);
    this.transport.off("error", this.onTransportError);
    let closeError = null;
    try {
      this.transport.close?.();
    } catch (error) {
      closeError = error;
    }
    this.state = "closed";
    this.emit("closed", reason);
    if (closeError) this.emit("sessionError", closeError);
  }

  #send(type, payload, reliable = RELIABLE_MESSAGE_TYPES.includes(type), delivery = null) {
    if (reliable && this.#outbox.size >= this.maxReliableInFlight) {
      if (type === "snapshot") {
        const queuedSnapshot = this.#reliableQueue.find((entry) => entry.type === "snapshot");
        if (queuedSnapshot) {
          queuedSnapshot.payload = payload;
          return null;
        }
      }
      if (this.#reliableQueue.length >= this.maxQueuedReliable) {
        const error = new Error("Reliable send queue exceeded its limit");
        delivery?.reject(error);
        this.emit("sessionError", error);
        this.#close("queue-limit");
        return null;
      }
      const entry = { type, payload, delivery };
      if (type.startsWith("resource.")) {
        this.#reliableQueue.push(entry);
      } else {
        const firstResource = this.#reliableQueue.findIndex((queued) => queued.type.startsWith("resource."));
        if (firstResource === -1) this.#reliableQueue.push(entry);
        else this.#reliableQueue.splice(firstResource, 0, entry);
      }
      return null;
    }
    return this.#transmit(type, payload, reliable, delivery);
  }

  #transmit(type, payload, reliable, delivery = null) {
    const sequence = reliable ? this.#nextSequence++ : this.#nextSequence;
    const plaintextEnvelope = createEnvelope({
      sequence,
      type,
      payload,
      sentAt: this.now(),
      sessionId: this.sessionId,
    });
    const envelope = this.#authenticated && !HANDSHAKE_TYPES.has(type)
      ? encryptEnvelopePayload(plaintextEnvelope, this.#encryptionContext("outgoing"))
      : plaintextEnvelope;
    try {
      this.transport.send(envelope);
    } catch (error) {
      this.#handleTransportFailure(error);
      throw error;
    }
    this.lastSentAt = this.now();
    if (reliable) {
      this.#outbox.track(envelope, this.lastSentAt);
      if (type === "ready" && this.role === "bridge") this.#readyEnvelopeId = envelope.id;
      if (delivery) this.#deliveryWaiters.set(envelope.id, delivery);
    }
    return envelope;
  }

  #flushReliableQueue() {
    while (
      this.#reliableQueue.length > 0 &&
      this.#outbox.size < this.maxReliableInFlight &&
      this.#started
    ) {
      const next = this.#reliableQueue.shift();
      this.#transmit(next.type, next.payload, true, next.delivery);
    }
    this.#pumpResourceTransfers();
  }

  #pumpResourceTransfers() {
    if (this.#resourcePumpActive) return;
    this.#resourcePumpActive = true;
    try {
      while (
        this.#resourceTransfers.length > 0 &&
        this.#reliableQueue.length === 0 &&
        this.#outbox.size < this.maxReliableInFlight &&
        this.#started
      ) {
        const transfer = this.#resourceTransfers[0];
        if (transfer.phase === "manifest") {
          this.#transmit("resource.manifest", transfer.manifest, true);
          transfer.phase = "chunks";
          continue;
        }
        const next = transfer.chunks.next();
        if (!next.done) {
          this.#transmit("resource.chunk", next.value, true);
          continue;
        }
        this.#transmit("resource.commit", {
          petId: transfer.manifest.petId,
          sha256: transfer.manifest.sha256,
        }, true);
        this.#resourceTransfers.shift();
      }
    } finally {
      this.#resourcePumpActive = false;
    }
  }

  #sendAck(envelope) {
    this.#send("ack", {
      acknowledgedId: envelope.id,
      acknowledgedSequence: envelope.sequence,
    }, false);
  }

  async #receive(message) {
    let envelope = validateEnvelope(message);
    this.lastReceivedAt = this.now();
    const handshake = HANDSHAKE_TYPES.has(envelope.type);
    if (this.#authenticated && !handshake && envelope.sessionId !== this.sessionId) {
      this.#send("error", { code: "INVALID_SESSION", message: "Message session does not match" }, false);
      return;
    }
    if (this.#authenticated && !handshake) {
      if (!isEncryptedEnvelope(envelope)) {
        this.#send("error", { code: "ENCRYPTION_REQUIRED" }, false);
        throw new ProtocolError("Authenticated messages must be encrypted", "ENCRYPTION_REQUIRED");
      }
      envelope = decryptEnvelopePayload(envelope, this.#encryptionContext("incoming"));
    } else if (isEncryptedEnvelope(envelope)) {
      throw new ProtocolError("Encryption is not available before authentication", "INVALID_ENCRYPTION_STATE");
    } else if (
      !this.#authenticated &&
      !handshake &&
      !["ack", "error"].includes(envelope.type)
    ) {
      this.#send("error", { code: "AUTHENTICATION_REQUIRED" }, false);
      return;
    }

    if (envelope.type === "ack") {
      if (this.#outbox.acknowledge(envelope)) {
        if (this.state === "confirming" && envelope.payload.acknowledgedId === this.#readyEnvelopeId) {
          this.#readyEnvelopeId = null;
          this.state = "ready";
          this.emit("ready", {
            deviceId: this.deviceId,
            sessionId: this.sessionId,
            deviceInfo: this.deviceInfo,
          });
          if (this.snapshotProvider) this.sendSnapshot();
        }
        const delivery = this.#deliveryWaiters.get(envelope.payload.acknowledgedId);
        this.#deliveryWaiters.delete(envelope.payload.acknowledgedId);
        delivery?.resolve();
        this.#flushReliableQueue();
      }
      return;
    }
    const reliable = RELIABLE_MESSAGE_TYPES.includes(envelope.type);
    if (reliable) {
      const observation = this.#receiveWindow.observe(envelope);
      if (observation.status === "duplicate") {
        this.#sendAck(envelope);
        return;
      }
      if (observation.status === "gap") {
        this.#send("error", {
          code: "RESYNC_REQUIRED",
          expectedSequence: observation.expected,
          receivedSequence: envelope.sequence,
        }, false);
        return;
      }
    }

    if (handshake) {
      if (envelope.type !== "ready" && reliable) {
        this.#sendAck(envelope);
      }
      await this.#handleHandshake(envelope);
      if (envelope.type === "ready" && reliable) {
        this.#sendAck(envelope);
      }
      return;
    }

    if (reliable) this.#sendAck(envelope);

    switch (envelope.type) {
      case "heartbeat":
        this.deviceDiagnostics = deviceDiagnostics(envelope.payload.diagnostics) ?? this.deviceDiagnostics;
        this.transport.acknowledgeBinaryFrame?.(envelope.payload.desktopFrameId);
        this.emit("heartbeat", envelope.payload);
        return;
      case "snapshot":
        this.emit("snapshot", envelope.payload);
        return;
      case "event":
        this.emit("event", envelope.payload);
        return;
      case "command":
        await this.#handleCommand(envelope.payload);
        return;
      case "resource.manifest":
        this.resourceCache.begin(envelope.payload);
        this.emit("resourceStarted", envelope.payload);
        return;
      case "resource.chunk":
        this.resourceCache.acceptChunk(envelope.payload);
        this.emit("resourceProgress", this.resourceCache.resumeState(envelope.payload.petId));
        return;
      case "resource.commit": {
        const manifest = this.resourceCache.commit(envelope.payload.petId, envelope.payload.sha256);
        this.emit("resourceInstalled", manifest);
        return;
      }
      case "resource.request":
        this.emit("resourceRequest", envelope.payload);
        return;
      case "error":
        if (envelope.payload.code === "RESYNC_REQUIRED" && this.role === "bridge" && this.ready) {
          this.emit("remoteError", envelope.payload);
          this.#close("peer-resync");
          return;
        }
        this.emit("remoteError", envelope.payload);
        return;
      default:
    }
  }

  async #handleHandshake(envelope) {
    const payload = envelope.payload;
    if (envelope.type === "pair.request" && this.role === "bridge") {
      if (!["usb", "ble"].includes(this.transport.kind) || typeof this.pairClaimHandler !== "function") {
        this.#send("pair.rejected", { reason: "pairing-not-allowed-on-this-transport" });
        return;
      }
      const paired = await this.pairClaimHandler(payload);
      if (!paired?.secret) {
        this.#send("pair.rejected", { reason: "invalid-or-expired-code" });
        return;
      }
      this.#send("pair.accepted", { deviceId: payload.deviceId, secret: paired.secret });
      this.emit("paired", { deviceId: payload.deviceId });
      return;
    }

    if (envelope.type === "pair.accepted" && this.role === "device") {
      if (payload.deviceId !== this.deviceId) {
        this.state = "rejected";
        this.emit("authenticationFailed", { deviceId: this.deviceId, reason: "pairing-device-id" });
        return;
      }
      this.secret = payload.secret;
      this.pairingCode = null;
      this.emit("paired", { deviceId: this.deviceId, secret: this.secret });
      this.#sendHello();
      return;
    }

    if (envelope.type === "pair.rejected" && this.role === "device") {
      this.state = "rejected";
      this.emit("authenticationFailed", { deviceId: this.deviceId, reason: payload.reason });
      return;
    }

    if (envelope.type === "hello" && this.role === "bridge") {
      const secret = await this.secretResolver(payload.deviceId);
      if (!this.#started) return;
      if (!secret) {
        this.state = "rejected";
        this.#send("error", { code: "DEVICE_NOT_PAIRED" }, false);
        this.emit("authenticationFailed", { deviceId: payload.deviceId, reason: "unpaired" });
        return;
      }
      const bridgeNonce = this.nonceFactory();
      // The board can retry every 10 s, clearing the outbox before retries expire.
      // USB gets a full window on the first hello. BLE counts from attachment.
      const keepDeadline = this.transport.kind === "ble" || (this.transport.kind === "usb" && this.#handshake !== null);
      if (this.ready || !keepDeadline) this.#handshakeStartedAt = this.now();
      this.state = "handshaking";
      this.sessionId = null;
      this.#rejectDeliveryWaiters(new Error("Session restarted before device confirmation"));
      this.#outbox.clear();
      this.#readyEnvelopeId = null;
      this.#reliableQueue = [];
      this.deviceId = payload.deviceId;
      this.deviceDiagnostics = deviceDiagnostics(payload.diagnostics);
      this.secret = secret;
      this.deviceInfo = normalizeDeviceInfo(payload.deviceInfo);
      this.deviceInfoHash = payload.deviceInfoHash;
      this.#handshake = {
        deviceId: payload.deviceId,
        deviceNonce: payload.deviceNonce,
        bridgeNonce,
        deviceInfoHash: payload.deviceInfoHash,
      };
      this.#send("challenge", {
        ...this.#handshake,
        proof: createHandshakeProof({ secret, ...this.#handshake, role: "bridge" }),
      });
      return;
    }

    if (envelope.type === "challenge" && this.role === "device") {
      const matchesHello =
        payload.deviceId === this.#handshake?.deviceId &&
        payload.deviceNonce === this.#handshake?.deviceNonce &&
        payload.deviceInfoHash === this.#handshake?.deviceInfoHash;
      const valid = matchesHello && verifyHandshakeProof({
        secret: this.secret,
        ...payload,
        role: "bridge",
      });
      if (!valid) {
        this.state = "rejected";
        this.emit("authenticationFailed", { deviceId: this.deviceId, reason: "bridge-proof" });
        return;
      }
      this.#handshake.bridgeNonce = payload.bridgeNonce;
      this.#send("authenticate", {
        ...this.#handshake,
        proof: createHandshakeProof({ secret: this.secret, ...this.#handshake, role: "device" }),
      });
      return;
    }

    if (envelope.type === "authenticate" && this.role === "bridge") {
      const matchesChallenge =
        payload.deviceId === this.#handshake?.deviceId &&
        payload.deviceNonce === this.#handshake?.deviceNonce &&
        payload.bridgeNonce === this.#handshake?.bridgeNonce &&
        payload.deviceInfoHash === this.#handshake?.deviceInfoHash;
      const valid = matchesChallenge && verifyHandshakeProof({
        secret: this.secret,
        ...payload,
        role: "device",
      });
      if (!valid) {
        this.state = "rejected";
        this.#send("error", { code: "AUTHENTICATION_FAILED" }, false);
        this.emit("authenticationFailed", { deviceId: payload.deviceId, reason: "device-proof" });
        return;
      }
      this.sessionId = deriveSessionId({ secret: this.secret, ...this.#handshake });
      // Authentication alone does not prove the device received the final
      // handshake message. Wait for its encrypted ACK before publishing online.
      this.state = "confirming";
      this.#send("ready", {
        sessionId: this.sessionId,
        heartbeatIntervalMs: this.heartbeatIntervalMs,
        connectionTimeoutMs: this.connectionTimeoutMs,
      });
      return;
    }

    if (envelope.type === "ready" && this.role === "device") {
      const expectedSessionId = deriveSessionId({ secret: this.secret, ...this.#handshake });
      if (payload.sessionId !== expectedSessionId || envelope.sessionId !== expectedSessionId) {
        this.state = "rejected";
        this.emit("authenticationFailed", { deviceId: this.deviceId, reason: "session-id" });
        return;
      }
      this.sessionId = expectedSessionId;
      this.state = "ready";
      this.emit("ready", {
        deviceId: this.deviceId,
        sessionId: this.sessionId,
        deviceInfo: this.deviceInfo,
      });
    }
  }

  async #handleCommand(payload) {
    if (!this.#commandDeduplicator.accept(payload.commandId)) {
      this.emit("duplicateCommand", payload);
      return;
    }
    try {
      const result = await this.commandHandler?.(payload);
      this.#send("event", {
        event: "command.result",
        commandId: payload.commandId,
        ok: true,
        result: result ?? null,
      });
    } catch (error) {
      this.#send("event", {
        event: "command.result",
        commandId: payload.commandId,
        ok: false,
        error: error.message,
      });
    }
  }

  #handleClose() {
    if (!this.#started) return;
    this.#started = false;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#rejectDeliveryWaiters(new Error("Session closed before device confirmation"));
    this.#outbox.clear();
    this.#reliableQueue = [];
    this.transport.off("message", this.onTransportMessage);
    this.transport.off("close", this.onTransportClose);
    this.transport.off("error", this.onTransportError);
    this.state = "closed";
    this.emit("closed", "transport-close");
  }

  #handleTransportFailure(error) {
    if (!this.#started) return;
    this.emit("sessionError", error);
    this.#close("transport-error");
  }

  #rejectDeliveryWaiters(error) {
    for (const delivery of this.#deliveryWaiters.values()) delivery.reject(error);
    this.#deliveryWaiters.clear();
    for (const queued of this.#reliableQueue) queued.delivery?.reject(error);
  }

  #sendHello() {
    this.#send("hello", {
      deviceId: this.deviceId,
      deviceNonce: this.#handshake.deviceNonce,
      transport: this.transport.kind,
      deviceInfo: this.deviceInfo,
      deviceInfoHash: this.deviceInfoHash,
    });
  }

  #encryptionContext(flow) {
    if (!["incoming", "outgoing"].includes(flow) || !this.#handshake?.bridgeNonce) {
      throw new ProtocolError("Encryption context is not ready", "INVALID_ENCRYPTION_CONTEXT");
    }
    const outgoing = flow === "outgoing";
    const bridgeToDevice = this.role === "bridge" ? outgoing : !outgoing;
    return {
      secret: this.secret,
      deviceId: this.#handshake.deviceId,
      deviceNonce: this.#handshake.deviceNonce,
      bridgeNonce: this.#handshake.bridgeNonce,
      direction: bridgeToDevice ? "bridge-to-device" : "device-to-bridge",
    };
  }
}

export { PetResourceAssembler };
