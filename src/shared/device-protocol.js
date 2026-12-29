import { lifePayload } from "./life-actions.js";
import { validateStandaloneAgentCommand } from "./standalone-agent.js";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { PET_ATLAS, STANDARD_ANIMATIONS } from "./pet-spec.js";

export const DEVICE_PROTOCOL_VERSION = 5;
export const DEVICE_INFO_VERSION = 3;
export const DEVICE_BOARD_ID = "m5stack-tab5-k145";
export const DESK_BUDDY_VERSION = "0.5.0";
export const DEVICE_FIRMWARE_VERSION = DESK_BUDDY_VERSION;
export const MINIMUM_DEVICE_FIRMWARE_VERSION = "0.3.0";
export const HEARTBEAT_INTERVAL_MS = 5_000;
export const CONNECTION_TIMEOUT_MS = 15_000;
export const MAX_RESOURCE_BYTES = 32 * 1024 * 1024;
export const DEVICE_ENCRYPTION_ALGORITHM = "A256GCM";
export const DESKTOP_FRAME = Object.freeze({
  magic: "CDSF",
  version: 2,
  codecJpeg: 1,
  headerBytes: 56,
  authenticatedHeaderBytes: 28,
  nonceOffset: 28,
  nonceBytes: 12,
  tagOffset: 40,
  tagBytes: 16,
  maximumPayloadBytes: 512 * 1024,
  width: 1280,
  height: 720,
});
export const DEVICE_PET_RESOURCE = Object.freeze({
  format: "rgb565-key-v1",
  frameWidth: 384,
  frameHeight: 416,
  transparentColor: 0x0001,
});
const MAX_RESOURCE_RANGES = 1_024;

export const MESSAGE_TYPES = Object.freeze([
  "hello",
  "pair.request",
  "pair.accepted",
  "pair.rejected",
  "challenge",
  "authenticate",
  "ready",
  "snapshot",
  "event",
  "command",
  "ack",
  "heartbeat",
  "error",
  "resource.manifest",
  "resource.request",
  "resource.chunk",
  "resource.commit",
]);

export const DEVICE_COMMANDS = Object.freeze([
  "life.inspire",
  "life.reserve",
  "life.release",
  "life.query",
  "life.idea",
  "agent.configure",
  "agent.status",
  "agent.message",
  "agent.cancel",
  "pet.select",
  "approval.decide",
  "companion.command.decide",
  "telemetry.update",
  "voice.start",
  "voice.stop",
  "camera.capture",
  "device.brightness.set",
  "device.volume.set",
  "focus.start",
  "focus.pause",
  "focus.resume",
  "focus.stop",
  "focus.skip",
  "reminder.create",
  "reminder.complete",
  "reminder.snooze",
  "reminder.dismiss",
  "scene.run",
  "media.control",
  "clipboard.copy",
  "assistant.voice.start",
  "assistant.voice.stop",
  "event.dismiss",
  "state.preview",
  "wifi.provision",
  "display.stream.start",
  "display.stream.stop",
  "pointer.input.start",
  "pointer.input.stop",
]);

export const TRANSPORT_PROFILES = Object.freeze({
  usb: Object.freeze({ maxEnvelopeBytes: 12 * 1024, resourceChunkBytes: 3 * 1024 }),
  wifi: Object.freeze({ maxEnvelopeBytes: 15 * 1024, resourceChunkBytes: 6 * 1024 }),
  ble: Object.freeze({ maxEnvelopeBytes: 8 * 1024, resourceChunkBytes: 96, linkMtuBytes: 180 }),
  memory: Object.freeze({ maxEnvelopeBytes: 64 * 1024, resourceChunkBytes: 12 * 1024 }),
});

export const RELIABLE_MESSAGE_TYPES = Object.freeze(
  MESSAGE_TYPES.filter((type) => !["ack", "heartbeat", "error"].includes(type)),
);

export const HANDSHAKE_MESSAGE_TYPES = Object.freeze([
  "hello",
  "pair.request",
  "pair.accepted",
  "pair.rejected",
  "challenge",
  "authenticate",
  "ready",
]);

export class ProtocolError extends Error {
  constructor(message, code = "INVALID_MESSAGE") {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

const DEVICE_CAPABILITY_KEYS_V2 = Object.freeze([
  "touch",
  "speaker",
  "offlineChineseVoice",
  "usb",
  "wifi",
  "ble",
  "microSd",
  "rtc",
  "camera",
]);
const DEVICE_CAPABILITY_KEYS = Object.freeze([
  ...DEVICE_CAPABILITY_KEYS_V2,
  "desktopDisplay",
]);
const DEVICE_HEALTH_KEYS = Object.freeze([
  "voiceDataReady",
  "storageReady",
]);

function exactBooleanRecord(value, keys) {
  if (!isPlainObject(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    return null;
  }
  const result = {};
  for (const key of keys) {
    if (typeof value[key] !== "boolean") return null;
    result[key] = value[key];
  }
  return result;
}

export function normalizeDeviceInfo(value) {
  const version = value?.version;
  if (
    !isPlainObject(value) ||
    Object.keys(value).some((key) =>
      !["version", "firmwareVersion", "boardId", "capabilities", "health"].includes(key)) ||
    ![2, DEVICE_INFO_VERSION].includes(version) ||
    typeof value.firmwareVersion !== "string" ||
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value.firmwareVersion) ||
    typeof value.boardId !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.boardId)
  ) {
    return null;
  }
  const capabilityKeys = version === 2 ? DEVICE_CAPABILITY_KEYS_V2 : DEVICE_CAPABILITY_KEYS;
  const capabilityInput = version === 2 && value.capabilities?.desktopDisplay === false
    ? Object.fromEntries(Object.entries(value.capabilities).filter(([key]) => key !== "desktopDisplay"))
    : value.capabilities;
  const capabilities = exactBooleanRecord(capabilityInput, capabilityKeys);
  const health = exactBooleanRecord(value.health, DEVICE_HEALTH_KEYS);
  if (!capabilities || !health) return null;
  return {
    version,
    firmwareVersion: value.firmwareVersion,
    boardId: value.boardId,
    capabilities: {
      ...capabilities,
      desktopDisplay: version >= 3 && capabilities.desktopDisplay === true,
    },
    health,
  };
}

export function createDeviceInfo({
  firmwareVersion = DEVICE_FIRMWARE_VERSION,
  boardId = DEVICE_BOARD_ID,
  capabilities = {},
  health = {},
} = {}) {
  return normalizeDeviceInfo({
    version: DEVICE_INFO_VERSION,
    firmwareVersion,
    boardId,
    capabilities: Object.fromEntries(DEVICE_CAPABILITY_KEYS.map((key) => [key, capabilities[key] ?? true])),
    health: Object.fromEntries(DEVICE_HEALTH_KEYS.map((key) => [key, health[key] ?? true])),
  });
}

function deviceInfoMaterial(deviceInfo) {
  const normalized = normalizeDeviceInfo(deviceInfo);
  if (!normalized) throw new ProtocolError("Device info is invalid");
  const capabilityKeys = normalized.version === 2
    ? DEVICE_CAPABILITY_KEYS_V2
    : DEVICE_CAPABILITY_KEYS;
  return JSON.stringify([
    normalized.version,
    normalized.firmwareVersion,
    normalized.boardId,
    ...capabilityKeys.map((key) => normalized.capabilities[key]),
    ...DEVICE_HEALTH_KEYS.map((key) => normalized.health[key]),
  ]);
}

export function createDeviceInfoHash(deviceInfo) {
  return createHash("sha256").update(deviceInfoMaterial(deviceInfo)).digest("hex");
}

export function compareVersions(left, right) {
  const leftParts = left.split(/[+-]/, 1)[0].split(".").map(Number);
  const rightParts = right.split(/[+-]/, 1)[0].split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] !== rightParts[index]) return leftParts[index] - rightParts[index];
  }
  return 0;
}

