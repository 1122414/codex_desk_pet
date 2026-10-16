import { execFile, spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { promisify } from "node:util";
import os from "node:os";
import sharp from "sharp";
import { fetchBoundedJson } from "./bounded-https-client.js";
import { buildMacBleHelper } from "./transports/macos-ble-device-manager.js";

const execFileAsync = promisify(execFile);
const PROCESS_TIMEOUT_MS = 5_000;
const MAX_PROCESS_OUTPUT_BYTES = 64 * 1024;
const MAX_TRACK_DURATION_SECONDS = 24 * 60 * 60;
const NETEASE_PAUSE_DEBOUNCE_MS = 3_000;
// Only used once when the Bridge attaches to a song that is already in progress.
// After that, lyrics follow a monotonic 1x clock instead of the bursty decoder cursor.
const NETEASE_INITIAL_READ_AHEAD_MS = 2_000;
const NETEASE_DECODER_BUFFER_MS = 3_000;
const NETEASE_CURSOR_SEEK_THRESHOLD_MS = 12_000;
const NETEASE_CONTROL_OVERRIDE_MS = 3_500;
const NETEASE_METADATA_RETRY_MS = 30_000;
const MEDIA_ACTIONS = new Set(["play", "pause", "play-pause", "next", "previous"]);
const NETEASE_BUNDLE_ID = "com.netease.163music";
const NETEASE_PROCESS_NAME = "NeteaseMusic";
const NETEASE_CACHE_XOR_BYTE = 0xa3;
const FFMPEG_PROBE_PATHS = ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe"];
const TIEZ_HISTORY_LIMIT = 10;
const TIEZ_TEXT_LIMIT = 16_000;
const TIEZ_THUMBNAIL_WIDTH = 176;
const TIEZ_THUMBNAIL_HEIGHT = 72;
const TIEZ_MAX_IMAGE_BYTES = 20 * 1024 * 1024;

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

async function defaultWriteClipboardImage(imagePath) {
  await execFileAsync("/usr/bin/osascript", [
    "-e", "on run argv",
    "-e", "set imageFile to POSIX file (item 1 of argv)",
    "-e", "set the clipboard to (read imageFile as «class PNGf»)",
    "-e", "end run",
    imagePath,
  ], {
    encoding: "utf8",
    timeout: PROCESS_TIMEOUT_MS,
    maxBuffer: MAX_PROCESS_OUTPUT_BYTES,
    windowsHide: true,
  });
}

async function defaultReadTiezHistory(databasePath) {
  const result = await execFileAsync("/usr/bin/sqlite3", [
    "-readonly",
    "-json",
    databasePath,
    `SELECT id, content_type AS contentType, content, timestamp
       FROM clipboard_history
      ORDER BY is_pinned DESC,
               CASE WHEN is_pinned = 1 THEN pinned_order ELSE 0 END ASC,
               timestamp DESC
      LIMIT ${TIEZ_HISTORY_LIMIT}`,
  ], {
    encoding: "utf8",
    timeout: PROCESS_TIMEOUT_MS,
    maxBuffer: 256 * 1024,
    windowsHide: true,
  });
  const text = String(result?.stdout ?? result).trim();
  if (!text) return [];
  const rows = JSON.parse(text);
  if (!Array.isArray(rows) || rows.length > TIEZ_HISTORY_LIMIT) {
    throw new Error("TieZ 剪贴板数据库返回了无效历史记录");
  }
  return rows;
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

function processExitedWithoutMatch(error) {
  return error?.code === 1 || error?.status === 1;
}

function lsofNumber(value) {
  const text = String(value ?? "");
  const number = text.startsWith("0t")
    ? Number(text.slice(2))
    : text.startsWith("0x")
      ? Number.parseInt(text.slice(2), 16)
      : Number(text);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function lsofFoundProcess(output) {
  return /^p\d+$/mu.test(String(output ?? ""));
}

function parseNeteaseOpenFileCandidates(output) {
  const candidates = [];
  let record = null;
  const finish = () => {
    if (record?.access !== "r" || !record.path) return;
    const match = basename(record.path).match(
      /^(\d{1,40})-_-_(\d{2,4})-_-_[A-Fa-f0-9]{16,128}\.uc!$/u,
    );
    if (!match) return;
    const offsetBytes = lsofNumber(record.offset);
    const sizeBytes = lsofNumber(record.size);
    const bitrateKbps = Number(match[2]);
    if (offsetBytes === null || sizeBytes === null || sizeBytes <= 0 ||
        !Number.isInteger(bitrateKbps) || bitrateKbps < 8 || bitrateKbps > 2_000) return;
    candidates.push({
      songId: match[1],
      bitrateKbps,
      offsetBytes,
      sizeBytes,
      cachePath: record.path,
    });
  };
  for (const line of String(output ?? "").split(/\r?\n/u)) {
    if (line.startsWith("f")) {
      finish();
      record = {};
    } else if (record && line.startsWith("a")) {
      record.access = line.slice(1);
    } else if (record && line.startsWith("o")) {
      record.offset = line.slice(1);
    } else if (record && line.startsWith("s")) {
      record.size = line.slice(1);
    } else if (record && line.startsWith("n")) {
      record.path = line.slice(1);
    }
  }
  finish();
  return candidates;
}

export function parseNeteaseOpenFiles(output) {
  const selected = parseNeteaseOpenFileCandidates(output)
    .sort((left, right) => right.offsetBytes - left.offsetBytes)[0];
  if (!selected) return null;
  const { cachePath: _cachePath, ...playback } = selected;
  return playback;
}

async function defaultProbeNeteasePosition(playback) {
  try {
    await access(playback.cachePath);
  } catch {
    return null;
  }
  let executable = null;
  for (const candidate of FFMPEG_PROBE_PATHS) {
    try {
      await access(candidate);
      executable = candidate;
      break;
    } catch {
      // ffprobe is optional; byte-ratio positioning remains the fallback.
    }
  }
  if (!executable) return null;
  return new Promise((resolve) => {
    let settled = false;
    let input = null;
    let remainder = "";
    let nearest = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input?.destroy();
      resolve(value);
    };
    const child = spawn(executable, [
      "-v", "error",
      "-f", "mov",
      "-select_streams", "a:0",
      "-show_entries", "packet=pts_time,pos",
      "-of", "csv=p=0",
      "pipe:0",
    ], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(null);
    }, PROCESS_TIMEOUT_MS);
    const parseLines = (lines) => {
      for (const line of lines) {
        const [ptsText, positionText] = line.split(",");
        const ptsMs = Math.round(Number(ptsText) * 1_000);
        const position = Number(positionText);
        if (!Number.isFinite(ptsMs) || !Number.isSafeInteger(position)) continue;
        const distance = Math.abs(position - playback.offsetBytes);
        if (!nearest || distance < nearest.distance) nearest = { ptsMs, distance };
      }
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      remainder += chunk;
      const lines = remainder.split("\n");
      remainder = lines.pop() ?? "";
      parseLines(lines);
    });
    child.once("error", () => finish(null));
    child.stdin.on("error", () => {});
    child.once("close", (code) => {
      parseLines([remainder]);
      finish(code === 0 && nearest ? nearest.ptsMs : null);
    });
    const decrypt = new Transform({
      transform(chunk, _encoding, callback) {
        for (let index = 0; index < chunk.length; index += 1) {
          chunk[index] ^= NETEASE_CACHE_XOR_BYTE;
        }
        callback(null, chunk);
      },
    });
    input = createReadStream(playback.cachePath);
    input.once("error", () => {
      child.kill("SIGTERM");
      finish(null);
    });
    input.pipe(decrypt).pipe(child.stdin);
  });
}

