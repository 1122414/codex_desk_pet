import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import { fetchBoundedJson } from "./bounded-https-client.js";
import { buildMacBleHelper } from "./transports/macos-ble-device-manager.js";

const execFileAsync = promisify(execFile);
const PROCESS_TIMEOUT_MS = 5_000;
const MAX_PROCESS_OUTPUT_BYTES = 64 * 1024;
const MAX_TRACK_DURATION_SECONDS = 24 * 60 * 60;
const MEDIA_ACTIONS = new Set(["play-pause", "next", "previous"]);

function compactText(value, maximumLength) {
  if (typeof value !== "string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    return "";
  }
  return Array.from(value.replace(/\s+/gu, " ").trim()).slice(0, maximumLength).join("");
}

function multilineText(value, maximumLength) {
  if (typeof value !== "string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    return "";
  }
  return Array.from(value.replace(/\r\n?/gu, "\n").trim()).slice(0, maximumLength).join("");
}

function finiteNumber(value, minimum, maximum, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum && number <= maximum ? number : fallback;
}

async function defaultRunProcess(executable, args) {
  return execFileAsync(executable, args, {
    encoding: "utf8",
    timeout: PROCESS_TIMEOUT_MS,
    maxBuffer: MAX_PROCESS_OUTPUT_BYTES,
    windowsHide: true,
  });
}

async function defaultWriteClipboard(text) {
  await new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/pbcopy", [], {
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    });
    let errorOutput = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), PROCESS_TIMEOUT_MS);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { errorOutput += chunk; });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`写入 Mac 剪贴板失败（${signal ?? code}）：${errorOutput.trim()}`));
    });
    child.stdin.end(text, "utf8");
  });
}

function parseHelperMessage(output, expectedType) {
  const lines = String(output ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1 || lines[0].length > 32 * 1024) {
    throw new Error("Mac 桌面辅助程序返回了无效响应");
  }
  let value;
  try {
    value = JSON.parse(lines[0]);
  } catch {
    throw new Error("Mac 桌面辅助程序返回了无效 JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Mac 桌面辅助程序返回了无效数据");
  }
  if (value.type === "media-error") {
    throw new Error(compactText(value.message, 240) || "Mac 媒体服务不可用");
  }
  if (value.type !== expectedType) {
    throw new Error("Mac 桌面辅助程序响应类型无效");
  }
  return value;
}

export function normalizeMediaOutput(output, now = Date.now()) {
  const value = parseHelperMessage(output, "media");
  const status = ["idle", "paused", "playing"].includes(value.status) ? value.status : "idle";
  const title = compactText(value.title, 120);
  const durationSeconds = finiteNumber(
    value.durationSeconds,
    0,
    MAX_TRACK_DURATION_SECONDS,
  );
  const elapsedSeconds = Math.min(
    durationSeconds || MAX_TRACK_DURATION_SECONDS,
    finiteNumber(value.elapsedSeconds, 0, MAX_TRACK_DURATION_SECONDS),
  );
  return {
    status: title ? status : "idle",
    title,
    artist: compactText(value.artist, 120),
    album: compactText(value.album, 120),
    bundleId: compactText(value.bundleId, 160),
    durationMs: Math.round(durationSeconds * 1_000),
    positionMs: Math.round(elapsedSeconds * 1_000),
    playbackRate: finiteNumber(value.playbackRate, 0, 4),
    updatedAt: now,
    error: null,
  };
}

export class MacosMediaProvider {
  constructor({
    platform = process.platform,
    buildHelper = buildMacBleHelper,
    runProcess = defaultRunProcess,
    now = Date.now,
  } = {}) {
    this.platform = platform;
    this.buildHelper = buildHelper;
    this.runProcess = runProcess;
    this.now = now;
  }

  async current() {
    if (this.platform !== "darwin") {
      return {
        status: "unavailable",
        title: "",
        artist: "",
        album: "",
        bundleId: "",
        durationMs: 0,
        positionMs: 0,
        playbackRate: 0,
        updatedAt: this.now(),
        error: "当前播放状态只支持 macOS",
      };
    }
    const helper = await this.buildHelper();
    const result = await this.runProcess(helper, ["--media"]);
    return normalizeMediaOutput(result?.stdout ?? result, this.now());
  }

  async control(action) {
    if (this.platform !== "darwin") throw new Error("媒体控制只支持 macOS");
    if (!MEDIA_ACTIONS.has(action)) throw new TypeError("媒体控制动作无效");
    const helper = await this.buildHelper();
    const result = await this.runProcess(helper, ["--media-command", action]);
    const value = parseHelperMessage(result?.stdout ?? result, "media-command");
    if (value.ok !== true || value.action !== action) throw new Error("Mac 没有确认媒体控制");
    return { action, message: "媒体控制已发送" };
  }
}

export function isSensitiveClipboardText(text) {
  const value = String(text ?? "");
  return /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/iu.test(value) ||
    /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/u.test(value) ||
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/u.test(value) ||
    /(?:password|passwd|api[_-]?key|access[_-]?token|secret)\s*[:=]\s*\S{6,}/iu.test(value);
}