export function evaluateDeviceCompatibility(deviceInfo) {
  const normalized = normalizeDeviceInfo(deviceInfo);
  if (!normalized) {
    return { compatible: false, status: "unknown", issues: ["设备尚未上报版本信息"] };
  }
  const issues = [];
  if (normalized.boardId !== DEVICE_BOARD_ID) issues.push("板型不受支持");
  if (compareVersions(normalized.firmwareVersion, MINIMUM_DEVICE_FIRMWARE_VERSION) < 0) {
    issues.push(`固件低于 ${MINIMUM_DEVICE_FIRMWARE_VERSION}`);
  }
  if (!normalized.health.voiceDataReady) issues.push("中文语音数据未就绪");
  if (!normalized.health.storageReady) issues.push("microSD 未就绪");
  const compatible = normalized.boardId === DEVICE_BOARD_ID &&
    compareVersions(normalized.firmwareVersion, MINIMUM_DEVICE_FIRMWARE_VERSION) >= 0;
  return {
    compatible,
    status: compatible ? (issues.length ? "degraded" : "compatible") : "incompatible",
    issues,
  };
}

export function isEncryptedEnvelope(envelope) {
  return isPlainObject(envelope?.payload) && envelope.payload.encrypted === true;
}

function requireString(value, field, pattern = null) {
  if (typeof value !== "string" || !value || (pattern && !pattern.test(value))) {
    throw new ProtocolError(`${field} is invalid`);
  }
}