function normalizeNeteaseTrack(json, playback, previous, now, probedPositionMs = null) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const title = compactText(json.name, 120);
  const artists = Array.isArray(json.artists)
    ? json.artists.map((artist) => compactText(artist?.name, 80)).filter(Boolean)
    : [];
  const artist = compactText(artists.join(" / "), 120);
  const album = compactText(json.album?.name ?? json.album?.albumName, 120);
  const durationMs = Math.round(finiteNumber(json.duration, 1, MAX_TRACK_DURATION_SECONDS * 1_000));
  // Cloud and locally imported songs can legitimately omit artist and album
  // metadata while still exposing a stable song id, title, and duration.
  if (!title || durationMs <= 0) return null;
  const calculatedPosition = Number.isFinite(probedPositionMs)
    ? Math.round(probedPositionMs)
    : Math.round(playback.offsetBytes / playback.sizeBytes * durationMs);
  const positionMs = Math.max(0, Math.min(durationMs, calculatedPosition));
  const sameSample = previous?.songId === playback.songId;
  const offsetChanged = sameSample && previous.offsetBytes !== playback.offsetBytes;
  const lastProgressAt = !sameSample || offsetChanged
    ? now
    : previous.lastProgressAt ?? now;
  const status = now - lastProgressAt < NETEASE_PAUSE_DEBOUNCE_MS ? "playing" : "paused";
  return {
    status,
    title,
    artist,
    album,
    bundleId: NETEASE_BUNDLE_ID,
    sourceTrackId: playback.songId,
    durationMs,
    positionMs,
    playbackRate: status === "playing" ? 1 : 0,
    updatedAt: now,
    error: null,
  };
}

