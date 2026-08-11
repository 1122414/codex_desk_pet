import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  fetchBoundedHttps,
  fetchBoundedJson,
} from "./bounded-https-client.js";

const REFRESH_INTERVAL_MS = 15 * 60 * 1_000;
const WEATHER_STALE_AFTER_MS = 6 * 60 * 60 * 1_000;
const NEWS_STALE_AFTER_MS = 24 * 60 * 60 * 1_000;
const QUOTA_RESET_VISIBLE_MS = 24 * 60 * 60 * 1_000;
const MAX_FEED_BYTES = 1024 * 1024;
const AI_RADAR_CATEGORIES = Object.freeze(["model", "agent", "coding"]);
const AI_TITLE_PATTERNS = Object.freeze({
  "model-openai": /^(introducing|announcing|launching|gpt-|openai (?:gpt|o\d)|o\d)|\b(new models?|model release|models? (?:is|are) (?:now )?available)\b/i,
  "model-deepmind": /^(introducing|announcing|we.re launching|gemini|gemma|veo|imagen|lyria)|\b(new models?|model release)\b/i,
  "model-huggingface": /^(introducing|announcing)|\b(open weights?|open source|new model|model release)\b/i,
  "agent-openai": /\b(agent|agentic|multi-agent|orchestration|computer use|tool use|responses api|mcp)\b/i,
  "agent-deepmind": /\b(agent|agentic|multi-agent|orchestration|computer use|tool use|mcp)\b/i,
});
const CODING_RELEASE_NAMES = Object.freeze({
  "coding-codex": "Codex",
  "coding-claude-code": "Claude Code",
  "coding-gemini-cli": "Gemini CLI",
});
const PRERELEASE_PATTERN = /(?:^|[.\s_-])(alpha|beta|rc|nightly|dev|canary|preview)(?:[.\s_-]|$)/i;

function boundedText(value, maximum) {
  return typeof value === "string"
    ? value.replace(/\s+/g, " ").trim().slice(0, maximum)
    : "";
}

function finiteNumber(value, minimum, maximum) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum && number <= maximum ? number : null;
}

export function weatherCondition(code) {
  if (code === 0) return "晴";
  if ([1, 2].includes(code)) return "多云";
  if (code === 3) return "阴";
  if ([45, 48].includes(code)) return "有雾";
  if ([51, 53, 55, 56, 57].includes(code)) return "毛毛雨";
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return "下雨";
  if ([71, 73, 75, 77, 85, 86].includes(code)) return "下雪";
  if ([95, 96, 99].includes(code)) return "雷雨";
  return "天气未知";
}

export function airQualityLabel(aqi) {
  if (aqi === null) return "--";
  if (aqi <= 50) return "优";
  if (aqi <= 100) return "良";
  if (aqi <= 150) return "轻度";
  if (aqi <= 200) return "中度";
  if (aqi <= 300) return "重度";
  return "严重";
}

function weatherUrl(settings) {
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(settings.latitude));
  url.searchParams.set("longitude", String(settings.longitude));
  url.searchParams.set(
    "current",
    "temperature_2m,weather_code,precipitation_probability",
  );
  url.searchParams.set(
    "hourly",
    "temperature_2m,weather_code,precipitation_probability",
  );
  url.searchParams.set("daily", "temperature_2m_max,temperature_2m_min");
  url.searchParams.set("forecast_days", "2");
  url.searchParams.set("timezone", "auto");
  return url;
}

function airQualityUrl(settings) {
  const url = new URL("https://air-quality-api.open-meteo.com/v1/air-quality");
  url.searchParams.set("latitude", String(settings.latitude));
  url.searchParams.set("longitude", String(settings.longitude));
  url.searchParams.set("current", "us_aqi");
  url.searchParams.set("timezone", "auto");
  return url;
}

export class OpenMeteoClient {
  constructor({ fetchJson = fetchBoundedJson } = {}) {
    this.fetchJson = fetchJson;
  }