function hasControlCharacter(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

export function normalizeWifiProvisioning(value) {
  if (!isPlainObject(value)) return null;
  const { ssid, password, bridgeHost, bridgePort } = value;
  if (
    typeof ssid !== "string" ||
    ssid.length < 1 ||
    ssid.length > 32 ||
    hasControlCharacter(ssid) ||
    typeof password !== "string" ||
    password.length > 64 ||
    hasControlCharacter(password) ||
    typeof bridgeHost !== "string" ||
    bridgeHost.length < 1 ||
    bridgeHost.length > 253 ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(bridgeHost) ||
    !Number.isSafeInteger(bridgePort) ||
    bridgePort < 1 ||
    bridgePort > 65_535
  ) {
    return null;
  }
  return { ssid, password, bridgeHost, bridgePort };
}

function validateResourceManifest(payload) {
  requireString(payload.petId, "resource petId", /^[a-z0-9][a-z0-9-]{0,63}$/);
  requireString(payload.displayName, "resource displayName");
  if (payload.displayName.length > 80) throw new ProtocolError("resource displayName is too long");
  if (typeof payload.description !== "string" || payload.description.length > 240) {
    throw new ProtocolError("resource description is invalid");
  }
  requireString(payload.sha256, "resource sha256", /^[a-f0-9]{64}$/);
  if (!Number.isSafeInteger(payload.bytes) || payload.bytes < 1 || payload.bytes > MAX_RESOURCE_BYTES) {
    throw new ProtocolError("resource bytes is invalid");
  }
  if (![1, 2].includes(payload.spriteVersionNumber)) throw new ProtocolError("resource sprite version is invalid");
  const atlas = PET_ATLAS[payload.spriteVersionNumber];
  if (
    payload.format !== DEVICE_PET_RESOURCE.format ||
    payload.frameWidth !== DEVICE_PET_RESOURCE.frameWidth ||
    payload.frameHeight !== DEVICE_PET_RESOURCE.frameHeight ||
    payload.frameCount !== atlas.rows * 8 ||
    payload.transparentColor !== DEVICE_PET_RESOURCE.transparentColor
  ) {
    throw new ProtocolError("resource device frame layout is invalid");
  }
}

function validateMissingRanges(ranges, totalBytes = MAX_RESOURCE_BYTES) {
  if (!Array.isArray(ranges) || ranges.length > MAX_RESOURCE_RANGES) {
    throw new ProtocolError("resource missing ranges are invalid");
  }
  let cursor = 0;
  for (const range of ranges) {
    if (
      !isPlainObject(range) ||
      !Number.isSafeInteger(range.offset) ||
      !Number.isSafeInteger(range.length) ||
      range.offset < cursor ||
      range.length < 1 ||
      range.offset + range.length > totalBytes
    ) {
      throw new ProtocolError("resource missing range is invalid");
    }
    cursor = range.offset + range.length;
  }
}

function validatePayload(type, payload) {
  if (type === "command") {
    if (payload.command === "life.inspire" && (
        !Number.isSafeInteger(payload.after) || payload.after < 0 || payload.after > 0xffffffff ||
        !["star", "whale", "sail", "light"].includes(payload.idea) ||
        Object.keys(payload).some((key) => !["command", "commandId", "after", "idea"].includes(key)))) {
      throw new ProtocolError("Invalid painting inspiration");
    }
    if (["life.reserve", "life.release", "life.query", "life.idea"].includes(payload.command)) {
      const { command, commandId, version, ...args } = payload;
      if (version !== 1 || !lifePayload(command.slice(5), args)) throw new ProtocolError("Invalid room action");
    }
    if (payload.command?.startsWith("agent.")) {
      try {
        const normalized = validateStandaloneAgentCommand(payload.command, payload);
        if (Object.keys(payload).some((key) => !["command", "commandId", ...Object.keys(normalized)].includes(key))) {
          throw new TypeError("独立助手命令字段无效");
        }
      } catch (error) { throw new ProtocolError(error.message); }
    }
    if (!DEVICE_COMMANDS.includes(payload.command)) {
      throw new ProtocolError("Device command is not supported", "UNSUPPORTED_COMMAND");
    }
    requireString(payload.commandId, "commandId");
    if (payload.commandId.length < 8 || payload.commandId.length > 128) {
      throw new ProtocolError("commandId is invalid");
    }
    if (payload.command === "pet.select") {
      requireString(payload.petId, "petId", /^[a-z0-9][a-z0-9-]{0,63}$/);
    }
    if (payload.command === "approval.decide") {
      requireString(payload.requestId, "requestId");
      if (payload.requestId.length > 128 || !["accept", "decline"].includes(payload.decision)) {
        throw new ProtocolError("approval decision is invalid");
      }
    }
    if (payload.command === "companion.command.decide") {
      requireString(payload.requestId, "requestId");
      if (payload.requestId.length > 128 || !["accept", "decline"].includes(payload.decision)) {
        throw new ProtocolError("companion command decision is invalid");
      }
    }
    if (payload.command === "telemetry.update") {
      if (!Number.isFinite(payload.batteryPercent) || payload.batteryPercent < 0 || payload.batteryPercent > 100) {
        throw new ProtocolError("batteryPercent is invalid");
      }
      if (typeof payload.charging !== "boolean") throw new ProtocolError("charging is invalid");
      if (payload.wifiRssi !== undefined && payload.wifiRssi !== null && (
        !Number.isFinite(payload.wifiRssi) ||
        payload.wifiRssi < -127 ||
        payload.wifiRssi > 0
      )) {
        throw new ProtocolError("wifiRssi is invalid");
      }
      if (payload.temperatureC !== undefined && payload.temperatureC !== null && (
        !Number.isFinite(payload.temperatureC) ||
        payload.temperatureC < -40 ||
        payload.temperatureC > 125
      )) {
        throw new ProtocolError("temperatureC is invalid");
      }
    }
    if (
      payload.command === "voice.start" &&
      !["chat", "command", "care", "phone"].includes(payload.mode)
    ) {
      throw new ProtocolError("voice mode is invalid");
    }
    if (
      payload.command === "voice.stop" &&
      payload.cancel !== undefined &&
      typeof payload.cancel !== "boolean"
    ) {
      throw new ProtocolError("voice cancellation is invalid");
    }
    if (
      payload.command === "camera.capture" &&
      !["scheduled", "follow-up", "manual"].includes(payload.reason)
    ) {
      throw new ProtocolError("camera capture reason is invalid");
    }
    if (
      ["device.brightness.set", "device.volume.set"].includes(payload.command) &&
      (!Number.isInteger(payload.value) || payload.value < 0 || payload.value > 100)
    ) {
      throw new ProtocolError("device care value is invalid");
    }
    if (payload.command === "focus.start") {
      requireString(payload.presetId, "focus presetId", /^[a-z0-9][a-z0-9-]{0,63}$/);
    }
    if (payload.command === "reminder.create") {
      if (
        typeof payload.text !== "string" ||
        [...payload.text.trim()].length < 1 ||
        [...payload.text.trim()].length > 240 ||
        /[\u0000-\u001f\u007f]/u.test(payload.text)
      ) {
        throw new ProtocolError("reminder text is invalid");
      }
      if (!Number.isSafeInteger(payload.dueAt) || payload.dueAt < 0) {
        throw new ProtocolError("reminder dueAt is invalid");
      }
    }
    if (["reminder.complete", "reminder.snooze", "reminder.dismiss"].includes(payload.command)) {
      requireString(payload.reminderId, "reminderId", /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/);
    }
    if (payload.command === "reminder.snooze" && !["10m", "1h", "tomorrow"].includes(payload.option)) {
      throw new ProtocolError("reminder snooze option is invalid");
    }
    if (payload.command === "scene.run") {
      requireString(payload.sceneId, "sceneId", /^[a-z0-9][a-z0-9-]{0,63}$/);
      if (Object.keys(payload).some((key) => !["command", "commandId", "sceneId"].includes(key))) {
        throw new ProtocolError("scene command fields are invalid");
      }
    }
    if (payload.command === "media.control") {
      if (!["play", "pause", "play-pause", "next", "previous"].includes(payload.action)) {
        throw new ProtocolError("media control action is invalid");
      }
      if (Object.keys(payload).some((key) => !["command", "commandId", "action"].includes(key))) {
        throw new ProtocolError("media control fields are invalid");
      }
    }
    if (payload.command === "clipboard.copy") {
      requireString(payload.clipboardId, "clipboardId", /^[a-f0-9]{16}$/);
      if (Object.keys(payload).some((key) => !["command", "commandId", "clipboardId"].includes(key))) {
        throw new ProtocolError("clipboard command fields are invalid");
      }
    }
    if (
      payload.command === "assistant.voice.stop" &&
      payload.cancel !== undefined &&
      typeof payload.cancel !== "boolean"
    ) {
      throw new ProtocolError("assistant voice cancellation is invalid");
    }
    if (payload.command === "event.dismiss") {
      requireString(payload.eventId, "assistant eventId", /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/);
    }
    if (payload.command === "state.preview" && (
      payload.animation !== null &&
      !Object.hasOwn(STANDARD_ANIMATIONS, payload.animation)
    )) {
      throw new ProtocolError("preview animation is invalid");
    }
    if (payload.command === "wifi.provision" && !normalizeWifiProvisioning(payload)) {
      throw new ProtocolError("Wi-Fi provisioning data is invalid");
    }
    if (payload.command === "display.stream.start") {
      requireString(payload.streamId, "display streamId", /^[a-f0-9]{16}$/);
      if (
        payload.codec !== "jpeg" ||
        payload.width !== DESKTOP_FRAME.width ||
        payload.height !== DESKTOP_FRAME.height ||
        !Number.isInteger(payload.fps) ||
        payload.fps < 5 ||
        payload.fps > 30 ||
        Object.keys(payload).some((key) => ![
          "command", "commandId", "streamId", "codec", "width", "height", "fps",
        ].includes(key))
      ) {
        throw new ProtocolError("display stream settings are invalid");
      }
    }
    if (payload.command === "display.stream.stop") {
      requireString(payload.streamId, "display streamId", /^[a-f0-9]{16}$/);
      if (Object.keys(payload).some((key) => !["command", "commandId", "streamId"].includes(key))) {
        throw new ProtocolError("display stream stop fields are invalid");
      }
    }
    if (payload.command === "pointer.input.start") {
      requireString(payload.streamId, "pointer streamId", /^[a-f0-9]{16}$/);
      if (
        payload.width !== DESKTOP_FRAME.width ||
        payload.height !== DESKTOP_FRAME.height ||
        !Number.isInteger(payload.fps) ||
        payload.fps < 15 ||
        payload.fps > 60 ||
        Object.keys(payload).some((key) => ![
          "command", "commandId", "streamId", "width", "height", "fps",
        ].includes(key))
      ) {
        throw new ProtocolError("pointer input settings are invalid");
      }
    }
    if (payload.command === "pointer.input.stop") {
      requireString(payload.streamId, "pointer streamId", /^[a-f0-9]{16}$/);
      if (Object.keys(payload).some((key) => !["command", "commandId", "streamId"].includes(key))) {
        throw new ProtocolError("pointer input stop fields are invalid");
      }
    }
  }
  if (type === "ack") {
    requireString(payload.acknowledgedId, "acknowledgedId");
    if (!Number.isSafeInteger(payload.acknowledgedSequence) || payload.acknowledgedSequence < 1) {
      throw new ProtocolError("acknowledgedSequence is invalid");
    }
  }
  if (type === "hello") {
    requireString(payload.deviceId, "deviceId", /^[a-z0-9][a-z0-9-]{0,63}$/);
    requireString(payload.deviceNonce, "deviceNonce", /^[A-Za-z0-9_-]{16,128}$/);
    const deviceInfo = normalizeDeviceInfo(payload.deviceInfo);
    requireString(payload.deviceInfoHash, "deviceInfoHash", /^[a-f0-9]{64}$/);
    if (!deviceInfo || createDeviceInfoHash(deviceInfo) !== payload.deviceInfoHash) {
      throw new ProtocolError("hello device info is invalid");
    }
  }
  if (type === "pair.request") {
    requireString(payload.deviceId, "deviceId", /^[a-z0-9][a-z0-9-]{0,63}$/);
    requireString(payload.deviceNonce, "deviceNonce", /^[A-Za-z0-9_-]{16,128}$/);
    requireString(payload.pairingCode, "pairingCode", /^[0-9]{6}$/);
  }
  if (type === "pair.accepted") {
    requireString(payload.deviceId, "deviceId", /^[a-z0-9][a-z0-9-]{0,63}$/);
    requireString(payload.secret, "pairing secret", /^[a-f0-9]{64}$/);
  }
  if (type === "pair.rejected") requireString(payload.reason, "pairing rejection reason");
  if (type === "challenge" || type === "authenticate") {
    requireString(payload.deviceId, "deviceId", /^[a-z0-9][a-z0-9-]{0,63}$/);
    requireString(payload.deviceNonce, "deviceNonce", /^[A-Za-z0-9_-]{16,128}$/);
    requireString(payload.bridgeNonce, "bridgeNonce", /^[A-Za-z0-9_-]{16,128}$/);
    requireString(payload.deviceInfoHash, "deviceInfoHash", /^[a-f0-9]{64}$/);
    requireString(payload.proof, "proof", /^[a-f0-9]{64}$/);
  }
  if (type === "ready") {
    requireString(payload.sessionId, "sessionId");
    if (!Number.isSafeInteger(payload.heartbeatIntervalMs) || payload.heartbeatIntervalMs < 1_000) {
      throw new ProtocolError("heartbeatIntervalMs is invalid");
    }
    if (!Number.isSafeInteger(payload.connectionTimeoutMs) || payload.connectionTimeoutMs <= payload.heartbeatIntervalMs) {
      throw new ProtocolError("connectionTimeoutMs is invalid");
    }
  }
  if (type === "heartbeat") {
    if (
      !Number.isSafeInteger(payload.lastReceivedSequence) ||
      payload.lastReceivedSequence < 0 ||
      (payload.desktopFrameId !== undefined && (
        !Number.isInteger(payload.desktopFrameId) ||
        payload.desktopFrameId < 1 ||
        payload.desktopFrameId > 0xffff_ffff
      ))
    ) {
      throw new ProtocolError("heartbeat lastReceivedSequence is invalid");
    }
    if (payload.pointer !== undefined) {
      const pointer = payload.pointer;
      if (
        !isPlainObject(pointer) ||
        Object.keys(pointer).some((key) => !["streamId", "x", "y", "buttons", "inside", "scroll"].includes(key))
      ) {
        throw new ProtocolError("heartbeat pointer is invalid");
      }
      requireString(pointer.streamId, "pointer streamId", /^[a-f0-9]{16}$/);
      if (
        !Number.isInteger(pointer.x) || pointer.x < 0 || pointer.x >= DESKTOP_FRAME.width ||
        !Number.isInteger(pointer.y) || pointer.y < 0 || pointer.y >= DESKTOP_FRAME.height ||
        !Number.isInteger(pointer.buttons) || pointer.buttons < 0 || pointer.buttons > 1 ||
        (pointer.scroll !== undefined && (
          !Number.isInteger(pointer.scroll) || pointer.scroll < -32 || pointer.scroll > 32
        )) ||
        typeof pointer.inside !== "boolean" ||
        (!pointer.inside && (pointer.buttons !== 0 || (pointer.scroll ?? 0) !== 0))
      ) {
        throw new ProtocolError("heartbeat pointer is invalid");
      }
    }
  }
  if (type === "error") requireString(payload.code, "error code");
  if (type === "resource.manifest") validateResourceManifest(payload);
  if (type === "resource.request") {
    requireString(payload.petId, "resource petId", /^[a-z0-9][a-z0-9-]{0,63}$/);
    if (payload.sha256 !== null && payload.sha256 !== undefined) {
      requireString(payload.sha256, "resource sha256", /^[a-f0-9]{64}$/);
    }
    if (payload.resumeSha256 !== undefined) {
      requireString(payload.resumeSha256, "resource resume sha256", /^[a-f0-9]{64}$/);
      validateMissingRanges(payload.missingRanges);
    } else if (payload.missingRanges !== undefined) {
      throw new ProtocolError("resource resume hash is required");
    }
  }
  if (type === "resource.chunk") {
    requireString(payload.petId, "resource petId", /^[a-z0-9][a-z0-9-]{0,63}$/);
    requireString(payload.sha256, "resource sha256", /^[a-f0-9]{64}$/);
    requireString(payload.chunkSha256, "chunk sha256", /^[a-f0-9]{64}$/);
    requireString(payload.data, "resource chunk data", /^[A-Za-z0-9+/]*={0,2}$/);
    if (!Number.isSafeInteger(payload.offset) || payload.offset < 0) {
      throw new ProtocolError("resource chunk offset is invalid");
    }
  }
  if (type === "resource.commit") {
    requireString(payload.petId, "resource petId", /^[a-z0-9][a-z0-9-]{0,63}$/);
    requireString(payload.sha256, "resource sha256", /^[a-f0-9]{64}$/);
  }
}

function validateEncryptedPayload(type, payload) {
  if (HANDSHAKE_MESSAGE_TYPES.includes(type)) {
    throw new ProtocolError("Handshake messages cannot be encrypted", "INVALID_ENCRYPTION_STATE");
  }
  if (
    payload.encrypted !== true ||
    payload.algorithm !== DEVICE_ENCRYPTION_ALGORITHM ||
    typeof payload.nonce !== "string" ||
    !/^[A-Za-z0-9_-]{16}$/.test(payload.nonce) ||
    typeof payload.data !== "string" ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(payload.data) ||
    typeof payload.tag !== "string" ||
    !/^[A-Za-z0-9_-]{22}$/.test(payload.tag)
  ) {
    throw new ProtocolError("Encrypted payload is invalid", "INVALID_ENCRYPTED_PAYLOAD");
  }
}

export function createEnvelope({
  sequence,
  type,
  payload = {},
  id = randomUUID(),
  sentAt = Date.now(),
  sessionId = null,
}) {
  const envelope = {
    version: DEVICE_PROTOCOL_VERSION,
    id,
    sequence,
    type,
    sentAt,
    payload,
    ...(sessionId === null ? {} : { sessionId }),
  };
  validateEnvelope(envelope);
  return envelope;
}

export function validateEnvelope(envelope) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new ProtocolError("Message must be an object");
  }
  if (envelope.version !== DEVICE_PROTOCOL_VERSION) {
    throw new ProtocolError("Unsupported protocol version", "UNSUPPORTED_VERSION");
  }
  if (typeof envelope.id !== "string" || envelope.id.length < 8 || envelope.id.length > 128) {
    throw new ProtocolError("Message id is invalid");
  }
  if (!Number.isSafeInteger(envelope.sequence) || envelope.sequence < 1) {
    throw new ProtocolError("Message sequence must be a positive safe integer");
  }
  if (!MESSAGE_TYPES.includes(envelope.type)) {
    throw new ProtocolError("Message type is invalid");
  }
  if (!Number.isFinite(envelope.sentAt) || envelope.sentAt <= 0) {
    throw new ProtocolError("Message sentAt is invalid");
  }
  if (!isPlainObject(envelope.payload)) {
    throw new ProtocolError("Message payload must be an object");
  }
  if (envelope.sessionId !== undefined && (
    typeof envelope.sessionId !== "string" ||
    envelope.sessionId.length < 8 ||
    envelope.sessionId.length > 128
  )) {
    throw new ProtocolError("Message sessionId is invalid");
  }
  if (isEncryptedEnvelope(envelope)) {
    validateEncryptedPayload(envelope.type, envelope.payload);
  } else {
    validatePayload(envelope.type, envelope.payload);
  }
  return envelope;
}