export class MacosNeteaseMediaProvider {
  constructor({
    platform = process.platform,
    homeDirectory = os.homedir(),
    runProcess = defaultRunProcess,
    probePosition = defaultProbeNeteasePosition,
    fetchJson = fetchBoundedJson,
    now = Date.now,
  } = {}) {
    this.platform = platform;
    this.homeDirectory = homeDirectory;
    this.runProcess = runProcess;
    this.probePosition = probePosition;
    this.fetchJson = fetchJson;
    this.now = now;
    this.previousPlayback = null;
    this.cachedTrack = null;
    this.metadataFailure = null;
    this.lastMedia = null;
    this.controlOverride = null;
    this.playbackClock = null;
    this.expectTrackStart = false;
    this.openFileOffsets = new Map();
    this.activeCachePath = null;
  }

  #selectPlayback(candidates) {
    if (candidates.length === 0) {
      this.openFileOffsets.clear();
      this.activeCachePath = null;
      return null;
    }
    const active = candidates.find(({ cachePath }) => cachePath === this.activeCachePath);
    const progressing = candidates.map((candidate) => ({
      candidate,
      delta: candidate.offsetBytes - (this.openFileOffsets.get(candidate.cachePath) ?? candidate.offsetBytes),
    })).filter(({ delta }) => delta > 0);
    let selected;
    if (progressing.length > 0) {
      selected = progressing.find(({ candidate }) => candidate.cachePath === this.activeCachePath)
        ?.candidate ?? progressing.sort((left, right) => right.delta - left.delta)[0].candidate;
    } else {
      selected = active ?? candidates.sort((left, right) => right.offsetBytes - left.offsetBytes)[0];
    }
    this.openFileOffsets = new Map(candidates.map((candidate) => [
      candidate.cachePath,
      candidate.offsetBytes,
    ]));
    this.activeCachePath = selected.cachePath;
    return selected;
  }

  noteControl(action) {
    const now = this.now();
    if (["play", "pause", "play-pause"].includes(action) && this.lastMedia?.title) {
      const status = action === "play"
        ? "playing"
        : action === "pause"
          ? "paused"
          : this.lastMedia.status === "playing" ? "paused" : "playing";
      if (this.playbackClock?.status === "playing") {
        this.playbackClock.positionMs = Math.min(
          this.lastMedia.durationMs,
          this.playbackClock.positionMs + Math.max(0, now - this.playbackClock.updatedAt),
        );
      }
      if (this.playbackClock) {
        this.playbackClock.updatedAt = now;
        this.playbackClock.status = status;
      }
      this.controlOverride = {
        songId: this.lastMedia.sourceTrackId,
        status,
        expiresAt: now + NETEASE_CONTROL_OVERRIDE_MS,
      };
      return;
    }
    if (action === "next" || action === "previous") {
      this.controlOverride = null;
      this.previousPlayback = null;
      this.cachedTrack = null;
      this.lastMedia = null;
      this.playbackClock = null;
      this.expectTrackStart = true;
    }
  }

  #stabilizePosition(media, { accurateInitialPosition = false } = {}) {
    const now = media.updatedAt;
    const cursorPositionMs = media.positionMs;
    const previous = this.playbackClock;
    const trackChanged = previous !== null && previous.songId !== media.sourceTrackId;
    let positionMs;
    if (previous === null || trackChanged) {
      positionMs = accurateInitialPosition
        ? Math.max(0, cursorPositionMs - NETEASE_DECODER_BUFFER_MS)
        : this.expectTrackStart || trackChanged
          ? 0
          : Math.max(0, cursorPositionMs - NETEASE_INITIAL_READ_AHEAD_MS);
    } else {
      const elapsedMs = Math.max(0, now - previous.updatedAt);
      const expectedAdvanceMs = previous.status === "playing" ? elapsedMs : 0;
      positionMs = previous.positionMs + expectedAdvanceMs;
      const cursorDeltaMs = cursorPositionMs - previous.cursorPositionMs;
      if (
        Math.abs(cursorDeltaMs - expectedAdvanceMs) > NETEASE_CURSOR_SEEK_THRESHOLD_MS &&
        Math.abs(cursorDeltaMs) > NETEASE_CURSOR_SEEK_THRESHOLD_MS
      ) {
        positionMs += cursorDeltaMs - expectedAdvanceMs;
      }
    }
    positionMs = Math.max(0, Math.min(media.durationMs, Math.round(positionMs)));
    this.playbackClock = {
      songId: media.sourceTrackId,
      cursorPositionMs,
      positionMs,
      status: media.status,
      updatedAt: now,
    };
    this.expectTrackStart = false;
    return { ...media, positionMs };
  }

  async current() {
    if (this.platform !== "darwin") return null;
    const cacheDirectory = join(
      this.homeDirectory,
      "Library", "Application Support", NETEASE_BUNDLE_ID,
      "Caches", "online_play_cache",
    );
    let playback;
    try {
      const result = await this.runProcess("/usr/sbin/lsof", [
        "-Ffason", "-o", "-a", "-c", NETEASE_PROCESS_NAME, "+d", cacheDirectory,
      ]);
      playback = this.#selectPlayback(parseNeteaseOpenFileCandidates(result?.stdout ?? result));
    } catch (error) {
      playback = this.#selectPlayback(parseNeteaseOpenFileCandidates(error?.stdout));
      if (!playback && !processExitedWithoutMatch(error)) throw error;
    }
    if (!playback) {
      if (!await this.#isRunning()) return null;
      this.previousPlayback = null;
      this.cachedTrack = null;
      return {
        status: "idle", title: "", artist: "", album: "", bundleId: NETEASE_BUNDLE_ID,
        durationMs: 0, positionMs: 0, playbackRate: 0,
        updatedAt: this.now(), error: null,
      };
    }
    let metadata;
    if (this.cachedTrack?.songId === playback.songId) {
      metadata = this.cachedTrack.metadata;
    } else {
      const databasePath = join(
        this.homeDirectory,
        "Library", "Application Support", NETEASE_BUNDLE_ID,
        "Documents", "storage", "sqlite_storage.sqlite3",
      );
      const query = `SELECT COALESCE(` +
        `(SELECT jsonStr FROM dbTrack WHERE id='${playback.songId}'),` +
        `(SELECT jsonStr FROM historyTracks WHERE id='${playback.songId}')` +
        `) AS jsonStr;`;
      const result = await this.runProcess("/usr/bin/sqlite3", ["-json", databasePath, query]);
      let rows;
      try {
        rows = JSON.parse(String(result?.stdout ?? result));
      } catch {
        throw new Error("网易云本地曲目信息格式无效");
      }
      try {
        metadata = JSON.parse(rows?.[0]?.jsonStr ?? "null");
      } catch {
        throw new Error("网易云本地曲目元数据无效");
      }
      // A playing cache file can exist before either local metadata table has
      // the song. Resolve that ID once, without retaining a missing result.
      if (metadata === null) {
        const now = this.now();
        if (this.metadataFailure?.songId === playback.songId &&
            now < this.metadataFailure.retryAt) {
          throw new Error("网易云当前曲目信息暂不可用，等待重试");
        }
        try {
          const url = new URL("https://music.163.com/api/song/detail/");
          url.searchParams.set("ids", `[${playback.songId}]`);
          const response = await this.fetchJson(url, {
            timeoutMs: 5_000, maximumBytes: 64 * 1024,
          });
          metadata = response?.code === 200 && Array.isArray(response.songs)
            ? response.songs.find((song) => String(song?.id) === playback.songId)
            : null;
          if (!normalizeNeteaseTrack(metadata, playback, null, now)) {
            throw new Error("缺少匹配的歌曲元数据");
          }
          this.metadataFailure = null;
        } catch {
          this.metadataFailure = {
            songId: playback.songId, retryAt: this.now() + NETEASE_METADATA_RETRY_MS,
          };
          throw new Error("网易云当前曲目信息暂不可用，等待重试");
        }
      }
    }
    const shouldProbePosition = this.playbackClock?.songId !== playback.songId;
    let probedPositionMs = null;
    if (shouldProbePosition) {
      try {
        probedPositionMs = await this.probePosition(playback);
      } catch {
        probedPositionMs = null;
      }
    }
    const media = normalizeNeteaseTrack(
      metadata,
      playback,
      this.previousPlayback,
      this.now(),
      probedPositionMs,
    );
    if (!media) throw new Error("网易云当前曲目信息不完整");
    this.cachedTrack = { songId: playback.songId, metadata };
    const lastProgressAt = this.previousPlayback?.songId !== playback.songId ||
        this.previousPlayback.offsetBytes !== playback.offsetBytes
      ? media.updatedAt
      : this.previousPlayback.lastProgressAt ?? media.updatedAt;
    this.previousPlayback = { ...playback, lastProgressAt };
    if (
      this.controlOverride?.songId === media.sourceTrackId &&
      media.updatedAt < this.controlOverride.expiresAt
    ) {
      media.status = this.controlOverride.status;
      media.playbackRate = media.status === "playing" ? 1 : 0;
    } else if (this.controlOverride) {
      this.controlOverride = null;
    }
    const stabilized = this.#stabilizePosition(media, {
      accurateInitialPosition: Number.isFinite(probedPositionMs),
    });
    this.lastMedia = stabilized;
    return stabilized;
  }

  async #isRunning() {
    try {
      const result = await this.runProcess("/usr/sbin/lsof", [
        "-Fpc", "-a", "-c", NETEASE_PROCESS_NAME, "-d", "cwd",
      ]);
      return lsofFoundProcess(result?.stdout ?? result);
    } catch (error) {
      if (processExitedWithoutMatch(error)) return lsofFoundProcess(error?.stdout);
      throw error;
    }
  }
}

