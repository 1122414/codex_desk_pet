import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import {
  CommandDeduplicator,
  DESKTOP_FRAME,
  DEVICE_PROTOCOL_VERSION,
  compareVersions,
  evaluateDeviceCompatibility,
  normalizeWifiProvisioning,
} from "../shared/device-protocol.js";
import { lifeFields, lifePayload, lifeReceipt } from "../shared/life-actions.js";
import { DeviceSession } from "./device-session.js";
import { PairingCodeManager } from "./device-credential-repository.js";
import { validateStandaloneAgentCommand } from "../shared/standalone-agent.js";

const TRANSPORT_PRIORITY = Object.freeze({ usb: 3, wifi: 2, ble: 1, memory: 0 });
const BLE_MEDIA_PROGRESS_BUCKET_MS = 5_000;
const CARE_PRESENTATIONS = Object.freeze({
  observing: { state: "reviewing", animation: "review" },
  thinking: { state: "reviewing", animation: "review" },
  speaking: { state: "running", animation: "waving" },
  listening: { state: "needs-input", animation: "waiting" },
  acting: { state: "running", animation: "running" },
});

function compactDeviceText(value, maximumLength) {
  return typeof value === "string"
    ? Array.from(value.trim()).slice(0, maximumLength).join("")
    : "";
}

function compactDeviceMediaText(value, maximumLength) {
  if (typeof value !== "string") return "";
  const normalized = value.normalize("NFKC")
    .replace(/[\u200b-\u200d\u2060\ufe0e\ufe0f\ufeff\ufffd]/gu, "")
    .replace(/[“”]/gu, "\"")
    .replace(/[‘’]/gu, "'")
    .replace(/…/gu, "...")
    .replace(/[—–]/gu, "-")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return Array.from(normalized).slice(0, maximumLength).join("");
}

function bleSnapshotSignature(snapshot) {
  const assistant = snapshot.assistant ?? {};
  const media = assistant.media ?? {};
  const focus = assistant.focus ?? {};
  const progressBucket = Number.isFinite(media.positionMs)
    ? Math.floor(media.positionMs / BLE_MEDIA_PROGRESS_BUCKET_MS) * BLE_MEDIA_PROGRESS_BUCKET_MS
    : media.positionMs;
  const focusBucket = Number.isFinite(focus.remainingMs)
    ? Math.floor(focus.remainingMs / BLE_MEDIA_PROGRESS_BUCKET_MS) * BLE_MEDIA_PROGRESS_BUCKET_MS
    : focus.remainingMs;
  return JSON.stringify({
    ...snapshot,
    revision: 0,
    emittedAt: 0,
    clock: snapshot.clock ? { ...snapshot.clock, unixMs: 0 } : snapshot.clock,
    telemetry: snapshot.telemetry
      ? { ...snapshot.telemetry, lastSeenAt: 0 }
      : snapshot.telemetry,
    assistant: {
      ...assistant,
      focus: { ...focus, remainingMs: focusBucket },
      media: { ...media, positionMs: progressBucket, updatedAt: 0 },
      clipboard: assistant.clipboard
        ? { ...assistant.clipboard, updatedAt: 0 }
        : assistant.clipboard,
      macStatus: assistant.macStatus
        ? { ...assistant.macStatus, updatedAt: 0 }
        : assistant.macStatus,
    },
  });
}