export function createAck(envelope, sequence) {
  validateEnvelope(envelope);
  return createEnvelope({
    sequence,
    type: "ack",
    payload: { acknowledgedId: envelope.id, acknowledgedSequence: envelope.sequence },
    sessionId: envelope.sessionId ?? null,
  });
}

export function serializeEnvelope(envelope, transport = "memory") {
  validateEnvelope(envelope);
  const profile = TRANSPORT_PROFILES[transport];
  if (!profile) throw new ProtocolError(`Unknown transport profile: ${transport}`, "UNSUPPORTED_TRANSPORT");
  const serialized = JSON.stringify(envelope);
  if (Buffer.byteLength(serialized) > profile.maxEnvelopeBytes) {
    throw new ProtocolError("Message exceeds transport envelope limit", "MESSAGE_TOO_LARGE");
  }
  return serialized;
}

export function parseEnvelope(serialized, transport = "memory") {
  const profile = TRANSPORT_PROFILES[transport];
  if (!profile) throw new ProtocolError(`Unknown transport profile: ${transport}`, "UNSUPPORTED_TRANSPORT");
  if (typeof serialized !== "string" || Buffer.byteLength(serialized) > profile.maxEnvelopeBytes) {
    throw new ProtocolError("Serialized message is invalid or too large", "MESSAGE_TOO_LARGE");
  }
  try {
    return validateEnvelope(JSON.parse(serialized));
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError("Serialized message is not valid JSON");
  }
}

