import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  airQualityLabel,
  FeedClient,
  HomeInformationService,
  OpenMeteoClient,
  parseFeed,
  quotaResetNewsItem,
  weatherCondition,
} from "../src/server/home-information-service.js";

test("weather conditions cover clear, rain, snow, thunder, and unknown codes", () => {
  assert.equal(weatherCondition(0), "晴");
  assert.equal(weatherCondition(63), "下雨");
  assert.equal(weatherCondition(75), "下雪");
  assert.equal(weatherCondition(95), "雷雨");
  assert.equal(weatherCondition(500), "天气未知");
});

test("air quality uses compact levels that fit the Tab5 weather card", () => {
  assert.equal(airQualityLabel(null), "--");
  assert.equal(airQualityLabel(42), "优");
  assert.equal(airQualityLabel(80), "良");
  assert.equal(airQualityLabel(120), "轻度");
  assert.equal(airQualityLabel(180), "中度");
  assert.equal(airQualityLabel(250), "重度");
  assert.equal(airQualityLabel(350), "严重");
});

test("Open-Meteo client maps bounded forecast and optional air quality data", async () => {
  const responses = [
    {
      current: {
        time: "2026-08-11T10:00",
        temperature_2m: 28.4,
        weather_code: 2,
        precipitation_probability: 35,
      },
      daily: { temperature_2m_min: [23.2], temperature_2m_max: [31.8] },
      hourly: {
        time: [
          "2026-08-11T09:00",
          "2026-08-11T10:00",
          "2026-08-11T11:00",
          "2026-08-11T12:00",
          "2026-08-11T13:00",
          "2026-08-11T14:00",
          "2026-08-11T15:00",
          "2026-08-11T16:00",
          "2026-08-11T17:00",
          "2026-08-11T18:00",
          "2026-08-11T19:00",
        ],
        temperature_2m: [27, 28, 28, 29, 29, 30, 30, 29, 29, 28, 27],
        weather_code: [2, 2, 2, 2, 3, 3, 3, 61, 61, 61, 2],
      },
    },
    { current: { us_aqi: 42 } },
  ];
  const client = new OpenMeteoClient({ fetchJson: async () => responses.shift() });
  const current = await client.current({
    locationLabel: "上海",
    latitude: 31.2304,
    longitude: 121.4737,
  });
  assert.equal(current.temperatureC, 28);
  assert.equal(current.condition, "多云");
  assert.equal(current.minimumC, 23);
  assert.equal(current.maximumC, 32);
  assert.equal(current.airQuality, "优");
  assert.deepEqual(current.hourly.map((item) => item.time), ["10:00", "13:00", "16:00", "19:00"]);
});

test("RSS and Atom feeds are reduced to safe bounded news summaries", () => {
  const rss = `<?xml version="1.0"?><rss><channel>
    <item><title><![CDATA[第一条 <b>资讯</b>]]></title><link>https://example.com/a?x=1&amp;y=2</link><pubDate>Tue, 11 Aug 2026 08:00:00 GMT</pubDate></item>
    <item><title>第二条资讯</title><link>javascript:alert(1)</link></item>
  </channel></rss>`;
  const items = parseFeed(rss, { sourceId: "tech", sourceLabel: "技术源" });
  assert.equal(items.length, 2);
  assert.equal(items[0].title, "第一条 资讯");
  assert.equal(items[0].link, "https://example.com/a?x=1&y=2");
  assert.equal(items[1].link, "");
  assert.match(items[0].id, /^[a-f0-9]{24}$/);
});

