import { EventEmitter } from "node:events";
import { fetchBoundedJson } from "./bounded-https-client.js";

const REFRESH_INTERVAL_MS = 15 * 60 * 1_000;
const WEATHER_STALE_AFTER_MS = 6 * 60 * 60 * 1_000;

export const LOCAL_QUOTE_LIBRARY = Object.freeze({
  calm: Object.freeze([
    Object.freeze({ text: "行到水穷处，坐看云起时。", attribution: "王维《终南别业》" }),
    Object.freeze({ text: "采菊东篱下，悠然见南山。", attribution: "陶渊明《饮酒·其五》" }),
    Object.freeze({ text: "明月松间照，清泉石上流。", attribution: "王维《山居秋暝》" }),
    Object.freeze({ text: "绿蚁新醅酒，红泥小火炉。", attribution: "白居易《问刘十九》" }),
    Object.freeze({ text: "慢一点没关系，方向仍在，光也仍在。", attribution: "今日句笺" }),
  ]),
  elegant: Object.freeze([
    Object.freeze({ text: "疏影横斜水清浅，暗香浮动月黄昏。", attribution: "林逋《山园小梅》" }),
    Object.freeze({ text: "落霞与孤鹜齐飞，秋水共长天一色。", attribution: "王勃《滕王阁序》" }),
    Object.freeze({ text: "水光潋滟晴方好，山色空蒙雨亦奇。", attribution: "苏轼《饮湖上初晴后雨》" }),
    Object.freeze({ text: "春水碧于天，画船听雨眠。", attribution: "韦庄《菩萨蛮》" }),
    Object.freeze({ text: "愿你做事有锋芒，待人有余温。", attribution: "今日句笺" }),
  ]),
  inspiring: Object.freeze([
    Object.freeze({ text: "长风破浪会有时，直挂云帆济沧海。", attribution: "李白《行路难·其一》" }),
    Object.freeze({ text: "千磨万击还坚劲，任尔东西南北风。", attribution: "郑燮《竹石》" }),
    Object.freeze({ text: "不畏浮云遮望眼，自缘身在最高层。", attribution: "王安石《登飞来峰》" }),
    Object.freeze({ text: "路漫漫其修远兮，吾将上下而求索。", attribution: "屈原《离骚》" }),
    Object.freeze({ text: "今天不必惊天动地，只要比昨天更靠近答案。", attribution: "今日句笺" }),
  ]),
  reflective: Object.freeze([
    Object.freeze({ text: "人生如逆旅，我亦是行人。", attribution: "苏轼《临江仙·送钱穆父》" }),
    Object.freeze({ text: "回首向来萧瑟处，归去，也无风雨也无晴。", attribution: "苏轼《定风波》" }),
    Object.freeze({ text: "山重水复疑无路，柳暗花明又一村。", attribution: "陆游《游山西村》" }),
    Object.freeze({ text: "此心安处是吾乡。", attribution: "苏轼《定风波·南海归赠王定国侍人寓娘》" }),
    Object.freeze({ text: "把复杂留给过程，把从容留给自己。", attribution: "今日句笺" }),
  ]),
});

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

function quotePeriod(date) {
  const hour = date.getHours();
  if (hour < 10) return { tone: "calm", label: "静谧", startHour: 0 };
  if (hour < 14) return { tone: "elegant", label: "清雅", startHour: 10 };
  if (hour < 18) return { tone: "inspiring", label: "向前", startHour: 14 };
  return { tone: "reflective", label: "沉思", startHour: 18 };
}

function stableQuoteIndex(key, size) {
  let hash = 2_166_136_261;
  for (const character of key) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0) % size;
}

export function quoteForTime(value = Date.now()) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("句笺时间无效");
  const period = quotePeriod(date);
  const quotes = LOCAL_QUOTE_LIBRARY[period.tone];
  const dateKey = [date.getFullYear(), date.getMonth() + 1, date.getDate(), period.tone].join("-");
  const quote = quotes[stableQuoteIndex(dateKey, quotes.length)];
  const updatedAt = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    period.startHour,
  ).getTime();
  return { ...quote, tone: period.label, updatedAt };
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

function disabledQuote() {
  return {
    enabled: false,
    status: "disabled",
    text: "",
    attribution: "",
    tone: "",
    updatedAt: null,
    error: null,
  };
}

export class HomeInformationService extends EventEmitter {
  constructor({
    settings,
    store,
    weatherClient = new OpenMeteoClient(),
    locationProvider = null,
    now = () => Date.now(),
    refreshIntervalMs = REFRESH_INTERVAL_MS,
  }) {
    super();
    this.settings = settings;
    this.store = store;
    this.weatherClient = weatherClient;
    this.locationProvider = locationProvider;
    this.now = now;
    this.refreshIntervalMs = refreshIntervalMs;
    this.timer = null;
    this.refreshPromise = null;
    this.lastWeather = null;
  }

  async start() {
    await this.refreshSettings();
    this.timer = setInterval(() => {
      void this.refresh().catch((error) => this.emit("diagnostic", error.message));
    }, this.refreshIntervalMs);
    this.timer.unref?.();
  }

  async refreshSettings() {
    const assistant = (await this.settings.load()).assistant;
    const available = assistant.weather.enabled || assistant.quote.enabled;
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
    const weather = await this.#weatherState(assistant.weather);
    const quote = assistant.quote.enabled
      ? { enabled: true, status: "ready", ...quoteForTime(this.now()), error: null }
      : disabledQuote();
    this.store.setAssistant({ weather, quote });
    return { weather, quote };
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

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.store.setRuntimeCapabilities(
      { deskAssistant: false },
      { source: "home-information" },
    );
  }
}