export class SequenceWindow {
  #lastAccepted = 0;

  get lastAccepted() {
    return this.#lastAccepted;
  }

  observe(envelope) {
    validateEnvelope(envelope);
    if (envelope.sequence <= this.#lastAccepted) {
      return { status: "duplicate", accepted: false, expected: this.#lastAccepted + 1 };
    }
    if (envelope.type !== "snapshot" && envelope.sequence !== this.#lastAccepted + 1) {
      return { status: "gap", accepted: false, expected: this.#lastAccepted + 1 };
    }
    this.#lastAccepted = envelope.sequence;
    return { status: "accepted", accepted: true, expected: this.#lastAccepted + 1 };
  }

  reset() {
    this.#lastAccepted = 0;
  }
}

export class CommandDeduplicator {
  #ids = new Set();
  #queue = [];

  constructor(limit = 256) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Deduplication limit must be positive");
    this.limit = limit;
  }

  accept(id) {
    if (typeof id !== "string" || !id) throw new TypeError("Command id is required");
    if (this.#ids.has(id)) return false;
    this.#ids.add(id);
    this.#queue.push(id);
    while (this.#queue.length > this.limit) {
      this.#ids.delete(this.#queue.shift());
    }
    return true;
  }
}

function normalizeSecret(secret) {
  const value = Buffer.isBuffer(secret)
    ? secret
    : typeof secret === "string" && /^[a-f0-9]{64,}$/.test(secret) ? Buffer.from(secret, "hex") : null;
  if (!value || value.length < 32) throw new ProtocolError("Pairing secret must contain at least 32 bytes", "INVALID_SECRET");
  return value;
}

function encryptionContextMaterial({
  deviceId,
  deviceNonce,
  bridgeNonce,
  direction,
}) {
  requireString(deviceId, "deviceId", /^[a-z0-9][a-z0-9-]{0,63}$/);
  requireString(deviceNonce, "deviceNonce", /^[A-Za-z0-9_-]{16,128}$/);
  requireString(bridgeNonce, "bridgeNonce", /^[A-Za-z0-9_-]{16,128}$/);
  if (!["bridge-to-device", "device-to-bridge"].includes(direction)) {
    throw new ProtocolError("Encryption direction is invalid", "INVALID_ENCRYPTION_CONTEXT");
  }
  return JSON.stringify([
    "codex-desk-aead-v1",
    DEVICE_PROTOCOL_VERSION,
    deviceId,
    deviceNonce,
    bridgeNonce,
    direction,
  ]);
}

function deriveEncryptionKey({ secret, ...context }) {
  return createHmac("sha256", normalizeSecret(secret))
    .update(encryptionContextMaterial(context))
    .digest();
}

function normalizeDesktopStreamId(streamId) {
  if (typeof streamId !== "string" || !/^[a-f0-9]{16}$/.test(streamId)) {
    throw new ProtocolError("Desktop stream id must contain 16 lowercase hexadecimal characters", "INVALID_DESKTOP_FRAME");
  }
  return streamId;
}

function deriveDesktopFrameNonce(key, streamId, frameId) {
  return createHmac("sha256", key)
    .update(`codex-desk-desktop-frame-v1\n${streamId}\n${frameId}`)
    .digest()
    .subarray(0, 12);
}

function desktopFrameAdditionalData(header, sessionId) {
  if (typeof sessionId !== "string" || !/^[a-f0-9]{32}$/.test(sessionId)) {
    throw new ProtocolError("Desktop frame session id is invalid", "INVALID_DESKTOP_FRAME");
  }
  return Buffer.concat([
    header.subarray(0, DESKTOP_FRAME.authenticatedHeaderBytes),
    Buffer.from(sessionId, "ascii"),
  ]);
}

export function encryptDesktopFrame({
  jpeg,
  streamId,
  frameId,
  width = DESKTOP_FRAME.width,
  height = DESKTOP_FRAME.height,
  flags = 0,
  sessionId,
}, context) {
  const payload = Buffer.isBuffer(jpeg) ? jpeg : Buffer.from(jpeg ?? []);
  normalizeDesktopStreamId(streamId);
  if (!Number.isInteger(frameId) || frameId < 1 || frameId > 0xffff_ffff) {
    throw new ProtocolError("Desktop frame id is invalid", "INVALID_DESKTOP_FRAME");
  }
  if (
    width !== DESKTOP_FRAME.width ||
    height !== DESKTOP_FRAME.height ||
    !Number.isInteger(flags) ||
    flags < 0 ||
    flags > 0xffff
  ) {
    throw new ProtocolError("Desktop frame geometry or flags are invalid", "INVALID_DESKTOP_FRAME");
  }
  if (
    payload.length < 4 ||
    payload.length > DESKTOP_FRAME.maximumPayloadBytes ||
    payload[0] !== 0xff ||
    payload[1] !== 0xd8 ||
    payload[payload.length - 2] !== 0xff ||
    payload[payload.length - 1] !== 0xd9
  ) {
    throw new ProtocolError("Desktop frame must be a bounded JPEG image", "INVALID_DESKTOP_FRAME");
  }
  const header = Buffer.alloc(DESKTOP_FRAME.headerBytes);
  header.write(DESKTOP_FRAME.magic, 0, "ascii");
  header[4] = DESKTOP_FRAME.version;
  header[5] = DESKTOP_FRAME.codecJpeg;
  header.writeUInt16BE(flags, 6);
  header.writeBigUInt64BE(BigInt(`0x${streamId}`), 8);
  header.writeUInt32BE(frameId, 16);
  header.writeUInt16BE(width, 20);
  header.writeUInt16BE(height, 22);
  header.writeUInt32BE(payload.length, 24);

  const key = deriveEncryptionKey(context);
  const nonce = deriveDesktopFrameNonce(key, streamId, frameId);
  nonce.copy(header, DESKTOP_FRAME.nonceOffset);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  cipher.setAAD(desktopFrameAdditionalData(header, sessionId));
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  cipher.getAuthTag().copy(header, DESKTOP_FRAME.tagOffset);
  return Buffer.concat([header, ciphertext]);
}

export function decryptDesktopFrame(frame, context, sessionId) {
  const data = Buffer.isBuffer(frame) ? frame : Buffer.from(frame ?? []);
  if (
    data.length < DESKTOP_FRAME.headerBytes + 4 ||
    data.subarray(0, 4).toString("ascii") !== DESKTOP_FRAME.magic ||
    data[4] !== DESKTOP_FRAME.version ||
    data[5] !== DESKTOP_FRAME.codecJpeg
  ) {
    throw new ProtocolError("Desktop frame header is invalid", "INVALID_DESKTOP_FRAME");
  }
  const flags = data.readUInt16BE(6);
  const streamId = data.readBigUInt64BE(8).toString(16).padStart(16, "0");
  const frameId = data.readUInt32BE(16);
  const width = data.readUInt16BE(20);
  const height = data.readUInt16BE(22);
  const payloadBytes = data.readUInt32BE(24);
  if (
    frameId < 1 ||
    width !== DESKTOP_FRAME.width ||
    height !== DESKTOP_FRAME.height ||
    payloadBytes < 4 ||
    payloadBytes > DESKTOP_FRAME.maximumPayloadBytes ||
    data.length !== DESKTOP_FRAME.headerBytes + payloadBytes
  ) {
    throw new ProtocolError("Desktop frame metadata is invalid", "INVALID_DESKTOP_FRAME");
  }
  const key = deriveEncryptionKey(context);
  const nonce = data.subarray(
    DESKTOP_FRAME.nonceOffset,
    DESKTOP_FRAME.nonceOffset + DESKTOP_FRAME.nonceBytes,
  );
  const expectedNonce = deriveDesktopFrameNonce(key, streamId, frameId);
  if (!timingSafeEqual(nonce, expectedNonce)) {
    throw new ProtocolError("Desktop frame nonce is invalid", "DECRYPTION_FAILED");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
    decipher.setAAD(desktopFrameAdditionalData(data, sessionId));
    decipher.setAuthTag(data.subarray(
      DESKTOP_FRAME.tagOffset,
      DESKTOP_FRAME.headerBytes,
    ));
    const jpeg = Buffer.concat([
      decipher.update(data.subarray(DESKTOP_FRAME.headerBytes)),
      decipher.final(),
    ]);
    if (
      jpeg[0] !== 0xff || jpeg[1] !== 0xd8 ||
      jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9
    ) {
      throw new Error("not a JPEG image");
    }
    return { streamId, frameId, width, height, flags, jpeg };
  } catch {
    throw new ProtocolError("Desktop frame authentication failed", "DECRYPTION_FAILED");
  }
}

function deriveEnvelopeNonce(key, id, sequence) {
  return createHmac("sha256", key)
    .update(`codex-desk-envelope-nonce-v2\n${id}\n${sequence}`)
    .digest()
    .subarray(0, 12);
}

function envelopeAdditionalData(envelope) {
  return Buffer.from(JSON.stringify([
    envelope.version,
    envelope.id,
    envelope.sequence,
    envelope.type,
    envelope.sentAt,
    envelope.sessionId ?? null,
  ]));
}

export function encryptEnvelopePayload(envelope, context) {
  validateEnvelope(envelope);
  if (isEncryptedEnvelope(envelope)) {
    throw new ProtocolError("Envelope is already encrypted", "INVALID_ENCRYPTION_STATE");
  }
  if (HANDSHAKE_MESSAGE_TYPES.includes(envelope.type)) {
    throw new ProtocolError("Handshake messages must remain plaintext", "INVALID_ENCRYPTION_STATE");
  }
  const key = deriveEncryptionKey(context);
  const nonce = deriveEnvelopeNonce(key, envelope.id, envelope.sequence);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  cipher.setAAD(envelopeAdditionalData(envelope));
  const data = Buffer.concat([
    cipher.update(JSON.stringify(envelope.payload), "utf8"),
    cipher.final(),
  ]);
  const encrypted = {
    ...envelope,
    payload: {
      encrypted: true,
      algorithm: DEVICE_ENCRYPTION_ALGORITHM,
      nonce: nonce.toString("base64url"),
      data: data.toString("base64"),
      tag: cipher.getAuthTag().toString("base64url"),
    },
  };
  return validateEnvelope(encrypted);
}

export function decryptEnvelopePayload(envelope, context) {
  validateEnvelope(envelope);
  if (!isEncryptedEnvelope(envelope)) {
    throw new ProtocolError("Encrypted envelope is required", "ENCRYPTION_REQUIRED");
  }
  const key = deriveEncryptionKey(context);
  const expectedNonce = deriveEnvelopeNonce(key, envelope.id, envelope.sequence);
  const nonce = Buffer.from(envelope.payload.nonce, "base64url");
  const tag = Buffer.from(envelope.payload.tag, "base64url");
  if (
    nonce.length !== expectedNonce.length ||
    tag.length !== 16 ||
    !timingSafeEqual(nonce, expectedNonce)
  ) {
    throw new ProtocolError("Encrypted envelope nonce is invalid", "DECRYPTION_FAILED");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
    decipher.setAAD(envelopeAdditionalData(envelope));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.payload.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
    const payload = JSON.parse(plaintext);
    if (!isPlainObject(payload)) {
      throw new ProtocolError("Decrypted payload must be an object", "DECRYPTION_FAILED");
    }
    validatePayload(envelope.type, payload);
    return { ...envelope, payload };
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError("Encrypted envelope authentication failed", "DECRYPTION_FAILED");
  }
}

function handshakeMaterial({ deviceId, deviceNonce, bridgeNonce, deviceInfoHash, role }) {
  requireString(deviceId, "deviceId", /^[a-z0-9][a-z0-9-]{0,63}$/);
  requireString(deviceNonce, "deviceNonce", /^[A-Za-z0-9_-]{16,128}$/);
  requireString(bridgeNonce, "bridgeNonce", /^[A-Za-z0-9_-]{16,128}$/);
  requireString(deviceInfoHash, "deviceInfoHash", /^[a-f0-9]{64}$/);
  if (!["bridge", "device", "session"].includes(role)) throw new ProtocolError("Handshake role is invalid");
  return JSON.stringify([
    DEVICE_PROTOCOL_VERSION,
    deviceId,
    deviceNonce,
    bridgeNonce,
    deviceInfoHash,
    role,
  ]);
}

export function createPairingSecret() {
  return randomBytes(32).toString("hex");
}

export function createHandshakeNonce() {
  return randomBytes(24).toString("base64url");
}

export function createHandshakeProof({ secret, ...context }) {
  return createHmac("sha256", normalizeSecret(secret))
    .update(handshakeMaterial(context))
    .digest("hex");
}

export function verifyHandshakeProof({ proof, ...options }) {
  if (typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof)) return false;
  const expected = Buffer.from(createHandshakeProof(options), "hex");
  const actual = Buffer.from(proof, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function deriveSessionId(options) {
  return createHandshakeProof({ ...options, role: "session" }).slice(0, 32);
}

export class ReliableOutbox {
  #pending = new Map();

  constructor({ baseRetryMs = 250, maxRetryMs = 4_000, maxAttempts = 6 } = {}) {
    if (!Number.isFinite(baseRetryMs) || baseRetryMs < 1) throw new RangeError("baseRetryMs must be positive");
    if (!Number.isFinite(maxRetryMs) || maxRetryMs < baseRetryMs) throw new RangeError("maxRetryMs is invalid");
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new RangeError("maxAttempts must be positive");
    this.baseRetryMs = baseRetryMs;
    this.maxRetryMs = maxRetryMs;
    this.maxAttempts = maxAttempts;
  }

  get size() {
    return this.#pending.size;
  }

  track(envelope, now = Date.now()) {
    validateEnvelope(envelope);
    if (!RELIABLE_MESSAGE_TYPES.includes(envelope.type)) return false;
    this.#pending.set(envelope.id, {
      envelope,
      attempts: 1,
      nextRetryAt: now + this.baseRetryMs,
    });
    return true;
  }

  acknowledge(acknowledgement) {
    validateEnvelope(acknowledgement);
    if (acknowledgement.type !== "ack") throw new ProtocolError("Acknowledgement message is required");
    const pending = this.#pending.get(acknowledgement.payload.acknowledgedId);
    if (!pending || pending.envelope.sequence !== acknowledgement.payload.acknowledgedSequence) return false;
    this.#pending.delete(pending.envelope.id);
    return true;
  }

  poll(now = Date.now()) {
    const retry = [];
    const failed = [];
    for (const [id, pending] of this.#pending) {
      if (pending.nextRetryAt > now) continue;
      if (pending.attempts >= this.maxAttempts) {
        this.#pending.delete(id);
        failed.push(pending.envelope);
        continue;
      }
      retry.push(pending.envelope);
      pending.attempts += 1;
      pending.nextRetryAt = now + Math.min(
        this.maxRetryMs,
        this.baseRetryMs * (2 ** (pending.attempts - 1)),
      );
    }
    return { retry, failed };
  }

  clear() {
    this.#pending.clear();
  }
}

export class ReconnectBackoff {
  #attempt = 0;

  constructor({
    delaysMs = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000],
    jitterRatio = 0.2,
    random = Math.random,
  } = {}) {
    if (!Array.isArray(delaysMs) || delaysMs.length === 0 || delaysMs.some((delay) => !Number.isFinite(delay) || delay < 0)) {
      throw new RangeError("Reconnect delays are invalid");
    }
    if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
      throw new RangeError("Reconnect jitter ratio is invalid");
    }
    this.delaysMs = [...delaysMs];
    this.jitterRatio = jitterRatio;
    this.random = random;
  }