test("feed client prioritizes source diversity and limits each source to two items", async () => {
  const feeds = [
    { id: "fast", label: "高频源", url: "https://fast.example.com/feed" },
    { id: "curated", label: "精选源", url: "https://curated.example.com/feed" },
  ];
  const documents = new Map([
    [feeds[0].url, `<?xml version="1.0"?><rss><channel>
      <item><title>高频一</title><pubDate>Tue, 11 Aug 2026 10:00:00 GMT</pubDate></item>
      <item><title>高频二</title><pubDate>Tue, 11 Aug 2026 09:00:00 GMT</pubDate></item>
      <item><title>高频三</title><pubDate>Tue, 11 Aug 2026 08:00:00 GMT</pubDate></item>
    </channel></rss>`],
    [feeds[1].url, `<?xml version="1.0"?><rss><channel>
      <item><title>精选一</title><pubDate>Tue, 11 Aug 2026 07:00:00 GMT</pubDate></item>
      <item><title>精选二</title><pubDate>Tue, 11 Aug 2026 06:00:00 GMT</pubDate></item>
      <item><title>精选三</title><pubDate>Tue, 11 Aug 2026 05:00:00 GMT</pubDate></item>
    </channel></rss>`],
  ]);
  const client = new FeedClient({
    fetchText: async (url) => ({ body: documents.get(url), contentType: "application/rss+xml" }),
  });
  const items = await client.latest(feeds);
  assert.deepEqual(items.map((item) => item.source), ["高频源", "精选源", "高频源", "精选源"]);
  assert.deepEqual(items.map((item) => item.title), ["高频一", "精选一", "高频二", "精选二"]);
});

test("AI radar prioritizes model, agent, and coding categories", async () => {
  const feeds = [
    { id: "coding-codex", label: "Coding · Codex", url: "https://example.com/coding" },
    { id: "agent-openai", label: "Agent · OpenAI", url: "https://example.com/agent" },
    { id: "model-openai", label: "模型 · OpenAI", url: "https://example.com/model" },
  ];
  const documents = new Map([
    [feeds[0].url, `<?xml version="1.0"?><rss><channel>
      <item><title>v9.1.0-alpha.1</title><pubDate>Tue, 11 Aug 2026 10:00:00 GMT</pubDate></item>
      <item><title>v9.0.0</title><pubDate>Tue, 11 Aug 2026 07:00:00 GMT</pubDate></item>
    </channel></rss>`],
    [feeds[1].url, `<?xml version="1.0"?><rss><channel>
      <item><title>New orchestration patterns for agents</title><pubDate>Tue, 11 Aug 2026 09:00:00 GMT</pubDate></item>
    </channel></rss>`],
    [feeds[2].url, `<?xml version="1.0"?><rss><channel>
      <item><title>Introducing GPT-9</title><pubDate>Tue, 11 Aug 2026 08:00:00 GMT</pubDate></item>
      <item><title>OpenAI opens a new office</title><pubDate>Tue, 11 Aug 2026 11:00:00 GMT</pubDate></item>
    </channel></rss>`],
  ]);
  const client = new FeedClient({
    fetchText: async (url) => ({ body: documents.get(url), contentType: "application/rss+xml" }),
  });
  const items = await client.latest(feeds);
  assert.deepEqual(items.map((item) => item.category), ["model", "agent", "coding"]);
  assert.deepEqual(
    items.map((item) => item.title),
    ["Introducing GPT-9", "New orchestration patterns for agents", "Codex 发布 v9.0.0"],
  );
});

test("quota reset news distinguishes an early Tibo reset from a scheduled weekly reset", () => {
  const now = Date.parse("2026-08-11T10:00:00Z");
  const early = quotaResetNewsItem(
    { available: true, usedPercent: 82, resetsAt: (now + 2 * 86_400_000) / 1_000 },
    { available: true, usedPercent: 0, resetsAt: (now + 7 * 86_400_000) / 1_000 },
    now,
  );
  assert.equal(early.title, "Tibo 重置了 Codex 额度");
  assert.equal(early.source, "额度 · Codex");

  const scheduled = quotaResetNewsItem(
    { available: true, usedPercent: 75, resetsAt: now / 1_000 },
    { available: true, usedPercent: 1, resetsAt: (now + 7 * 86_400_000) / 1_000 },
    now,
  );
  assert.equal(scheduled.title, "Codex 周额度已重置");
  assert.equal(quotaResetNewsItem(
    { available: true, usedPercent: 8, resetsAt: now / 1_000 },
    { available: true, usedPercent: 2, resetsAt: (now + 7 * 86_400_000) / 1_000 },
    now,
  ), null);
});