export class MacosMediaProvider {
  constructor({
    platform = process.platform,
    buildHelper = buildMacBleHelper,
    runProcess = defaultRunProcess,
    now = Date.now,
    neteaseProvider,
  } = {}) {
    this.platform = platform;
    this.buildHelper = buildHelper;
    this.runProcess = runProcess;
    this.now = now;
    this.neteaseProvider = neteaseProvider ?? new MacosNeteaseMediaProvider({
      platform,
      runProcess,
      now,
    });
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
    const netease = await this.neteaseProvider.current();
    if (netease) return netease;
    const helper = await this.buildHelper();
    const result = await this.runProcess(helper, ["--media"]);
    return normalizeMediaOutput(result?.stdout ?? result, this.now());
  }

  async control(action) {
    if (this.platform !== "darwin") throw new Error("媒体控制只支持 macOS");
    if (!MEDIA_ACTIONS.has(action)) throw new TypeError("媒体控制动作无效");
    const desiredStatus = action === "play" ? "playing" : action === "pause" ? "paused" : null;
    if (desiredStatus !== null) {
      const current = await this.neteaseProvider.current();
      if (current?.title && current.status === desiredStatus) {
        this.neteaseProvider.noteControl?.(action);
        return {
          action,
          message: desiredStatus === "playing" ? "Mac 已在播放" : "Mac 已暂停",
        };
      }
    }
    const helper = await this.buildHelper();
    const result = await this.runProcess(helper, ["--media-command", action]);
    const value = parseHelperMessage(result?.stdout ?? result, "media-command");
    if (value.ok !== true || value.action !== action) throw new Error("Mac 没有确认媒体控制");
    this.neteaseProvider.noteControl?.(action);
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

export class MacosTiezClipboardProvider {
  constructor({
    platform = process.platform,
    dataRoot = join(os.homedir(), "Library", "Application Support", "com.tiez"),
    accessDatabase = access,
    readHistory = defaultReadTiezHistory,
    writeClipboard = defaultWriteClipboard,
    writeClipboardImage = defaultWriteClipboardImage,
    createThumbnail = async (imagePath) => {
      const { data, info } = await sharp(imagePath, {
        limitInputPixels: 40_000_000,
        sequentialRead: true,
      })
        .rotate()
        .resize(TIEZ_THUMBNAIL_WIDTH, TIEZ_THUMBNAIL_HEIGHT, { fit: "cover" })
        .jpeg({ quality: 58, chromaSubsampling: "4:2:0" })
        .toBuffer({ resolveWithObject: true });
      return { data, width: info.width, height: info.height };
    },
    fallback = new MacosClipboardProvider({ platform }),
    now = Date.now,
  } = {}) {
    if (
      typeof accessDatabase !== "function" ||
      typeof readHistory !== "function" ||
      typeof writeClipboard !== "function" ||
      typeof writeClipboardImage !== "function" ||
      typeof createThumbnail !== "function"
    ) {
      throw new TypeError("TieZ clipboard provider dependencies are invalid");
    }
    this.platform = platform;
    this.dataRoot = resolve(dataRoot);
    this.databasePath = join(this.dataRoot, "clipboard.db");
    this.attachmentsRoot = join(this.dataRoot, "attachments");
    this.accessDatabase = accessDatabase;
    this.readHistory = readHistory;
    this.writeClipboard = writeClipboard;
    this.writeClipboardImage = writeClipboardImage;
    this.createThumbnail = createThumbnail;
    this.fallback = fallback;
    this.now = now;
  }

  async current() {
    if (this.platform !== "darwin") return this.#fallbackCurrent();
    let rows;
    try {
      await this.accessDatabase(this.databasePath);
      rows = await this.readHistory(this.databasePath);
    } catch {
      return this.#fallbackCurrent();
    }

    const items = [];
    let sensitive = false;
    for (const row of rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const sourceId = Number(row.id);
      const capturedAt = Number(row.timestamp);
      if (!Number.isSafeInteger(sourceId) || sourceId < 1) continue;
      const common = {
        sourceId: `tiez:${sourceId}`,
        capturedAt: Number.isSafeInteger(capturedAt) && capturedAt >= 0
          ? capturedAt
          : this.now(),
      };
      if (row.contentType === "image") {
        const imagePath = this.#boundedAttachmentPath(row.content);
        if (!imagePath) continue;
        items.push({
          ...common,
          kind: "image",
          imagePath,
          preview: "TieZ 图片",
        });
      } else if (["text", "code", "url"].includes(row.contentType)) {
        const text = multilineText(row.content, TIEZ_TEXT_LIMIT);
        if (!text) continue;
        if (isSensitiveClipboardText(text)) {
          sensitive = true;
          continue;
        }
        items.push({
          ...common,
          kind: row.contentType === "url"
            ? "link"
            : row.contentType === "code" ? "code" : clipboardKind(text),
          text,
          preview: Array.from(text).slice(0, 180).join(""),
        });
      }
      if (items.length >= TIEZ_HISTORY_LIMIT) break;
    }
    return {
      status: "ready",
      source: "tiez",
      items,
      sensitive,
      updatedAt: items.reduce(
        (latest, item) => Math.max(latest, item.capturedAt),
        this.now(),
      ),
      error: null,
    };
  }

  async write(text) {
    if (this.platform !== "darwin") throw new Error("剪贴板只支持 macOS");
    const normalized = multilineText(text, TIEZ_TEXT_LIMIT);
    if (!normalized || isSensitiveClipboardText(normalized)) {
      throw new Error("剪贴板内容无效或包含敏感信息");
    }
    await this.writeClipboard(normalized);
    return { message: "已复制回 Mac" };
  }

  async writeImage(imagePath) {
    if (this.platform !== "darwin") throw new Error("剪贴板只支持 macOS");
    const safePath = await this.#validateAttachment(imagePath);
    await this.writeClipboardImage(safePath);
    return { message: "图片已复制回 Mac" };
  }

  async thumbnail(imagePath) {
    const safePath = await this.#validateAttachment(imagePath);
    const thumbnail = await this.createThumbnail(safePath);
    if (
      !Buffer.isBuffer(thumbnail?.data) ||
      thumbnail.data.length < 4 ||
      thumbnail.data.length > 24 * 1024 ||
      thumbnail.width !== TIEZ_THUMBNAIL_WIDTH ||
      thumbnail.height !== TIEZ_THUMBNAIL_HEIGHT ||
      thumbnail.data[0] !== 0xff || thumbnail.data[1] !== 0xd8 ||
      thumbnail.data.at(-2) !== 0xff || thumbnail.data.at(-1) !== 0xd9
    ) {
      throw new Error("TieZ 图片缩略图无效或过大");
    }
    return thumbnail;
  }

  async #fallbackCurrent() {
    const current = await this.fallback.current();
    return { ...current, source: "system" };
  }

  #boundedAttachmentPath(value) {
    if (typeof value !== "string" || value.length > 1_024) return null;
    const candidate = resolve(value);
    return candidate.startsWith(`${this.attachmentsRoot}${sep}`) &&
      /\.png$/iu.test(candidate)
      ? candidate
      : null;
  }