  next() {
    const index = Math.min(this.#attempt, this.delaysMs.length - 1);
    const base = this.delaysMs[index];
    const jitter = base * this.jitterRatio * ((this.random() * 2) - 1);
    this.#attempt += 1;
    return Math.max(0, Math.round(base + jitter));
  }

  reset() {
    this.#attempt = 0;
  }
}

export function createPetResourceManifest(pet, data) {
  if (!pet || !Buffer.isBuffer(data)) throw new TypeError("Pet and resource bytes are required");
  const atlas = PET_ATLAS[pet.spriteVersionNumber];
  if (!atlas) throw new ProtocolError("Pet sprite version is invalid");
  const manifest = {
    petId: pet.id,
    displayName: String(pet.displayName ?? pet.id).slice(0, 80),
    description: String(pet.description ?? "").slice(0, 240),
    sha256: createHash("sha256").update(data).digest("hex"),
    bytes: data.length,
    spriteVersionNumber: pet.spriteVersionNumber,
    format: DEVICE_PET_RESOURCE.format,
    frameWidth: DEVICE_PET_RESOURCE.frameWidth,
    frameHeight: DEVICE_PET_RESOURCE.frameHeight,
    frameCount: atlas.rows * 8,
    transparentColor: DEVICE_PET_RESOURCE.transparentColor,
  };
  validateResourceManifest(manifest);
  return manifest;
}

export function* iterateResourceChunks(
  manifest,
  data,
  chunkSize,
  ranges = [{ offset: 0, length: data.length }],
) {
  validateResourceManifest(manifest);
  if (!Buffer.isBuffer(data) || data.length !== manifest.bytes) throw new ProtocolError("Resource bytes do not match manifest");
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 12 * 1024) {
    throw new RangeError("Resource chunk size is invalid");
  }
  validateMissingRanges(ranges, data.length);
  for (const range of ranges) {
    const end = range.offset + range.length;
    for (let offset = range.offset; offset < end; offset += chunkSize) {
      const chunk = data.subarray(offset, Math.min(offset + chunkSize, end));
      yield {
        petId: manifest.petId,
        sha256: manifest.sha256,
        offset,
        data: chunk.toString("base64"),
        chunkSha256: createHash("sha256").update(chunk).digest("hex"),
      };
    }
  }
}