  async current(settings) {
    const [forecast, airResult] = await Promise.all([
      this.fetchJson(weatherUrl(settings), { maximumBytes: 96 * 1024 }),
      this.fetchJson(airQualityUrl(settings), { maximumBytes: 32 * 1024 })
        .catch(() => null),
    ]);
    const temperatureC = finiteNumber(forecast?.current?.temperature_2m, -100, 100);
    const weatherCode = finiteNumber(forecast?.current?.weather_code, 0, 999);
    const minimumC = finiteNumber(forecast?.daily?.temperature_2m_min?.[0], -100, 100);
    const maximumC = finiteNumber(forecast?.daily?.temperature_2m_max?.[0], -100, 100);
    if ([temperatureC, weatherCode, minimumC, maximumC].includes(null)) {
      throw new Error("天气响应缺少必要字段");
    }
    const times = Array.isArray(forecast?.hourly?.time) ? forecast.hourly.time : [];
    const temperatures = Array.isArray(forecast?.hourly?.temperature_2m)
      ? forecast.hourly.temperature_2m
      : [];
    const codes = Array.isArray(forecast?.hourly?.weather_code)
      ? forecast.hourly.weather_code
      : [];
    const currentTime = boundedText(forecast?.current?.time, 32);
    let firstIndex = times.findIndex((time) => String(time) >= currentTime);
    if (firstIndex < 0) firstIndex = 0;
    const hourly = [];
    for (let index = firstIndex; index < times.length && hourly.length < 4; index += 3) {
      const temperature = finiteNumber(temperatures[index], -100, 100);
      const code = finiteNumber(codes[index], 0, 999);
      const time = boundedText(times[index], 32);
      if (temperature === null || code === null || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(time)) continue;
      hourly.push({
        time: time.slice(11, 16),
        temperatureC: Math.round(temperature),
        weatherCode: Math.round(code),
      });
    }
    const aqi = finiteNumber(airResult?.current?.us_aqi, 0, 1_000);
    const precipitation = finiteNumber(
      forecast?.current?.precipitation_probability,
      0,
      100,
    );
    return {
      locationLabel: settings.locationLabel,
      temperatureC: Math.round(temperatureC),
      weatherCode: Math.round(weatherCode),
      condition: weatherCondition(Math.round(weatherCode)),
      minimumC: Math.round(minimumC),
      maximumC: Math.round(maximumC),
      precipitationProbability: precipitation === null ? null : Math.round(precipitation),
      airQualityIndex: aqi === null ? null : Math.round(aqi),
      airQuality: airQualityLabel(aqi),
      hourly,
    };
  }
}

function decodeXmlText(value) {
  const source = String(value ?? "")
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/i, "$1")
    .replace(/<[^>]*>/g, " ");
  return source.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity) => {
    const normalized = entity.toLowerCase();
    if (normalized === "amp") return "&";
    if (normalized === "lt") return "<";
    if (normalized === "gt") return ">";
    if (normalized === "quot") return '"';
    if (normalized === "apos") return "'";
    const codePoint = normalized.startsWith("#x")
      ? Number.parseInt(normalized.slice(2), 16)
      : Number.parseInt(normalized.slice(1), 10);
    return Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : match;
  });
}

function tagValue(block, names) {
  for (const name of names) {
    const match = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, "i"));
    if (match) return match[1];
  }
  return "";
}

function itemLink(block) {
  const atom = block.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*>/i)?.[1];
  const rss = decodeXmlText(tagValue(block, ["link"]));
  const raw = decodeXmlText(atom || rss);
  try {
    const url = new URL(raw);
    if (!["https:", "http:"].includes(url.protocol)) return "";
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.toString().slice(0, 2_048);
  } catch {
    return "";
  }
}

export function parseFeed(xml, { sourceId, sourceLabel }) {
  const text = Buffer.isBuffer(xml) ? xml.toString("utf8") : String(xml ?? "");
  if (text.length > MAX_FEED_BYTES || !/<(?:rss|feed|rdf:RDF)\b/i.test(text)) {
    throw new Error("订阅源不是受支持的 RSS 或 Atom 文档");
  }
  const blocks = [
    ...text.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi),
    ...text.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi),
  ].slice(0, 40);
  const items = [];
  for (const match of blocks) {
    const block = match[1];
    const title = boundedText(decodeXmlText(tagValue(block, ["title"])), 120);
    if (!title) continue;
    const link = itemLink(block);
    const dateText = boundedText(
      decodeXmlText(tagValue(block, ["pubDate", "published", "updated", "dc:date"])),
      80,
    );
    const parsedDate = Date.parse(dateText);
    items.push({
      id: createHash("sha256")
        .update(`${sourceId}\n${link || title}`)
        .digest("hex")
        .slice(0, 24),
      title,
      source: boundedText(sourceLabel, 48),
      category: AI_RADAR_CATEGORIES.includes(sourceId.split("-")[0])
        ? sourceId.split("-")[0]
        : "general",
      publishedAt: Number.isFinite(parsedDate) ? parsedDate : null,
      link,
    });
    if (items.length >= 20) break;
  }
  if (items.length === 0) throw new Error("订阅源没有可用条目");
  return items;
}

export class FeedClient {
  constructor({ fetchText = fetchBoundedHttps } = {}) {
    this.fetchText = fetchText;
  }