  async #validateAttachment(value) {
    const bounded = this.#boundedAttachmentPath(value);
    if (!bounded) throw new Error("TieZ 图片路径无效");
    const [actualRoot, actualPath] = await Promise.all([
      realpath(this.attachmentsRoot),
      realpath(bounded),
    ]);
    if (!actualPath.startsWith(`${actualRoot}${sep}`)) {
      throw new Error("TieZ 图片超出附件目录");
    }
    const info = await stat(actualPath);
    if (!info.isFile() || info.size < 1 || info.size > TIEZ_MAX_IMAGE_BYTES) {
      throw new Error("TieZ 图片文件无效或过大");
    }
    return actualPath;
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
    const sourceTrackId = compactText(track?.sourceTrackId, 40);
    const neteaseTrack = track?.bundleId === NETEASE_BUNDLE_ID &&
      /^\d{1,40}$/u.test(sourceTrackId);
    if (neteaseTrack) {
      const netease = await this.#findNetease(sourceTrackId).catch(() => null);
      if (netease && netease.status !== "not-found") return netease;
    }
    const lrcLib = await this.#findLrcLib({ title, artist, album, durationSeconds });
    return lrcLib ?? { status: "not-found", lines: [] };
  }

  async #findNetease(sourceTrackId) {
    const url = new URL("https://music.163.com/api/song/lyric");
    url.searchParams.set("id", sourceTrackId);
    url.searchParams.set("lv", "1");
    url.searchParams.set("kv", "1");
    url.searchParams.set("tv", "-1");
    const result = await this.fetchJson(url, {
      timeoutMs: 8_000,
      maximumBytes: 256 * 1024,
    });
    if (result?.nolyric === true) return { status: "instrumental", lines: [] };
    const synced = parseSyncedLyrics(result?.lrc?.lyric);
    return synced.length
      ? { status: "synced", lines: synced }
      : { status: "not-found", lines: [] };
  }

  async #findLrcLib({ title, artist, album, durationSeconds }) {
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
      if (plain.length) return { status: "plain", lines: plain };
      return { status: "not-found", lines: [] };
    } catch (error) {
      if (/HTTP 404/u.test(error.message)) return { status: "not-found", lines: [] };
      throw error;
    }
  }
}