test("home information service injects a detected quota reset ahead of feed items", async () => {
  const now = Date.parse("2026-08-11T10:00:00Z");
  const patches = [];
  const store = new EventEmitter();
  store.setAssistant = (patch) => patches.push(patch);
  store.setRuntimeCapabilities = () => {};
  const assistant = {
    weather: { enabled: false },
    news: {
      enabled: true,
      feeds: [{ id: "model-openai", label: "模型 · OpenAI", url: "https://example.com/feed" }],
    },
  };
  const service = new HomeInformationService({
    settings: { load: async () => ({ assistant }) },
    store,
    feedClient: {
      latest: async () => [{
        id: "model-one",
        title: "Introducing GPT-9",
        source: "模型 · OpenAI",
        category: "model",
        publishedAt: now - 1_000,
        link: "",
      }],
    },
    now: () => now,
  });
  await service.start();
  store.emit("change", {
    quota: { available: true, usedPercent: 80, resetsAt: (now + 2 * 86_400_000) / 1_000 },
  }, "rate-limits");
  store.emit("change", {
    quota: { available: true, usedPercent: 0, resetsAt: (now + 7 * 86_400_000) / 1_000 },
  }, "rate-limits");
  assert.deepEqual(
    patches.at(-1).news.items.map((item) => item.title),
    ["Tibo 重置了 Codex 额度", "Introducing GPT-9"],
  );
  service.close();
});

test("home information service publishes ready, stale, and disabled states", async () => {
  let now = 10_000;
  let failWeather = false;
  let failNews = false;
  const patches = [];
  const capabilities = [];
  const assistant = {
    weather: { enabled: true, locationLabel: "上海", latitude: 31.23, longitude: 121.47 },
    news: { enabled: true, feeds: [{ id: "tech", label: "技术源", url: "https://example.com/feed" }] },
  };
  const service = new HomeInformationService({
    settings: { load: async () => ({ assistant }) },
    store: {
      setAssistant: (patch) => patches.push(patch),
      setRuntimeCapabilities: (patch) => capabilities.push(patch),
    },
    weatherClient: {
      current: async () => {
        if (failWeather) throw new Error("weather down");
        return { locationLabel: "上海", temperatureC: 28, hourly: [] };
      },
    },
    feedClient: {
      latest: async () => {
        if (failNews) throw new Error("feed down");
        return [{ id: "one", title: "资讯", source: "技术源", publishedAt: now, link: "" }];
      },
    },
    now: () => now,
  });

  const ready = await service.refreshSettings();
  assert.equal(capabilities.at(-1).deskAssistant, true);
  assert.equal(ready.weather.status, "ready");
  assert.equal(ready.news.status, "ready");
  failWeather = true;
  failNews = true;
  now += 60_000;
  const stale = await service.refresh(assistant);
  assert.equal(stale.weather.status, "stale");
  assert.equal(stale.news.status, "stale");
  assistant.weather.enabled = false;
  assistant.news.enabled = false;
  const disabled = await service.refreshSettings();
  assert.equal(capabilities.at(-1).deskAssistant, false);
  assert.equal(disabled.weather.status, "disabled");
  assert.equal(disabled.news.status, "disabled");
  assert.equal(patches.length, 3);
});

test("home information service resolves automatic Mac location without persisting coordinates", async () => {
  let weatherSettings;
  const assistant = {
    weather: {
      enabled: true,
      automaticLocation: true,
      locationLabel: "",
      latitude: null,
      longitude: null,
    },
    news: { enabled: false, feeds: [] },
  };
  const service = new HomeInformationService({
    settings: { load: async () => ({ assistant }) },
    store: {
      setAssistant() {},
      setRuntimeCapabilities() {},
    },
    locationProvider: {
      current: async () => ({ locationLabel: "上海市·浦东新区", latitude: 31.23, longitude: 121.47 }),
    },
    weatherClient: {
      current: async (settings) => {
        weatherSettings = settings;
        return { locationLabel: settings.locationLabel, temperatureC: 28, hourly: [] };
      },
    },
  });
  const result = await service.refreshSettings();
  assert.equal(result.weather.status, "ready");
  assert.equal(result.weather.locationLabel, "上海市·浦东新区");
  assert.equal(weatherSettings.latitude, 31.23);
  assert.equal(assistant.weather.latitude, null);
});