export function compactDesktopAssistant(assistant, { lowBandwidth = false } = {}) {
  if (!assistant || typeof assistant !== "object") return assistant;
  const maximumLyricLength = lowBandwidth ? 36 : 72;
  const activeEventId = assistant.event?.id ?? null;
  const compacted = {
    eventSpeechEnabled: assistant.eventSpeechEnabled === true,
    voiceReminderEnabled: assistant.voiceReminderEnabled === true,
    focusPresets: (assistant.focusPresets ?? []).slice(0, 8).map((preset) => ({
      id: preset.id,
      label: compactDeviceText(preset.label, 40),
      focusMinutes: preset.focusMinutes,
      restMinutes: preset.restMinutes,
    })),
    scenes: (assistant.scenes ?? []).slice(0, 8).map((scene) => ({
      id: scene.id,
      label: compactDeviceText(scene.label, 40),
      icon: compactDeviceText(scene.icon, 16),
    })),
    focus: {
      status: assistant.focus?.status,
      presetId: assistant.focus?.presetId,
      focusMinutes: assistant.focus?.focusMinutes,
      restMinutes: assistant.focus?.restMinutes,
      startedAt: assistant.focus?.startedAt,
      endsAt: assistant.focus?.endsAt,
      remainingMs: assistant.focus?.remainingMs,
      pausedPhase: assistant.focus?.pausedPhase,
      completedRounds: assistant.focus?.completedRounds,
      statistics: {
        minutesToday: assistant.focus?.statistics?.minutesToday,
        roundsToday: assistant.focus?.statistics?.roundsToday,
      },
    },
    reminders: {
      pendingCount: assistant.reminders?.pendingCount,
      next: assistant.reminders?.next ? {
        id: assistant.reminders.next.id,
        text: compactDeviceText(assistant.reminders.next.text, 80),
        dueAt: assistant.reminders.next.dueAt,
      } : null,
    },
    calendar: {
      enabled: assistant.calendar?.enabled === true,
      status: assistant.calendar?.status,
      nextEvent: assistant.calendar?.nextEvent ? {
        id: assistant.calendar.nextEvent.id,
        title: compactDeviceText(assistant.calendar.nextEvent.title, 60),
        startsAt: assistant.calendar.nextEvent.startsAt,
        endsAt: assistant.calendar.nextEvent.endsAt,
      } : null,
      allDayCount: assistant.calendar?.allDayCount,
      error: compactDeviceText(assistant.calendar?.error, 80) || null,
    },
    weather: {
      enabled: assistant.weather?.enabled === true,
      status: assistant.weather?.status,
      locationLabel: compactDeviceText(assistant.weather?.locationLabel, 32),
      temperatureC: assistant.weather?.temperatureC,
      weatherCode: assistant.weather?.weatherCode,
      condition: compactDeviceText(assistant.weather?.condition, 16),
      minimumC: assistant.weather?.minimumC,
      maximumC: assistant.weather?.maximumC,
      precipitationProbability: assistant.weather?.precipitationProbability,
      airQuality: compactDeviceText(assistant.weather?.airQuality, 16),
      hourly: (assistant.weather?.hourly ?? []).slice(0, 4).map((hour) => ({
        time: hour.time,
        temperatureC: hour.temperatureC,
        weatherCode: hour.weatherCode,
      })),
      updatedAt: assistant.weather?.updatedAt,
      error: compactDeviceText(assistant.weather?.error, 80) || null,
    },
    quote: {
      enabled: assistant.quote?.enabled === true,
      status: assistant.quote?.status,
      text: compactDeviceText(assistant.quote?.text, 80),
      attribution: compactDeviceText(assistant.quote?.attribution, 40),
      tone: assistant.quote?.tone,
      updatedAt: assistant.quote?.updatedAt,
      error: compactDeviceText(assistant.quote?.error, 80) || null,
    },
    media: {
      status: assistant.media?.status,
      title: compactDeviceMediaText(assistant.media?.title, 32),
      artist: compactDeviceMediaText(assistant.media?.artist, 24),
      album: compactDeviceMediaText(assistant.media?.album, 24),
      durationMs: assistant.media?.durationMs,
      positionMs: assistant.media?.positionMs,
      playbackRate: assistant.media?.playbackRate,
      lyricsStatus: assistant.media?.lyricsStatus,
      lyricLines: (assistant.media?.lyricLines ?? []).slice(0, 5).map((line) => ({
        startMs: line.startMs,
        text: compactDeviceMediaText(line.text, maximumLyricLength),
        active: line.active === true,
      })),
      updatedAt: assistant.media?.updatedAt,
      error: compactDeviceMediaText(assistant.media?.error, 80) || null,
    },
    clipboard: {
      status: assistant.clipboard?.status,
      source: assistant.clipboard?.source === "tiez" ? "tiez" : "system",
      items: (assistant.clipboard?.items ?? []).slice(0, 10).map((item) => ({
        id: item.id,
        preview: compactDeviceText(item.preview, 64),
        kind: item.kind,
        capturedAt: item.capturedAt,
      })),
      sensitiveHidden: assistant.clipboard?.sensitiveHidden === true,
      updatedAt: assistant.clipboard?.updatedAt,
      error: compactDeviceText(assistant.clipboard?.error, 80) || null,
    },
    macStatus: {
      status: assistant.macStatus?.status,
      cpuPercent: assistant.macStatus?.cpuPercent,
      memoryPercent: assistant.macStatus?.memoryPercent,
      memoryUsedBytes: assistant.macStatus?.memoryUsedBytes,
      memoryTotalBytes: assistant.macStatus?.memoryTotalBytes,
      diskPercent: assistant.macStatus?.diskPercent,
      diskFreeBytes: assistant.macStatus?.diskFreeBytes,
      batteryPercent: assistant.macStatus?.batteryPercent,
      charging: assistant.macStatus?.charging,
      ipAddress: assistant.macStatus?.ipAddress,
      uptimeSeconds: assistant.macStatus?.uptimeSeconds,
      updatedAt: assistant.macStatus?.updatedAt,
      error: compactDeviceText(assistant.macStatus?.error, 80) || null,
    },
    notifications: (assistant.notifications ?? [])
      .filter((notification) => (
        notification.type !== "codex.completed" && notification.id !== activeEventId
      ))
      .slice(0, 4)
      .map((notification) => ({
        id: notification.id,
        type: notification.type,
        title: compactDeviceText(notification.title, 28),
        detail: compactDeviceText(notification.detail, 36),
        occurredAt: notification.occurredAt,
      })),
    event: assistant.event && assistant.event.type !== "codex.completed" ? {
      id: assistant.event.id,
      type: assistant.event.type,
      subjectId: assistant.event.subjectId,
      title: compactDeviceText(assistant.event.title, 32),
      detail: compactDeviceText(assistant.event.detail, 56),
      occurredAt: assistant.event.occurredAt,
      actions: (assistant.event.actions ?? []).slice(0, 4),
    } : null,
  };
  if (lowBandwidth) {
    compacted.weather = {
      ...compacted.weather,
      hourly: compacted.weather.hourly.slice(0, 2),
    };
    compacted.media = {
      ...compacted.media,
      album: "",
      lyricLines: compacted.media.lyricLines.slice(0, 3),
    };
    compacted.clipboard = {
      ...compacted.clipboard,
      items: compacted.clipboard.items.slice(0, 1),
    };
    compacted.macStatus = {
      status: compacted.macStatus.status,
      cpuPercent: compacted.macStatus.cpuPercent,
      memoryPercent: compacted.macStatus.memoryPercent,
      diskPercent: compacted.macStatus.diskPercent,
      batteryPercent: compacted.macStatus.batteryPercent,
      charging: compacted.macStatus.charging,
      updatedAt: compacted.macStatus.updatedAt,
      error: compacted.macStatus.error,
    };
    compacted.notifications = compacted.notifications.slice(0, 1).map((notification) => ({
      ...notification,
      detail: "",
    }));
  }
  return compacted;
}

export class DeviceHub extends EventEmitter {
  #sessions = new Set();
  #globalCommands = new CommandDeduplicator(2_048);
  #pendingCameraCommands = new Map();
  #pendingCareCommands = new Map();
  #pendingDesktopCommands = new Map();
  #desktopStreams = new Map();
  #pointerInputs = new Map();
  #clipboardThumbnailSyncs = new WeakMap();
  #bleSnapshotSignatures = new WeakMap();
  #started = false;

  constructor({
    store,
    bridge,
    catalog,
    settings,
    credentials,
    pairingCodes = new PairingCodeManager(),
    maxSessions = 32,
    voiceAgent = null,
    petAgent = null,
    visionAgent = null,
    focusService = null,
    reminderScheduler = null,
    sceneService = null,
    desktopInformationService = null,
  } = {}) {
    super();
    if (!store || !bridge || !catalog || !settings || !credentials) {
      throw new TypeError("DeviceHub requires store, bridge, catalog, settings, and credentials");
    }
    this.store = store;
    this.bridge = bridge;
    this.catalog = catalog;
    this.settings = settings;
    this.credentials = credentials;
    this.pairingCodes = pairingCodes;
    if (!Number.isInteger(maxSessions) || maxSessions < 1) throw new RangeError("Device session limit must be positive");
    this.maxSessions = maxSessions;
    this.voiceAgent = voiceAgent;
    this.petAgent = petAgent;
    this.visionAgent = visionAgent;
    this.focusService = focusService;
    this.reminderScheduler = reminderScheduler;
    this.sceneService = sceneService;
    this.desktopInformationService = desktopInformationService;
    this.onStoreChange = (snapshot) => this.#broadcastSnapshot(snapshot);
  }

