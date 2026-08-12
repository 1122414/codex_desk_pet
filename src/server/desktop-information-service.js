import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  LrcLibLyricsClient,
  MacosClipboardProvider,
  MacosMediaProvider,
  MacosSystemStatusProvider,
  clipboardKind,
} from "./macos-desktop-information.js";

const REFRESH_INTERVAL_MS = 3_000;
const MAX_CLIPBOARD_ITEMS = 4;
const MAX_LYRICS_CACHE = 32;

function boundedError(error) {
  return Array.from(String(error?.message ?? "读取失败").replace(/\s+/gu, " ").trim())
    .slice(0, 240)
    .join("");
}

function clipboardId(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function mediaSignature(media) {
  return [media.sourceTrackId, media.title, media.artist, media.album, media.durationMs].join("\u0000");
}

function lyricWindow(result, positionMs) {
  if (!result || !Array.isArray(result.lines) || result.lines.length === 0) return [];
  if (result.status === "plain") {
    return result.lines.slice(0, 5).map((line, index) => ({ ...line, active: index === 0 }));
  }
  let active = 0;
  for (let index = 0; index < result.lines.length; index += 1) {
    if (result.lines[index].startMs > positionMs) break;
    active = index;
  }
  const start = Math.max(0, Math.min(active - 2, result.lines.length - 5));
  return result.lines.slice(start, start + 5).map((line, index) => ({
    ...line,
    active: start + index === active,
  }));
}

export class DesktopInformationService extends EventEmitter {
  constructor({
    store,
    mediaProvider = new MacosMediaProvider(),
    clipboardProvider = new MacosClipboardProvider(),
    systemStatusProvider = new MacosSystemStatusProvider(),
    lyricsClient = new LrcLibLyricsClient(),
    refreshIntervalMs = REFRESH_INTERVAL_MS,
    now = Date.now,
  } = {}) {
    super();
    if (!store || typeof now !== "function") {
      throw new TypeError("DesktopInformationService requires a store and clock");
    }
    this.store = store;
    this.mediaProvider = mediaProvider;
    this.clipboardProvider = clipboardProvider;
    this.systemStatusProvider = systemStatusProvider;
    this.lyricsClient = lyricsClient;
    this.refreshIntervalMs = refreshIntervalMs;
    this.now = now;
    this.timer = null;
    this.refreshPromise = null;
    this.clipboardItems = [];
    this.lyricsCache = new Map();
  }

  get available() {
    return this.timer !== null;
  }

  async start() {
    await this.refresh();
    this.timer = setInterval(() => {
      void this.refresh().catch((error) => this.emit("diagnostic", boundedError(error)));
    }, this.refreshIntervalMs);
    this.timer.unref?.();
  }

  async refresh() {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.#refresh().finally(() => { this.refreshPromise = null; });
    return this.refreshPromise;
  }

  async #refresh() {
    const [mediaResult, clipboardResult, macStatusResult] = await Promise.allSettled([
      this.mediaProvider.current(),
      this.clipboardProvider.current(),
      this.systemStatusProvider.current(),
    ]);
    const media = mediaResult.status === "fulfilled"
      ? await this.#withLyrics(mediaResult.value)
      : this.#failedMedia(mediaResult.reason);
    const clipboard = clipboardResult.status === "fulfilled"
      ? this.#rememberClipboard(clipboardResult.value)
      : this.#failedClipboard(clipboardResult.reason);
    const macStatus = macStatusResult.status === "fulfilled"
      ? macStatusResult.value
      : this.#failedMacStatus(macStatusResult.reason);
    this.store.setAssistant({ media, clipboard, macStatus });
    return { media, clipboard, macStatus };
  }

  async #withLyrics(media) {
    if (!media.title || !["playing", "paused"].includes(media.status)) {
      return { ...media, lyricsStatus: "idle", lyricLines: [] };
    }
    const signature = mediaSignature(media);
    let lyrics = this.lyricsCache.get(signature);
    if (!lyrics) {
      try {
        lyrics = await this.lyricsClient.find(media);
      } catch (error) {
        this.emit("diagnostic", `歌词同步失败：${boundedError(error)}`);
        lyrics = { status: "failed", lines: [] };
      }
      this.lyricsCache.delete(signature);
      this.lyricsCache.set(signature, lyrics);
      while (this.lyricsCache.size > MAX_LYRICS_CACHE) {
        this.lyricsCache.delete(this.lyricsCache.keys().next().value);
      }
    }
    return {
      ...media,
      lyricsStatus: lyrics.status,
      lyricLines: lyricWindow(lyrics, media.positionMs),
    };
  }

  #rememberClipboard(clipboard) {
    if (clipboard.status === "ready" && clipboard.text) {
      const id = clipboardId(clipboard.text);
      this.clipboardItems = this.clipboardItems.filter((item) => item.id !== id);
      this.clipboardItems.unshift({
        id,
        text: clipboard.text,
        preview: Array.from(clipboard.text).slice(0, 180).join(""),
        kind: clipboardKind(clipboard.text),
        capturedAt: clipboard.updatedAt,
      });
      this.clipboardItems = this.clipboardItems.slice(0, MAX_CLIPBOARD_ITEMS);
    }
    return {
      status: clipboard.status,
      items: this.clipboardItems.map(({ text: _text, ...item }) => item),
      sensitiveHidden: clipboard.sensitive === true,
      updatedAt: clipboard.updatedAt,
      error: clipboard.error,
    };
  }

  async copyClipboard(id) {
    if (typeof id !== "string" || !/^[a-f0-9]{16}$/u.test(id)) {
      throw new TypeError("剪贴板项目编号无效");
    }
    const item = this.clipboardItems.find((candidate) => candidate.id === id);
    if (!item) throw new Error("剪贴板项目已过期");
    return this.clipboardProvider.write(item.text);
  }

  async mediaControl(action) {
    const result = await this.mediaProvider.control(action);
    setTimeout(() => void this.refresh().catch(() => {}), 250).unref?.();
    return result;
  }

  #failedMedia(error) {
    return {
      status: "failed", title: "", artist: "", album: "", bundleId: "",
      durationMs: 0, positionMs: 0, playbackRate: 0,
      lyricsStatus: "idle", lyricLines: [], updatedAt: this.now(), error: boundedError(error),
    };
  }

  #failedClipboard(error) {
    return {
      status: "failed",
      items: this.clipboardItems.map(({ text: _text, ...item }) => item),
      sensitiveHidden: false,
      updatedAt: this.now(),
      error: boundedError(error),
    };
  }

  #failedMacStatus(error) {
    return {
      status: "failed", cpuPercent: null, memoryPercent: null,
      memoryUsedBytes: null, memoryTotalBytes: null, diskPercent: null,
      diskFreeBytes: null, batteryPercent: null, charging: null,
      ipAddress: "", uptimeSeconds: 0, updatedAt: this.now(), error: boundedError(error),
    };
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
