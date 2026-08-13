import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  LrcLibLyricsClient,
  MacosClipboardProvider,
  MacosTiezClipboardProvider,
  MacosMediaProvider,
  MacosSystemStatusProvider,
  clipboardKind,
} from "./macos-desktop-information.js";

const REFRESH_INTERVAL_MS = 3_000;
const MEDIA_REFRESH_INTERVAL_MS = 750;
const MAX_CLIPBOARD_ITEMS = 10;
const MAX_LYRICS_CACHE = 32;

function boundedError(error) {
  return Array.from(String(error?.message ?? "读取失败").replace(/\s+/gu, " ").trim())
    .slice(0, 240)
    .join("");
}

function clipboardId(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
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
    clipboardProvider = new MacosTiezClipboardProvider({
      fallback: new MacosClipboardProvider(),
    }),
    systemStatusProvider = new MacosSystemStatusProvider(),
    lyricsClient = new LrcLibLyricsClient(),
    refreshIntervalMs = REFRESH_INTERVAL_MS,
    mediaRefreshIntervalMs = MEDIA_REFRESH_INTERVAL_MS,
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
    this.mediaRefreshIntervalMs = mediaRefreshIntervalMs;
    this.now = now;
    this.timer = null;
    this.mediaTimer = null;
    this.refreshPromise = null;
    this.desktopRefreshPromise = null;
    this.mediaRefreshPromise = null;
    this.clipboardItems = [];
    this.clipboardSource = "system";
    this.clipboardThumbnailCache = new Map();
    this.lyricsCache = new Map();
  }

  get available() {
    return this.timer !== null && this.mediaTimer !== null;
  }

  async start() {
    await this.refresh();
    this.timer = setInterval(() => {
      void this.#refreshDesktop().catch((error) => this.emit("diagnostic", boundedError(error)));
    }, this.refreshIntervalMs);
    this.timer.unref?.();
    this.mediaTimer = setInterval(() => {
      void this.refreshMedia().catch((error) => this.emit("diagnostic", boundedError(error)));
    }, this.mediaRefreshIntervalMs);
    this.mediaTimer.unref?.();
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

  async refreshMedia() {
    if (this.mediaRefreshPromise) return this.mediaRefreshPromise;
    this.mediaRefreshPromise = this.#readMedia()
      .finally(() => { this.mediaRefreshPromise = null; });
    return this.mediaRefreshPromise;
  }

  async #readMedia() {
    let media;
    try {
      media = await this.#withLyrics(await this.mediaProvider.current());
    } catch (error) {
      media = this.#failedMedia(error);
    }
    this.store.setAssistant({ media });
    return media;
  }

  async #refreshDesktop() {
    if (this.desktopRefreshPromise) return this.desktopRefreshPromise;
    this.desktopRefreshPromise = this.#readDesktop()
      .finally(() => { this.desktopRefreshPromise = null; });
    return this.desktopRefreshPromise;
  }

  async #readDesktop() {
    const [clipboardResult, macStatusResult] = await Promise.allSettled([
      this.clipboardProvider.current(),
      this.systemStatusProvider.current(),
    ]);
    const clipboard = clipboardResult.status === "fulfilled"
      ? this.#rememberClipboard(clipboardResult.value)
      : this.#failedClipboard(clipboardResult.reason);
    const macStatus = macStatusResult.status === "fulfilled"
      ? macStatusResult.value
      : this.#failedMacStatus(macStatusResult.reason);
    this.store.setAssistant({ clipboard, macStatus });
    return { clipboard, macStatus };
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
    if (clipboard.status === "ready" && Array.isArray(clipboard.items)) {
      const items = [];
      const ids = new Set();
      for (const candidate of clipboard.items) {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
        const kind = ["text", "link", "code", "image"].includes(candidate.kind)
          ? candidate.kind
          : "text";
        const text = typeof candidate.text === "string" ? candidate.text : "";
        const imagePath = typeof candidate.imagePath === "string" ? candidate.imagePath : "";
        if ((kind === "image" && !imagePath) || (kind !== "image" && !text)) continue;
        const identity = typeof candidate.sourceId === "string" && candidate.sourceId
          ? candidate.sourceId
          : `${kind}\u0000${kind === "image" ? imagePath : text}`;
        const id = clipboardId(identity);
        if (ids.has(id)) continue;
        ids.add(id);
        const preview = typeof candidate.preview === "string" ? candidate.preview : text;
        items.push({
          id,
          ...(kind === "image" ? { imagePath } : { text }),
          preview: kind === "image"
            ? "TieZ 图片"
            : Array.from(preview).slice(0, 180).join(""),
          kind,
          capturedAt: candidate.capturedAt ?? clipboard.updatedAt,
        });
        if (items.length >= MAX_CLIPBOARD_ITEMS) break;
      }
      this.clipboardItems = items;
      this.clipboardSource = clipboard.source === "tiez" ? "tiez" : "system";
    } else if (clipboard.status === "ready" && clipboard.text) {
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
      this.clipboardSource = clipboard.source === "tiez" ? "tiez" : "system";
    }
    return {
      status: clipboard.status,
      source: this.clipboardSource,
      items: this.clipboardItems.map(({ text: _text, imagePath: _imagePath, ...item }) => item),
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
    if (item.kind === "image") {
      if (typeof this.clipboardProvider.writeImage !== "function") {
        throw new Error("当前剪贴板服务不支持图片");
      }
      return this.clipboardProvider.writeImage(item.imagePath);
    }
    return this.clipboardProvider.write(item.text);
  }

  async clipboardThumbnail(id) {
    if (typeof id !== "string" || !/^[a-f0-9]{16}$/u.test(id)) {
      throw new TypeError("剪贴板项目编号无效");
    }
    const item = this.clipboardItems.find((candidate) => candidate.id === id);
    if (!item || item.kind !== "image" || !item.imagePath) {
      throw new Error("剪贴板图片已过期");
    }
    if (typeof this.clipboardProvider.thumbnail !== "function") {
      throw new Error("当前剪贴板服务不支持图片缩略图");
    }
    const cached = this.clipboardThumbnailCache.get(id);
    if (cached) return { ...cached, data: Buffer.from(cached.data) };
    const thumbnail = await this.clipboardProvider.thumbnail(item.imagePath);
    const value = {
      clipboardId: id,
      data: Buffer.from(thumbnail.data),
      width: thumbnail.width,
      height: thumbnail.height,
      sha256: createHash("sha256").update(thumbnail.data).digest("hex"),
    };
    this.clipboardThumbnailCache.delete(id);
    this.clipboardThumbnailCache.set(id, value);
    while (this.clipboardThumbnailCache.size > MAX_CLIPBOARD_ITEMS * 2) {
      this.clipboardThumbnailCache.delete(this.clipboardThumbnailCache.keys().next().value);
    }
    return { ...value, data: Buffer.from(value.data) };
  }

  async mediaControl(action) {
    const result = await this.mediaProvider.control(action);
    setTimeout(() => void this.refreshMedia().catch(() => {}), 250).unref?.();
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
      source: this.clipboardSource,
      items: this.clipboardItems.map(({ text: _text, imagePath: _imagePath, ...item }) => item),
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
    if (this.mediaTimer) clearInterval(this.mediaTimer);
    this.timer = null;
    this.mediaTimer = null;
  }
}