  async start() {
    if (this.#started) return;
    this.#started = true;
    await this.credentials.load();
    this.store.on("change", this.onStoreChange);
  }

  createPairingOffer() {
    if (!this.#started) throw new Error("DeviceHub is not started");
    return this.pairingCodes.createOffer();
  }

  listDevices() {
    const sessions = [...this.#sessions].filter((session) => session.ready);
    return this.credentials.list().map((device) => {
      const connected = sessions
        .filter((session) => session.deviceId === device.deviceId)
        .sort((left, right) => (TRANSPORT_PRIORITY[right.transport.kind] ?? -1) - (TRANSPORT_PRIORITY[left.transport.kind] ?? -1));
      const deviceInfo = connected[0]?.deviceInfo ?? device.deviceInfo ?? null;
      const compatibility = evaluateDeviceCompatibility(deviceInfo);
      const reportedHashes = new Set(
        connected.map((session) => session.deviceInfoHash).filter(Boolean),
      );
      if (reportedHashes.size > 1) {
        compatibility.status = "incompatible";
        compatibility.compatible = false;
        compatibility.issues.push("不同链路上报的设备信息不一致");
      }
      return {
        ...device,
        connected: connected.length > 0,
        transports: connected.map((session) => session.transport.kind),
        primaryTransport: connected[0]?.transport.kind ?? null,
        protocolVersion: connected.length ? DEVICE_PROTOCOL_VERSION : null,
        deviceInfo,
        compatibility,
      };
    });
  }

  sessionDiagnostics() {
    return [...this.#sessions].map((session) => ({
      deviceId: session.deviceId,
      transport: session.transport.kind,
      state: session.state,
      ready: session.ready,
      pendingAcknowledgements: session.pendingAcknowledgements,
      queuedMessages: session.queuedMessages,
      lastReceivedAt: session.lastReceivedAt,
      lastSentAt: session.lastSentAt,
      reportedDiagnostics: session.deviceDiagnostics,
    }));
  }

  primaryCameraDeviceId() {
    return this.#cameraSessions()[0]?.deviceId ?? null;
  }

  async startDesktopStream(deviceId, {
    streamId,
    fps = 15,
    width = DESKTOP_FRAME.width,
    height = DESKTOP_FRAME.height,
  } = {}) {
    if (
      typeof deviceId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(deviceId) ||
      typeof streamId !== "string" || !/^[a-f0-9]{16}$/.test(streamId) ||
      !Number.isInteger(fps) || fps < 5 || fps > 30 ||
      width !== DESKTOP_FRAME.width || height !== DESKTOP_FRAME.height
    ) {
      throw new TypeError("副屏参数无效");
    }
    if (this.#desktopStreams.has(deviceId) || this.#pointerInputs.has(deviceId) ||
      [...this.#pendingDesktopCommands.values()]
      .some((pending) => pending.deviceId === deviceId)) {
      throw new Error("目标 Tab5 已在启动或运行副屏");
    }
    const session = [...this.#sessions]
      .filter((candidate) =>
        candidate.ready &&
        candidate.deviceId === deviceId &&
        ["usb", "wifi"].includes(candidate.transport.kind) &&
        candidate.deviceInfo?.capabilities?.desktopDisplay === true &&
        typeof candidate.transport.sendBinary === "function",
      )
      .sort((left, right) =>
        TRANSPORT_PRIORITY[right.transport.kind] - TRANSPORT_PRIORITY[left.transport.kind],
      )[0];
    if (!session) throw new Error("目标 Tab5 需要通过支持副屏的 USB 或 Wi-Fi 固件连接");
    await this.#requestDesktopCommand(session, deviceId, "display.stream.start", {
      streamId,
      codec: "jpeg",
      width,
      height,
      fps,
    });
    if (!session.ready) throw new Error("副屏启动时设备连接已断开");
    this.#desktopStreams.set(deviceId, {
      session,
      streamId,
      frameId: 0,
      framesSent: 0,
      framesDropped: 0,
      startedAt: Date.now(),
    });
    return { deviceId, streamId, transport: session.transport.kind, width, height, fps };
  }

  sendDesktopFrame(deviceId, streamId, jpeg) {
    const active = this.#desktopStreams.get(deviceId);
    if (!active || active.streamId !== streamId || !active.session.ready) {
      throw new Error("副屏设备链路已断开");
    }
    if (active.frameId >= 0xffff_ffff) throw new Error("副屏帧序号已耗尽，请重新启动");
    active.frameId += 1;
    const sent = active.session.sendDesktopFrame({
      jpeg,
      streamId,
      frameId: active.frameId,
      width: DESKTOP_FRAME.width,
      height: DESKTOP_FRAME.height,
    });
    if (sent) active.framesSent += 1;
    else active.framesDropped += 1;
    return {
      sent,
      frameId: active.frameId,
      framesSent: active.framesSent,
      framesDropped: active.framesDropped,
    };
  }

  async stopDesktopStream(deviceId, streamId) {
    const active = this.#desktopStreams.get(deviceId);
    if (!active || active.streamId !== streamId) return { stopped: false };
    this.#desktopStreams.delete(deviceId);
    if (active.session.ready) {
      await this.#requestDesktopCommand(
        active.session,
        deviceId,
        "display.stream.stop",
        { streamId },
      );
    }
    return {
      stopped: true,
      deviceId,
      framesSent: active.framesSent,
      framesDropped: active.framesDropped,
    };
  }

  async startPointerInput(deviceId, {
    streamId,
    fps = 45,
    width = DESKTOP_FRAME.width,
    height = DESKTOP_FRAME.height,
  } = {}) {
    if (
      typeof deviceId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(deviceId) ||
      typeof streamId !== "string" || !/^[a-f0-9]{16}$/.test(streamId) ||
      !Number.isInteger(fps) || fps < 15 || fps > 60 ||
      width !== DESKTOP_FRAME.width || height !== DESKTOP_FRAME.height
    ) {
      throw new TypeError("鼠标接入参数无效");
    }
    if (this.#pointerInputs.has(deviceId) || this.#desktopStreams.has(deviceId) ||
      [...this.#pendingDesktopCommands.values()]
        .some((pending) => pending.deviceId === deviceId)) {
      throw new Error("目标 Tab5 已在启动或运行鼠标接入");
    }
    const session = [...this.#sessions]
      .filter((candidate) =>
        candidate.ready &&
        candidate.deviceId === deviceId &&
        ["usb", "wifi", "ble"].includes(candidate.transport.kind) &&
        candidate.deviceInfo?.capabilities?.touch === true)
      .sort((left, right) =>
        TRANSPORT_PRIORITY[right.transport.kind] - TRANSPORT_PRIORITY[left.transport.kind],
      )[0];
    if (!session) throw new Error("目标 Tab5 需要通过支持触控的 USB、Wi-Fi 或蓝牙固件连接");
    const effectiveFps = session.transport.kind === "ble" ? 15 : fps;
    await this.#requestDesktopCommand(session, deviceId, "pointer.input.start", {
      streamId,
      width,
      height,
      fps: effectiveFps,
    });
    if (!session.ready) throw new Error("鼠标接入启动时设备连接已断开");
    this.#pointerInputs.set(deviceId, {
      session,
      streamId,
      lastPointer: { x: 0, y: 0, buttons: 0, inside: false },
      eventsSent: 0,
      startedAt: Date.now(),
    });
    return {
      deviceId,
      streamId,
      transport: session.transport.kind,
      width,
      height,
      fps: effectiveFps,
    };
  }

  sendPointerInput(deviceId, streamId, pointer) {
    const active = this.#pointerInputs.get(deviceId);
    if (!active || active.streamId !== streamId || !active.session.ready) {
      throw new Error("鼠标设备链路已断开");
    }
    active.session.sendPointer({ streamId, ...pointer });
    active.lastPointer = {
      x: pointer.x,
      y: pointer.y,
      buttons: pointer.buttons,
      inside: pointer.inside,
    };
    active.eventsSent += 1;
    return { sent: true, eventsSent: active.eventsSent };
  }

  async stopPointerInput(deviceId, streamId) {
    const active = this.#pointerInputs.get(deviceId);
    if (!active || active.streamId !== streamId) return { stopped: false };
    this.#pointerInputs.delete(deviceId);
    if (active.session.ready) {
      try {
        active.session.sendPointer({
          streamId,
          x: active.lastPointer.x,
          y: active.lastPointer.y,
          buttons: 0,
          inside: false,
        });
      } catch {
        // The reliable stop command below remains the source of truth.
      }
      await this.#requestDesktopCommand(
        active.session,
        deviceId,
        "pointer.input.stop",
        { streamId },
      );
    }
    return {
      stopped: true,
      deviceId,
      eventsSent: active.eventsSent,
    };
  }

  requestCameraCapture(deviceId, { reason = "scheduled" } = {}) {
    if (typeof deviceId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(deviceId)) {
      throw new Error("设备 ID 无效");
    }
    if (!["scheduled", "follow-up", "manual"].includes(reason)) {
      throw new Error("拍照原因无效");
    }
    const session = this.#cameraSessions()
      .find((candidate) => candidate.deviceId === deviceId);
    if (!session) throw new Error("没有可用于拍照的 USB 或 Wi-Fi 设备");
    const commandId = randomUUID();
    this.#pendingCameraCommands.set(commandId, {
      commandId,
      deviceId,
      session,
      reason,
      requestedAt: Date.now(),
    });
    try {
      session.sendCommand("camera.capture", { reason }, commandId);
    } catch (error) {
      this.#pendingCameraCommands.delete(commandId);
      throw error;
    }
    return {
      commandId,
      deviceId,
      transport: session.transport.kind,
      reason,
    };
  }

  setDeviceBrightness(deviceId, value) {
    return this.#requestCareDeviceValue(
      deviceId,
      "device.brightness.set",
      value,
    );
  }

  setDeviceVolume(deviceId, value) {
    return this.#requestCareDeviceValue(
      deviceId,
      "device.volume.set",
      value,
    );
  }

  stopCareConversation() {
    let notifiedDevices = 0;
    for (const session of this.#sessions) {
      if (!session.ready) continue;
      session.sendEvent({ event: "care.stop" });
      notifiedDevices += 1;
    }
    return { notifiedDevices };
  }

  attachTransport(transport) {
    if (!this.#started) throw new Error("DeviceHub is not started");
    if (this.#sessions.size >= this.maxSessions) {
      transport.close?.();
      throw new Error("Device session limit reached");
    }
    const session = new DeviceSession({
      role: "bridge",
      transport,
      secretResolver: (deviceId) => this.credentials.getSecret(deviceId),
      pairClaimHandler: (request) => this.#claimPairing(request),
      snapshotProvider: () => this.#deviceSnapshot(this.store.snapshot(), session),
      commandHandler: (command) => this.#handleCommand(command, session),
    });
    this.#sessions.add(session);
    session.on("ready", ({ deviceId, deviceInfo }) => {
      for (const existing of [...this.#sessions]) {
        if (
          existing !== session &&
          existing.ready &&
          existing.deviceId === deviceId &&
          existing.transport.kind === transport.kind
        ) {
          existing.close();
        }
      }
      this.credentials.touch(deviceId, Date.now(), deviceInfo)
        .catch((error) => this.emit("diagnostic", error.message));
      if (session.transport.kind === "ble") {
        this.#bleSnapshotSignatures.set(
          session,
          bleSnapshotSignature(this.#deviceSnapshot(this.store.snapshot(), session)),
        );
      }
      this.emit("deviceConnected", { deviceId, transport: transport.kind });
      this.#scheduleClipboardThumbnails(session, this.store.snapshot());
    });
    session.on("paired", ({ deviceId }) => this.emit("devicePaired", { deviceId, transport: transport.kind }));
    session.on("desktopFrameDiagnostic", ({ streamId, frameId, bytes, sha256 }) => {
      this.emit(
        "diagnostic",
        `Desktop frame sent (${transport.kind}, ${session.deviceId ?? "unknown"}): stream=${streamId} frame=${frameId} bytes=${bytes} sha256=${sha256}`,
      );
    });
    session.on("authenticationFailed", ({ deviceId, reason }) => {
      this.emit(
        "diagnostic",
        `Device authentication failed (${transport.kind}, ${deviceId ?? "unknown"}): ${reason}`,
      );
    });
    session.on("remoteError", ({
      code,
      message,
      expectedSequence,
      receivedSequence,
    }) => {
      const sequenceDetail =
        Number.isInteger(expectedSequence) && Number.isInteger(receivedSequence)
          ? ` expected=${expectedSequence} received=${receivedSequence}`
          : "";
      this.emit(
        "diagnostic",
        `Device protocol error (${transport.kind}): ${code}${sequenceDetail}${message ? ` ${message}` : ""}`,
      );
    });
    session.on("timeout", ({ phase }) => {
      this.emit(
        "diagnostic",
        `Device session timeout (${transport.kind}, ${session.deviceId ?? "unknown"}): ${phase}`,
      );
    });
    session.on("reliabilityFailure", (failed) => {
      const messages = failed
        .map(({ type, sequence }) => `${type}#${sequence}`)
        .join(",");
      this.emit(
        "diagnostic",
        `Device reliability failure (${transport.kind}, ${session.deviceId ?? "unknown"}): ${messages}`,
      );
    });
    session.on("resourceRequest", (request) => {
      this.#sendResource(session, request).catch((error) => {
        if (!session.ready) {
          this.emit(
            "diagnostic",
            `Pet resource transfer stopped (${session.transport.kind}, ${session.deviceId ?? "unknown"}): ${error.message}`,
          );
          return;
        }
        try {
          session.sendEvent({ event: "resource.error", petId: request.petId, error: error.message });
        } catch (sendError) {
          this.emit(
            "diagnostic",
            `Pet resource error delivery failed (${session.transport.kind}, ${session.deviceId ?? "unknown"}): ${sendError.message}`,
          );
        }
      });
    });
    session.on("event", (event) => {
      try {
        if (event?.event === "command.result") {
          if (!this.#handleDesktopCommandResult(session, event) && !this.#handleCameraCommandResult(session, event)) {
            this.#handleCareCommandResult(session, event);
          }
        } else if (event?.event === "voice.audio" && this.voiceAgent) {
          this.voiceAgent.acceptAudio(session, event);
        } else if (event?.event?.startsWith("vision.") && this.visionAgent) {
          this.visionAgent.acceptEvent(session, event);
        }
      } catch (error) {
        this.emit("diagnostic", `Device media error (${transport.kind}): ${error.message}`);
      }
    });
    session.on("closed", (reason) => {
      this.#sessions.delete(session);
      this.#bleSnapshotSignatures.delete(session);
      for (const [commandId, pending] of this.#pendingCameraCommands) {
        if (pending.session !== session) continue;
        this.#pendingCameraCommands.delete(commandId);
        this.emit("cameraCaptureResult", {
          commandId,
          deviceId: pending.deviceId,
          ok: false,
          error: "拍照链路已断开",
        });
      }
      for (const [commandId, pending] of this.#pendingCareCommands) {
        if (pending.session !== session) continue;
        this.#pendingCareCommands.delete(commandId);
        clearTimeout(pending.timer);
        pending.reject(new Error("设备控制链路已断开"));
      }
      for (const [commandId, pending] of this.#pendingDesktopCommands) {
        if (pending.session !== session) continue;
        this.#pendingDesktopCommands.delete(commandId);
        clearTimeout(pending.timer);
        pending.reject(new Error("副屏设备链路已断开"));
      }
      const activeDesktop = this.#desktopStreams.get(session.deviceId);
      if (activeDesktop?.session === session) {
        this.#desktopStreams.delete(session.deviceId);
        this.emit("desktopStreamLost", {
          deviceId: session.deviceId,
          streamId: activeDesktop.streamId,
          error: "副屏设备链路已断开",
        });
      }
      const activePointer = this.#pointerInputs.get(session.deviceId);
      if (activePointer?.session === session) {
        this.#pointerInputs.delete(session.deviceId);
        this.emit("pointerInputLost", {
          deviceId: session.deviceId,
          streamId: activePointer.streamId,
          error: "鼠标设备链路已断开",
        });
      }
      this.voiceAgent?.disconnect(session).catch((error) => {
        this.emit("diagnostic", `Device voice cleanup failed: ${error.message}`);
      });
      this.visionAgent?.disconnect(session);
      this.emit("deviceDisconnected", { deviceId: session.deviceId, transport: transport.kind, reason });
    });
    session.on("sessionError", (error) => this.emit("diagnostic", error.message));
    session.start();
    return session;
  }

  async revokeDevice(deviceId) {
    const revoked = await this.credentials.revoke(deviceId);
    if (!revoked) return false;
    for (const session of this.#sessions) {
      if (session.deviceId === deviceId) session.close();
    }
    return true;
  }

  provisionWifi(deviceId, provisioning) {
    if (typeof deviceId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(deviceId)) {
      throw new Error("设备 ID 无效");
    }
    const normalized = normalizeWifiProvisioning(provisioning);
    if (!normalized) throw new Error("Wi-Fi 配置无效");
    const session = [...this.#sessions].find((candidate) =>
      candidate.ready &&
      candidate.deviceId === deviceId &&
      candidate.transport.kind === "usb",
    );
    if (!session) throw new Error("请保持已配对 Tab5 的 USB 数据线连接");
    if (session.deviceInfo?.capabilities?.wifi !== true) {
      throw new Error("此设备未声明 Wi-Fi 能力");
    }
    session.sendCommand("wifi.provision", normalized, randomUUID());
    return { deviceId, transport: "usb" };
  }

  // Internal only. The public standalone-agent API deliberately has no life.inspire command.
  async offerInspiration(deviceId, after, idea) {
    if (!Number.isSafeInteger(after) || after < 0 || after > 0xffffffff ||
        !["star", "whale", "sail", "light"].includes(idea)) return false;
    const session = [...this.#sessions].find((s) =>
      s.ready && s.deviceId === deviceId && s.transport.kind === "usb");
    if (!session) return false;
    const result = await this.#requestDesktopCommand(session, deviceId, "life.inspire", { after, idea });
    return result?.accepted === true;
  }

  // Internal to the bound companion. The HTTP command allowlist stays unchanged.
  async lifeAction(deviceId, op, args) {
    const payload = lifePayload(op, args);
    if (!payload) return null;
    const session = [...this.#sessions].find(s => s.ready && s.deviceId === deviceId && s.transport.kind === "usb");
    if (!session) return null;
    const result = await this.#requestDesktopCommand(session, deviceId, "life." + op, payload);
    return lifeReceipt(op, payload, result);
  }

  async standaloneAgentCommand(deviceId, command, args = {}) {
    const normalized = validateStandaloneAgentCommand(command, args);
    const session = [...this.#sessions].find((candidate) =>
      candidate.ready && candidate.deviceId === deviceId && candidate.transport.kind === "usb");
    if (!session) throw new Error("独立助手配置与诊断需要已配对的 USB 数据线连接");
    const result = await this.#requestDesktopCommand(session, deviceId, command, normalized);
    const safe = {};
    for (const name of ["enabled", "configured", "speechConfigured", "busy", "wifiConnected", "accepted"]) {
      if (typeof result[name] === "boolean") safe[name] = result[name];
    }
    for (const name of ["model", "lastError", "lastReply"]) {
      if (typeof result[name] === "string") safe[name] = result[name].slice(0, 240);
    }
    if (Number.isSafeInteger(result.completedTurns) && result.completedTurns >= 0) safe.completedTurns = result.completedTurns;
    if (command === "agent.status") {
      Object.assign(safe, lifeFields(result));
      for (const name of ["lifeReady", "lifeSaved", "lifeVisible", "lifeAway", "lifeInspiration"]) {
        if (typeof result[name] === "boolean") safe[name] = result[name];
      }
      for (const name of ["lifeArt", "lifeExported", "lifeRows", "lifeGeneration", "lifeFrames",
        "lifeStoreError", "lifeCommitted", "lifeDmaBlock", "lifeDays", "lifeSelections", "lifeSeries", "lifePage",
        "lifeBackup", "lifeBoats", "lifeFold", "lifePairs", "lifeGames", "lifeRead",
        "lifePose", "lifeRoom", "lifeView", "lifeClock", "lifeTimer", "lifeX", "lifeY", "lifeHour", "lifeDecodeErrors"]) {
        if (Number.isSafeInteger(result[name]) && result[name] >= 0 && result[name] <= 0xffffffff)
          safe[name] = result[name];
      }
      if (result.lifePanel && typeof result.lifePanel === "object") {
        const { seed, motif, palette, stars, finished } = result.lifePanel;
        const bounded = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
        if (bounded(seed, 1, 0xffffffff) && bounded(motif, 0, 2) && bounded(palette, 0, 3) &&
            bounded(stars, 0, 1) && bounded(finished, 1_700_000_001, 0xffffffff)) {
          safe.lifePanel = { seed, motif, palette, stars, finished };
        }
      }
      if (typeof result.lifeActivity === "string" && /^[\u4e00-\u9fff]{2,6}$/u.test(result.lifeActivity)) safe.lifeActivity = result.lifeActivity;
    }
    return safe;
  }

  async close() {
    if (!this.#started) return;
    this.#started = false;
    this.store.off("change", this.onStoreChange);
    for (const session of [...this.#sessions]) session.close();
    this.#sessions.clear();
    this.#pendingCameraCommands.clear();
    for (const pending of this.#pendingCareCommands.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("设备服务已关闭"));
    }
    this.#pendingCareCommands.clear();
    for (const pending of this.#pendingDesktopCommands.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("设备服务已关闭"));
    }
    this.#pendingDesktopCommands.clear();
    this.#desktopStreams.clear();
    this.#pointerInputs.clear();
  }

  async #claimPairing(request) {
    if (!this.pairingCodes.claim(request.pairingCode)) return null;
    const record = await this.credentials.pair({
      deviceId: request.deviceId,
      displayName: request.deviceId,
    });
    return { secret: record.secret };
  }

  #cameraSessions() {
    return [...this.#sessions]
      .filter((session) =>
        session.ready &&
        ["usb", "wifi"].includes(session.transport.kind) &&
        session.deviceInfo?.capabilities?.camera === true)
      .sort((left, right) =>
        (TRANSPORT_PRIORITY[right.transport.kind] ?? -1) -
        (TRANSPORT_PRIORITY[left.transport.kind] ?? -1));
  }

  #deviceSessions(deviceId) {
    return [...this.#sessions]
      .filter((session) =>
        session.ready &&
        session.deviceId === deviceId)
      .sort((left, right) =>
        (TRANSPORT_PRIORITY[right.transport.kind] ?? -1) -
        (TRANSPORT_PRIORITY[left.transport.kind] ?? -1));
  }

  #requestCareDeviceValue(deviceId, command, value) {
    if (typeof deviceId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(deviceId)) {
      throw new Error("设备 ID 无效");
    }
    if (
      !["device.brightness.set", "device.volume.set"].includes(command) ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 100
    ) {
      throw new Error("设备控制参数无效");
    }
    const session = this.#deviceSessions(deviceId)[0];
    if (!session) throw new Error("目标 Tab5 当前未连接");
    const commandId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingCareCommands.delete(commandId);
        reject(new Error("等待 Tab5 动作结果超时"));
      }, 10_000);
      timer.unref?.();
      this.#pendingCareCommands.set(commandId, {
        session,
        deviceId,
        command,
        resolve,
        reject,
        timer,
      });
      try {
        session.sendCommand(command, { value }, commandId);
      } catch (error) {
        clearTimeout(timer);
        this.#pendingCareCommands.delete(commandId);
        reject(error);
      }
    });
  }

  #handleCameraCommandResult(session, event) {
    const pending = this.#pendingCameraCommands.get(event.commandId);
    if (!pending || pending.session !== session) return false;
    this.#pendingCameraCommands.delete(event.commandId);
    const result = event.result && typeof event.result === "object" && !Array.isArray(event.result)
      ? event.result
      : {};
    this.emit("cameraCaptureResult", {
      commandId: event.commandId,
      deviceId: pending.deviceId,
      ok: event.ok === true,
      captureId: typeof result.captureId === "string"
        ? result.captureId
        : typeof event.captureId === "string" ? event.captureId : null,
      error: event.ok === true ? null : String(event.error || "设备拒绝拍照").slice(0, 500),
    });
    return true;
  }

  #handleCareCommandResult(session, event) {
    const pending = this.#pendingCareCommands.get(event.commandId);
    if (!pending || pending.session !== session) return false;
    this.#pendingCareCommands.delete(event.commandId);
    clearTimeout(pending.timer);
    if (event.ok !== true) {
      pending.reject(new Error(
        String(event.error || "Tab5 拒绝设备控制").slice(0, 500),
      ));
      return true;
    }
    const result = event.result && typeof event.result === "object" && !Array.isArray(event.result)
      ? event.result
      : {};
    if (
      !Number.isInteger(result.value) ||
      result.value < 0 ||
      result.value > 100 ||
      !Number.isInteger(result.previousValue) ||
      result.previousValue < 0 ||
      result.previousValue > 100
    ) {
      pending.reject(new Error("Tab5 返回了无效的设备控制结果"));
      return true;
    }
    pending.resolve({
      deviceId: pending.deviceId,
      command: pending.command,
      transport: session.transport.kind,
      value: result.value,
      previousValue: result.previousValue,
    });
    return true;
  }

  #requestDesktopCommand(session, deviceId, command, args) {
    const commandId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingDesktopCommands.delete(commandId);
        reject(new Error("等待 Tab5 副屏响应超时"));
      }, 10_000);
      timer.unref?.();
      this.#pendingDesktopCommands.set(commandId, {
        session,
        deviceId,
        command,
        streamId: args.streamId,
        resolve,
        reject,
        timer,
      });
      try {
        session.sendCommand(command, args, commandId);
      } catch (error) {
        clearTimeout(timer);
        this.#pendingDesktopCommands.delete(commandId);
        reject(error);
      }
    });
  }

  #handleDesktopCommandResult(session, event) {
    const pending = this.#pendingDesktopCommands.get(event.commandId);
    if (!pending || pending.session !== session) return false;
    this.#pendingDesktopCommands.delete(event.commandId);
    clearTimeout(pending.timer);
    if (event.ok !== true) {
      pending.reject(new Error(String(event.error || "Tab5 拒绝副屏操作").slice(0, 500)));
      return true;
    }
    const result = event.result && typeof event.result === "object" && !Array.isArray(event.result)
      ? event.result
      : {};
    if (result.streamId !== pending.streamId) {
      pending.reject(new Error("Tab5 返回了无效的副屏操作结果"));
      return true;
    }
    pending.resolve(result);
    return true;
  }

  async #handleCommand(payload, session) {
    const persistentAssistantCommand = payload.command.startsWith("focus.") ||
      payload.command.startsWith("reminder.") ||
      payload.command === "scene.run";
    if (!persistentAssistantCommand && !this.#globalCommands.accept(payload.commandId)) {
      return { duplicate: true };
    }
    switch (payload.command) {
      case "pet.select":
        await this.catalog.refresh();
        if (typeof payload.petId !== "string" || !this.catalog.has(payload.petId)) throw new Error("Pet was not found");
        await this.settings.save({ selectedPetId: payload.petId });
        this.store.setSelectedPet(payload.petId);
        return { selectedId: payload.petId };
      case "approval.decide":
        if (typeof payload.requestId !== "string" || !["accept", "decline"].includes(payload.decision)) {
          throw new Error("Approval request and decision are invalid");
        }
        await this.bridge.decideApproval(payload.requestId, payload.decision);
        return { requestId: payload.requestId, decision: payload.decision };
      case "companion.command.decide":
        if (!this.petAgent) throw new Error("宠物命令服务不可用");
        if (typeof payload.requestId !== "string" || !["accept", "decline"].includes(payload.decision)) {
          throw new Error("宠物命令请求和决定无效");
        }
        return this.petAgent.decideCommand(payload.requestId, payload.decision);
      case "telemetry.update":
        if (!Number.isFinite(payload.batteryPercent) || payload.batteryPercent < 0 || payload.batteryPercent > 100) {
          throw new Error("Battery percentage is invalid");
        }
        this.store.setTelemetry({
          batteryPercent: Math.round(payload.batteryPercent),
          charging: Boolean(payload.charging),
          transport: session.transport.kind,
          wifiRssi: Number.isFinite(payload.wifiRssi) ? Math.round(payload.wifiRssi) : null,
          temperatureC: Number.isFinite(payload.temperatureC)
            ? Math.round(payload.temperatureC * 10) / 10
            : null,
          deviceId: session.deviceId,
        });
        return { accepted: true };
      case "voice.start":
        if (!this.voiceAgent) throw new Error("语音服务不可用");
        return this.voiceAgent.start(session, { mode: payload.mode, home: payload.home });
      case "voice.stop":
        if (!this.voiceAgent) throw new Error("语音服务不可用");
        return payload.cancel === true
          ? this.voiceAgent.cancel(session.deviceId)
          : this.voiceAgent.stop(session.deviceId);
      case "assistant.voice.start":
        if (!this.voiceAgent) throw new Error("语音提醒服务不可用");
        return this.voiceAgent.start(session, { mode: "assistant" });
      case "assistant.voice.stop":
        if (!this.voiceAgent) throw new Error("语音提醒服务不可用");
        return payload.cancel === true
          ? this.voiceAgent.cancel(session.deviceId)
          : this.voiceAgent.stop(session.deviceId);
      case "focus.start":
      case "focus.pause":
      case "focus.resume":
      case "focus.stop":
      case "focus.skip":
        if (!this.focusService?.available) throw new Error("专注服务不可用");
        return this.focusService.execute(
          payload.command.slice("focus.".length),
          payload.command === "focus.start" ? { presetId: payload.presetId } : {},
          { commandId: payload.commandId },
        );
      case "reminder.create":
      case "reminder.complete":
      case "reminder.snooze":
      case "reminder.dismiss":
        if (!this.reminderScheduler?.available) throw new Error("提醒服务不可用");
        return this.reminderScheduler.execute(
          payload.command.slice("reminder.".length),
          payload.command === "reminder.create"
            ? { text: payload.text, dueAt: payload.dueAt }
            : payload.command === "reminder.snooze"
              ? { reminderId: payload.reminderId, option: payload.option }
              : { reminderId: payload.reminderId },
          { commandId: payload.commandId },
        );
      case "scene.run":
        if (!this.sceneService?.available) throw new Error("桌面场景服务不可用");
        return this.sceneService.run(payload.sceneId, {
          commandId: payload.commandId,
          deviceId: session.deviceId,
        });
      case "media.control":
        if (!this.desktopInformationService?.available) throw new Error("Mac 媒体服务不可用");
        return this.desktopInformationService.mediaControl(payload.action);
      case "clipboard.copy":
        if (!this.desktopInformationService?.available) throw new Error("Mac 剪贴板服务不可用");
        return this.desktopInformationService.copyClipboard(payload.clipboardId);
      case "event.dismiss":
        return { dismissed: this.store.dismissAssistantEvent(payload.eventId) };
      case "state.preview":
        this.store.setPreviewAnimation(payload.animation ?? null);
        return { animation: payload.animation ?? null };
      default:
        throw new Error("Device command is not supported");
    }
  }

  async #sendResource(session, request) {
    await this.catalog.refresh();
    const pet = this.catalog.get(request.petId);
    if (!pet || pet.kind !== "custom") throw new Error("Pet resource is not available");
    const asset = await this.catalog.readDeviceAsset(pet.id);
    if (!asset) throw new Error("Pet resource is not available");
    if (request.sha256 === asset.sha256) {
      session.sendEvent({ event: "resource.current", petId: pet.id, sha256: asset.sha256 });
      return;
    }
    if (session.transport.kind === "ble") {
      session.sendEvent({
        event: "resource.requires-high-bandwidth",
        petId: pet.id,
        sha256: asset.sha256,
        allowedTransports: ["usb", "wifi"],
      });
      return;
    }
    const missingRanges = request.resumeSha256 === asset.sha256
      ? request.missingRanges
      : null;
    session.sendResource(pet, asset.data, { missingRanges });
  }

  #broadcastSnapshot(snapshot) {
    const highestPriorities = new Map();
    for (const session of this.#sessions) {
      if (!session.ready || !session.deviceId) continue;
      const priority = TRANSPORT_PRIORITY[session.transport.kind] ?? -1;
      highestPriorities.set(
        session.deviceId,
        Math.max(priority, highestPriorities.get(session.deviceId) ?? -1),
      );
    }
    for (const session of this.#sessions) {
      if (!session.ready) continue;
      const priority = TRANSPORT_PRIORITY[session.transport.kind] ?? -1;
      const hasFasterLink = (highestPriorities.get(session.deviceId) ?? -1) > priority;
      if (session.transport.kind === "ble" && hasFasterLink) continue;
      const deviceSnapshot = this.#deviceSnapshot(snapshot, session);
      if (session.transport.kind === "ble") {
        const signature = bleSnapshotSignature(deviceSnapshot);
        if (this.#bleSnapshotSignatures.get(session) === signature) continue;
        this.#bleSnapshotSignatures.set(session, signature);
      }
      session.sendSnapshot(deviceSnapshot);
      this.#scheduleClipboardThumbnails(session, snapshot);
    }
  }

  #scheduleClipboardThumbnails(session, snapshot) {
    if (
      !session.ready ||
      !["usb", "wifi"].includes(session.transport.kind) ||
      typeof this.desktopInformationService?.clipboardThumbnail !== "function"
    ) return;
    const ids = (snapshot.assistant?.clipboard?.items ?? [])
      .filter((item) => item?.kind === "image" && /^[a-f0-9]{16}$/u.test(item.id))
      .slice(0, 10)
      .map((item) => item.id);
    const signature = ids.join(",");
    let state = this.#clipboardThumbnailSyncs.get(session);
    if (!state) {
      state = { signature: null, pending: null, running: false, sent: new Set() };
      this.#clipboardThumbnailSyncs.set(session, state);
    }
    if (state.signature === signature) return;
    state.signature = signature;
    state.pending = ids;
    if (state.running) return;
    state.running = true;
    void this.#runClipboardThumbnailSync(session, state).finally(() => {
      state.running = false;
      if (state.pending && session.ready) this.#scheduleClipboardThumbnails(session, this.store.snapshot());
    });
  }

  async #runClipboardThumbnailSync(session, state) {
    try {
      while (state.pending && session.ready) {
        const ids = state.pending;
        state.pending = null;
        const wanted = new Set(ids);
        for (const sentId of state.sent) {
          if (!wanted.has(sentId)) state.sent.delete(sentId);
        }
        for (const clipboardId of ids) {
          if (!session.ready || state.sent.has(clipboardId)) continue;
          const thumbnail = await this.desktopInformationService.clipboardThumbnail(clipboardId);
          await session.sendEventTracked({
            event: "clipboard.thumbnail.begin",
            clipboardId,
            sha256: thumbnail.sha256,
            totalBytes: thumbnail.data.length,
            width: thumbnail.width,
            height: thumbnail.height,
          });
          for (let offset = 0; offset < thumbnail.data.length; offset += 2_048) {
            const chunk = thumbnail.data.subarray(offset, offset + 2_048);
            await session.sendEventTracked({
              event: "clipboard.thumbnail.chunk",
              clipboardId,
              sha256: thumbnail.sha256,
              offset,
              data: chunk.toString("base64"),
            });
          }
          await session.sendEventTracked({
            event: "clipboard.thumbnail.end",
            clipboardId,
            sha256: thumbnail.sha256,
          });
          state.sent.add(clipboardId);
        }
      }
    } catch (error) {
      state.signature = null;
      state.pending = null;
      if (session.ready) {
        this.emit(
          "diagnostic",
          `TieZ 图片缩略图同步失败（${session.transport.kind}）：${String(error.message || error).slice(0, 300)}`,
        );
      }
    }
  }

  #deviceSnapshot(snapshot, session) {
    const carePresentation = CARE_PRESENTATIONS[snapshot.care?.status] ?? null;
    const supportsDeskAssistant = Boolean(
      session.deviceInfo?.firmwareVersion &&
      compareVersions(session.deviceInfo.firmwareVersion, "0.5.0") >= 0,
    );
    const {
      assistant,
      task,
      tasks,
      taskCounts,
      ...baseSnapshot
    } = snapshot;
    const approvalCanAccept = Boolean(
      snapshot.approval?.deviceSafeToApprove &&
      snapshot.approval?.availableDecisions?.includes("accept"),
    );
    return {
      ...baseSnapshot,
      ...(supportsDeskAssistant
        ? {
            assistant: compactDesktopAssistant(assistant, {
              lowBandwidth: session.transport.kind === "ble",
            }),
            task: null,
            tasks: [],
            taskCounts: { total: 0, active: 0, visible: 0 },
          }
        : { task, tasks, taskCounts }),
      presentation: carePresentation
        ? { ...snapshot.presentation, ...carePresentation, previewing: false }
        : snapshot.presentation.state === "completed"
          ? { state: "ready", animation: "idle", previewing: false }
          : snapshot.presentation,
      approval: snapshot.approval ? {
        id: snapshot.approval.id,
        kind: snapshot.approval.kind,
        title: snapshot.approval.title,
        detail: approvalCanAccept
          ? snapshot.approval.deviceDetail
          : "详情较复杂，请在 Mac 端完整检查",
        reason: snapshot.approval.reason,
        safeToApprove: approvalCanAccept,
        availableDecisions: approvalCanAccept
          ? snapshot.approval.availableDecisions
          : ["decline"],
      } : null,
      pet: {
        ...snapshot.pet,
        available: this.catalog.list().map((pet) => ({
          id: pet.id,
          displayName: pet.displayName,
          spriteVersionNumber: pet.spriteVersionNumber,
          kind: pet.kind,
        })),
      },
    };
  }
}