export function clipboardKind(text) {
  if (/^https:\/\/\S+$/iu.test(text)) return "link";
  if (text.includes("\n") || /(?:\{|\}|=>|\b(?:const|let|function|class|import)\b)/u.test(text)) {
    return "code";
  }
  return "text";
}

export class MacosClipboardProvider {
  constructor({
    platform = process.platform,
    runProcess = defaultRunProcess,
    writeClipboard = defaultWriteClipboard,
    now = Date.now,
  } = {}) {
    this.platform = platform;
    this.runProcess = runProcess;
    this.writeClipboard = writeClipboard;
    this.now = now;
  }

  async current() {
    if (this.platform !== "darwin") {
      return { status: "unavailable", text: "", sensitive: false, updatedAt: this.now(), error: "剪贴板只支持 macOS" };
    }
    const result = await this.runProcess("/usr/bin/pbpaste", ["-Prefer", "txt"]);
    const raw = multilineText(result?.stdout ?? result, 2_000);
    const sensitive = raw ? isSensitiveClipboardText(raw) : false;
    return {
      status: "ready",
      text: sensitive ? "" : raw,
      sensitive,
      updatedAt: this.now(),
      error: null,
    };
  }

  async write(text) {
    if (this.platform !== "darwin") throw new Error("剪贴板只支持 macOS");
    const normalized = multilineText(text, 2_000);
    if (!normalized || isSensitiveClipboardText(normalized)) {
      throw new Error("剪贴板内容无效或包含敏感信息");
    }
    await this.writeClipboard(normalized);
    return { message: "已复制回 Mac" };
  }
}

function cpuTimes(cpus) {
  return cpus.reduce((summary, cpu) => {
    const times = cpu?.times ?? {};
    const idle = Number(times.idle) || 0;
    const total = Object.values(times).reduce((sum, value) => sum + (Number(value) || 0), 0);
    summary.idle += idle;
    summary.total += total;
    return summary;
  }, { idle: 0, total: 0 });
}

function readSystemValue(read, fallback) {
  try {
    const value = read();
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

export function parseDiskUsage(output) {
  const lines = String(output ?? "").trim().split("\n").filter(Boolean);
  const fields = lines.at(-1)?.trim().split(/\s+/u) ?? [];
  if (fields.length < 6) throw new Error("Mac 磁盘状态格式无效");
  const totalKb = Number(fields[1]);
  const usedKb = Number(fields[2]);
  const availableKb = Number(fields[3]);
  if (![totalKb, usedKb, availableKb].every((value) => Number.isFinite(value) && value >= 0) || totalKb <= 0) {
    throw new Error("Mac 磁盘状态数值无效");
  }
  return {
    diskPercent: Math.max(0, Math.min(100, Math.round((usedKb / totalKb) * 100))),
    diskFreeBytes: Math.round(availableKb * 1_024),
  };
}

export function parseBatteryStatus(output) {
  const text = String(output ?? "");
  const percent = Number(text.match(/(\d{1,3})%/u)?.[1]);
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
    return { batteryPercent: null, charging: null };
  }
  return {
    batteryPercent: percent,
    charging: /;\s*(?:charging|charged);/iu.test(text),
  };
}

export function parseMemoryPressure(output) {
  const freePercent = Number(String(output ?? "").match(/memory free percentage:\s*(\d{1,3})%/iu)?.[1]);
  return Number.isInteger(freePercent) && freePercent >= 0 && freePercent <= 100
    ? 100 - freePercent
    : null;
}

function primaryIpv4(networkInterfaces) {
  const candidates = [];
  for (const [name, addresses] of Object.entries(networkInterfaces)) {
    for (const address of addresses ?? []) {
      if (address?.internal || address?.family !== "IPv4") continue;
      candidates.push({ name, address: compactText(address.address, 45) });
    }
  }
  candidates.sort((left, right) => {
    const leftPriority = left.name === "en0" ? 0 : left.name.startsWith("en") ? 1 : 2;
    const rightPriority = right.name === "en0" ? 0 : right.name.startsWith("en") ? 1 : 2;
    return leftPriority - rightPriority || left.name.localeCompare(right.name);
  });
  return candidates[0]?.address ?? "";
}

export class MacosSystemStatusProvider {
  constructor({
    platform = process.platform,
    system = os,
    runProcess = defaultRunProcess,
    now = Date.now,
  } = {}) {
    this.platform = platform;
    this.system = system;
    this.runProcess = runProcess;
    this.now = now;
    this.previousCpu = null;
  }

  async current() {
    const currentCpu = cpuTimes(readSystemValue(() => this.system.cpus(), []));
    const previousCpu = this.previousCpu;
    this.previousCpu = currentCpu;
    const totalDelta = previousCpu ? currentCpu.total - previousCpu.total : 0;
    const idleDelta = previousCpu ? currentCpu.idle - previousCpu.idle : 0;
    const cpuPercent = totalDelta > 0
      ? Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 100)))
      : null;
    const totalMemoryValue = Number(readSystemValue(() => this.system.totalmem(), 0));
    const freeMemoryValue = Number(readSystemValue(() => this.system.freemem(), 0));
    const totalMemory = Number.isFinite(totalMemoryValue) && totalMemoryValue >= 0 ? totalMemoryValue : 0;
    const freeMemory = Number.isFinite(freeMemoryValue) && freeMemoryValue >= 0 ? freeMemoryValue : 0;
    const homeDirectory = readSystemValue(
      () => this.system.homedir?.(),
      readSystemValue(() => os.homedir(), "/"),
    );
    const [diskResult, batteryResult, memoryResult] = await Promise.all([
      this.runProcess("/bin/df", ["-kP", homeDirectory]).catch(() => null),
      this.platform === "darwin"
        ? this.runProcess("/usr/bin/pmset", ["-g", "batt"]).catch(() => null)
        : null,
      this.platform === "darwin"
        ? this.runProcess("/usr/bin/memory_pressure", ["-Q"]).catch(() => null)
        : null,
    ]);
    const disk = diskResult ? parseDiskUsage(diskResult?.stdout ?? diskResult) : {
      diskPercent: null,
      diskFreeBytes: null,
    };
    const battery = batteryResult ? parseBatteryStatus(batteryResult?.stdout ?? batteryResult) : {
      batteryPercent: null,
      charging: null,
    };
    const pressurePercent = memoryResult
      ? parseMemoryPressure(memoryResult?.stdout ?? memoryResult)
      : null;
    const memoryPercent = pressurePercent ?? (totalMemory > 0
      ? Math.max(0, Math.min(100, Math.round(((totalMemory - freeMemory) / totalMemory) * 100)))
      : null);
    return {
      status: "ready",
      cpuPercent,
      memoryPercent,
      memoryUsedBytes: memoryPercent === null
        ? null
        : Math.round(totalMemory * memoryPercent / 100),
      memoryTotalBytes: Math.max(0, totalMemory),
      ...disk,
      ...battery,
      ipAddress: primaryIpv4(readSystemValue(() => this.system.networkInterfaces(), {})),
      uptimeSeconds: Math.max(0, Math.floor(Number(readSystemValue(() => this.system.uptime(), 0)) || 0)),
      updatedAt: this.now(),
      error: null,
    };
  }
}