  async latest(feeds) {
    const responses = new Map();
    const results = await Promise.allSettled(feeds.map(async (feed) => {
      if (!responses.has(feed.url)) {
        responses.set(feed.url, this.fetchText(feed.url, { maximumBytes: MAX_FEED_BYTES }));
      }
      const response = await responses.get(feed.url);
      if (response.contentType.includes("text/html")) {
        throw new Error("订阅源返回了 HTML 页面");
      }
      const items = parseFeed(response.body, {
        sourceId: feed.id,
        sourceLabel: feed.label,
      });
      const pattern = AI_TITLE_PATTERNS[feed.id];
      const releaseName = CODING_RELEASE_NAMES[feed.id];
      return items
        .filter((item) => !pattern || pattern.test(item.title))
        .filter((item) => !releaseName || !PRERELEASE_PATTERN.test(item.title))
        .map((item) => releaseName ? {
          ...item,
          title: `${releaseName} 发布 ${item.title.replace(/^release\s+/i, "")}`,
        } : item);
    }));
    const items = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
    if (items.length === 0) throw new Error("所有 AI 雷达来源均不可用");
    const seen = new Set();
    const unique = items
      .sort((left, right) => (right.publishedAt ?? 0) - (left.publishedAt ?? 0))
      .filter((item) => {
        const key = item.title.toLocaleLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    const radarCategories = new Set(
      unique.map((item) => item.category).filter((category) => AI_RADAR_CATEGORIES.includes(category)),
    );
    const selected = [];
    const deferred = [];
    const sourceCounts = new Map();
    if (radarCategories.size > 0) {
      for (const category of AI_RADAR_CATEGORIES) {
        const item = unique.find((candidate) => candidate.category === category);
        if (!item) continue;
        selected.push(item);
        sourceCounts.set(item.source || "AI 动态", 1);
      }
    }
    for (const item of unique) {
      const source = item.source || "AI 动态";
      if (selected.some((candidate) => candidate.id === item.id)) continue;
      if (!sourceCounts.has(source)) {
        selected.push(item);
        sourceCounts.set(source, 1);
      } else {
        deferred.push(item);
      }
      if (selected.length >= 6) return selected;
    }
    for (const item of deferred) {
      const source = item.source || "AI 动态";
      const count = sourceCounts.get(source) ?? 0;
      if (count >= 2) continue;
      selected.push(item);
      sourceCounts.set(source, count + 1);
      if (selected.length >= 6) break;
    }
    return selected;
  }
}

function epochMilliseconds(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return number < 10_000_000_000 ? number * 1_000 : number;
}

export function quotaResetNewsItem(previous, current, now = Date.now()) {
  if (!previous?.available || !current?.available) return null;
  const previousUsed = Number(previous.usedPercent);
  const currentUsed = Number(current.usedPercent);
  if (!Number.isFinite(previousUsed) || !Number.isFinite(currentUsed)) return null;
  const previousReset = epochMilliseconds(previous.resetsAt);
  const currentReset = epochMilliseconds(current.resetsAt);
  const usageReset = previousUsed >= 10 && currentUsed <= 5 && previousUsed - currentUsed >= 10;
  const windowMoved = currentReset > previousReset + 60 * 60 * 1_000;
  if (!usageReset || !windowMoved) return null;
  const early = previousReset > now + 30 * 60 * 1_000;
  return {
    id: createHash("sha256")
      .update(`quota-reset\n${current.resetsAt}\n${now}`)
      .digest("hex")
      .slice(0, 24),
    title: early ? "Tibo 重置了 Codex 额度" : "Codex 周额度已重置",
    source: "额度 · Codex",
    category: "quota",
    publishedAt: now,
    link: "",
  };
}

function disabledWeather() {
  return {
    enabled: false,
    status: "disabled",
    locationLabel: "",
    temperatureC: null,
    weatherCode: null,
    condition: "",
    minimumC: null,
    maximumC: null,
    precipitationProbability: null,
    airQualityIndex: null,
    airQuality: "",
    hourly: [],
    updatedAt: null,
    error: null,
  };
}

function disabledNews() {
  return {
    enabled: false,
    status: "disabled",
    items: [],
    updatedAt: null,
    error: null,
  };
}

export class HomeInformationService extends EventEmitter {
  constructor({
    settings,
    store,
    weatherClient = new OpenMeteoClient(),
    feedClient = new FeedClient(),
    locationProvider = null,
    now = () => Date.now(),
    refreshIntervalMs = REFRESH_INTERVAL_MS,
  }) {
    super();
    this.settings = settings;
    this.store = store;
    this.weatherClient = weatherClient;
    this.feedClient = feedClient;
    this.locationProvider = locationProvider;
    this.now = now;
    this.refreshIntervalMs = refreshIntervalMs;
    this.timer = null;
    this.refreshPromise = null;
    this.lastWeather = null;
    this.lastNews = null;
    this.previousQuota = null;
    this.quotaResetItem = null;
    this.onStoreChange = (snapshot, reason) => {
      if (reason !== "rate-limits") return;
      this.#observeQuota(snapshot?.quota);
    };
  }

  async start() {
    this.store.on?.("change", this.onStoreChange);
    await this.refreshSettings();
    this.timer = setInterval(() => {
      void this.refresh().catch((error) => this.emit("diagnostic", error.message));
    }, this.refreshIntervalMs);
    this.timer.unref?.();
  }

  async refreshSettings() {
    const assistant = (await this.settings.load()).assistant;
    const available = assistant.weather.enabled || assistant.news.enabled;
    this.store.setRuntimeCapabilities(
      { deskAssistant: available },
      { source: "home-information" },
    );
    return this.refresh(assistant);
  }

  async refresh(assistantSettings = null) {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.#refresh(assistantSettings).finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  async #refresh(assistantSettings) {
    const assistant = assistantSettings ?? (await this.settings.load()).assistant;
    const [weather, news] = await Promise.all([
      this.#weatherState(assistant.weather),
      this.#newsState(assistant.news),
    ]);
    this.store.setAssistant({ weather, news });
    return { weather, news };
  }

  async #weatherState(settings) {
    if (!settings.enabled) {
      this.lastWeather = null;
      return disabledWeather();
    }
    const now = this.now();
    try {
      const resolvedSettings = settings.automaticLocation
        ? { ...settings, ...await this.locationProvider?.current() }
        : settings;
      if (settings.automaticLocation &&
          (resolvedSettings.latitude === null || resolvedSettings.latitude === undefined ||
           resolvedSettings.longitude === null || resolvedSettings.longitude === undefined)) {
        throw new Error("Mac 自动定位服务不可用");
      }
      const current = await this.weatherClient.current(resolvedSettings);
      this.lastWeather = {
        enabled: true,
        status: "ready",
        ...current,
        updatedAt: now,
        error: null,
      };
      return this.lastWeather;
    } catch (error) {
      this.emit("diagnostic", `天气同步失败：${error.message}`);
      if (this.lastWeather && now - this.lastWeather.updatedAt <= WEATHER_STALE_AFTER_MS) {
        return { ...this.lastWeather, status: "stale", error: boundedText(error.message, 240) };
      }
      return {
        ...disabledWeather(),
        enabled: true,
        status: "failed",
        locationLabel: settings.automaticLocation ? "当前位置" : settings.locationLabel,
        updatedAt: now,
        error: boundedText(error.message, 240),
      };
    }
  }

  async #newsState(settings) {
    if (!settings.enabled) {
      this.lastNews = null;
      return disabledNews();
    }
    const now = this.now();
    try {
      const items = this.#withQuotaReset(await this.feedClient.latest(settings.feeds), now);
      this.lastNews = {
        enabled: true,
        status: "ready",
        items,
        updatedAt: now,
        error: null,
      };
      return this.lastNews;
    } catch (error) {
      this.emit("diagnostic", `AI 雷达同步失败：${error.message}`);
      if (this.lastNews && now - this.lastNews.updatedAt <= NEWS_STALE_AFTER_MS) {
        return { ...this.lastNews, status: "stale", error: boundedText(error.message, 240) };
      }
      return {
        ...disabledNews(),
        enabled: true,
        status: "failed",
        updatedAt: now,
        error: boundedText(error.message, 240),
      };
    }
  }

  #observeQuota(quota) {
    const previous = this.previousQuota;
    this.previousQuota = quota ? { ...quota } : null;
    const item = quotaResetNewsItem(previous, quota, this.now());
    if (!item) return;
    this.quotaResetItem = item;
    if (!this.lastNews?.enabled) return;
    this.lastNews = {
      ...this.lastNews,
      items: this.#withQuotaReset(this.lastNews.items, item.publishedAt),
    };
    this.store.setAssistant({ news: this.lastNews });
  }

  #withQuotaReset(items, now) {
    const base = items.filter((item) => item.category !== "quota");
    if (!this.quotaResetItem || now - this.quotaResetItem.publishedAt > QUOTA_RESET_VISIBLE_MS) {
      this.quotaResetItem = null;
      return base.slice(0, 6);
    }
    return [this.quotaResetItem, ...base].slice(0, 6);
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.store.off?.("change", this.onStoreChange);
    this.store.setRuntimeCapabilities(
      { deskAssistant: false },
      { source: "home-information" },
    );
  }
}