export function createResourceChunks(
  manifest,
  data,
  chunkSize,
  ranges = [{ offset: 0, length: data.length }],
) {
  return [...iterateResourceChunks(manifest, data, chunkSize, ranges)];
}

export class PetResourceAssembler {
  #manifest = null;
  #chunks = new Map();

  begin(manifest) {
    validateResourceManifest(manifest);
    this.#manifest = { ...manifest };
    this.#chunks.clear();
    return this.resumeState();
  }

  canResume(manifest) {
    validateResourceManifest(manifest);
    return Boolean(
      this.#manifest &&
      this.#manifest.petId === manifest.petId &&
      this.#manifest.sha256 === manifest.sha256 &&
      this.#manifest.bytes === manifest.bytes &&
      this.#manifest.spriteVersionNumber === manifest.spriteVersionNumber
    );
  }

  accept(payload) {
    if (!this.#manifest) throw new ProtocolError("Resource transfer has not started", "TRANSFER_NOT_STARTED");
    validatePayload("resource.chunk", payload);
    if (payload.petId !== this.#manifest.petId || payload.sha256 !== this.#manifest.sha256) {
      throw new ProtocolError("Resource chunk does not match active manifest", "RESOURCE_MISMATCH");
    }
    const data = Buffer.from(payload.data, "base64");
    if (data.length < 1 || payload.offset + data.length > this.#manifest.bytes) {
      throw new ProtocolError("Resource chunk range is invalid");
    }
    const chunkSha256 = createHash("sha256").update(data).digest("hex");
    if (chunkSha256 !== payload.chunkSha256) throw new ProtocolError("Resource chunk checksum failed", "CHUNK_CHECKSUM_FAILED");

    for (const [offset, existing] of this.#chunks) {
      const overlaps = payload.offset < offset + existing.length && offset < payload.offset + data.length;
      if (!overlaps) continue;
      if (offset === payload.offset && existing.equals(data)) return { accepted: false, duplicate: true };
      throw new ProtocolError("Resource chunks overlap", "CHUNK_OVERLAP");
    }
    this.#chunks.set(payload.offset, Buffer.from(data));
    return { accepted: true, duplicate: false };
  }

  resumeState() {
    if (!this.#manifest) return { petId: null, sha256: null, missingRanges: [] };
    const missingRanges = [];
    let cursor = 0;
    for (const [offset, chunk] of [...this.#chunks.entries()].sort((a, b) => a[0] - b[0])) {
      if (offset > cursor) missingRanges.push({ offset: cursor, length: offset - cursor });
      cursor = Math.max(cursor, offset + chunk.length);
    }
    if (cursor < this.#manifest.bytes) {
      missingRanges.push({ offset: cursor, length: this.#manifest.bytes - cursor });
    }
    return {
      petId: this.#manifest.petId,
      sha256: this.#manifest.sha256,
      missingRanges,
    };
  }

  commit() {
    if (!this.#manifest) throw new ProtocolError("Resource transfer has not started", "TRANSFER_NOT_STARTED");
    const state = this.resumeState();
    if (state.missingRanges.length) throw new ProtocolError("Resource transfer is incomplete", "TRANSFER_INCOMPLETE");
    const result = Buffer.allocUnsafe(this.#manifest.bytes);
    for (const [offset, chunk] of this.#chunks) chunk.copy(result, offset);
    const sha256 = createHash("sha256").update(result).digest("hex");
    if (sha256 !== this.#manifest.sha256) throw new ProtocolError("Resource checksum failed", "RESOURCE_CHECKSUM_FAILED");
    return { manifest: { ...this.#manifest }, data: result };
  }
}

export class AtomicPetResourceCache {
  #installed = new Map();
  #staging = new Map();

  begin(manifest) {
    const existing = this.#staging.get(manifest.petId);
    if (existing?.canResume(manifest)) return existing.resumeState();
    const assembler = new PetResourceAssembler();
    assembler.begin(manifest);
    this.#staging.set(manifest.petId, assembler);
    return assembler.resumeState();
  }

  acceptChunk(payload) {
    const assembler = this.#staging.get(payload.petId);
    if (!assembler) throw new ProtocolError("Resource transfer has not started", "TRANSFER_NOT_STARTED");
    return assembler.accept(payload);
  }

  resumeState(petId) {
    return this.#staging.get(petId)?.resumeState() ?? null;
  }

  commit(petId, sha256) {
    const assembler = this.#staging.get(petId);
    if (!assembler) throw new ProtocolError("Resource transfer has not started", "TRANSFER_NOT_STARTED");
    const completed = assembler.commit();
    if (completed.manifest.sha256 !== sha256) throw new ProtocolError("Commit hash does not match manifest", "RESOURCE_MISMATCH");
    this.#installed.set(petId, completed);
    this.#staging.delete(petId);
    return { ...completed.manifest };
  }

  get(petId) {
    const resource = this.#installed.get(petId);
    return resource ? { manifest: { ...resource.manifest }, data: Buffer.from(resource.data) } : null;
  }
}