export function parseSyncedLyrics(value) {
  const lines = [];
  for (const rawLine of String(value ?? "").split(/\r?\n/u)) {
    const matches = [...rawLine.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/gu)];
    if (matches.length === 0) continue;
    const text = multilineText(rawLine.replace(/\[[^\]]+\]/gu, ""), 120);
    if (!text) continue;
    for (const match of matches) {
      const fraction = String(match[3] ?? "0").padEnd(3, "0").slice(0, 3);
      const startMs = (Number(match[1]) * 60 + Number(match[2])) * 1_000 + Number(fraction);
      if (!Number.isSafeInteger(startMs) || startMs < 0 || startMs > MAX_TRACK_DURATION_SECONDS * 1_000) continue;
      lines.push({ startMs, text });
      if (lines.length >= 500) break;
    }
    if (lines.length >= 500) break;
  }
  return lines.sort((left, right) => left.startMs - right.startMs)
    .filter((line, index, all) => index === 0 || line.startMs !== all[index - 1].startMs);
}

export class LrcLibLyricsClient {
  constructor({ fetchJson = fetchBoundedJson } = {}) {
    this.fetchJson = fetchJson;
  }

  async find(track) {
    const title = compactText(track?.title, 120);
    const artist = compactText(track?.artist, 120);
    const album = compactText(track?.album, 120);
    const durationSeconds = Math.round(finiteNumber(
      Number(track?.durationMs) / 1_000,
      1,
      MAX_TRACK_DURATION_SECONDS,
    ));
    if (!title || !artist || !album || durationSeconds <= 0) {
      return { status: "not-found", lines: [] };
    }
    const url = new URL("https://lrclib.net/api/get");
    url.searchParams.set("track_name", title);
    url.searchParams.set("artist_name", artist);
    url.searchParams.set("album_name", album);
    url.searchParams.set("duration", String(durationSeconds));
    try {
      const result = await this.fetchJson(url, {
        timeoutMs: 8_000,
        maximumBytes: 256 * 1024,
      });
      if (result?.instrumental === true) return { status: "instrumental", lines: [] };
      const synced = parseSyncedLyrics(result?.syncedLyrics);
      if (synced.length) return { status: "synced", lines: synced };
      const plain = String(result?.plainLyrics ?? "").split(/\r?\n/u)
        .map((line) => multilineText(line, 120))
        .filter(Boolean)
        .slice(0, 100)
        .map((text, index) => ({ startMs: index, text }));
      return plain.length ? { status: "plain", lines: plain } : { status: "not-found", lines: [] };
    } catch (error) {
      if (/HTTP 404/u.test(error.message)) return { status: "not-found", lines: [] };
      throw error;
    }
  }
}
