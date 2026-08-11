import test from "node:test";
import assert from "node:assert/strict";
import {
  airQualityLabel,
  HomeInformationService,
  LOCAL_QUOTE_LIBRARY,
  OpenMeteoClient,
  quoteForTime,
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

test("local quote library follows the four theme periods and stays stable within each period", () => {
  const hours = [2, 10, 14, 18];
  const tones = ["静谧", "清雅", "向前", "沉思"];
  const libraryKeys = ["calm", "elegant", "inspiring", "reflective"];

  for (let index = 0; index < hours.length; index += 1) {
    const date = new Date(2026, 7, 11, hours[index], 5);
    const quote = quoteForTime(date);
    assert.equal(quote.tone, tones[index]);
    assert.equal(
      LOCAL_QUOTE_LIBRARY[libraryKeys[index]].some((item) => item.text === quote.text),
      true,
    );
    assert.equal(quoteForTime(new Date(2026, 7, 11, hours[index], 55)).text, quote.text);
    assert.equal(new Date(quote.updatedAt).getHours(), hours[index] === 2 ? 0 : hours[index]);
  }
});

test("local quote library contains only modern pause-friendly original sentences", () => {
  const quotes = Object.values(LOCAL_QUOTE_LIBRARY).flat();
  assert.equal(quotes.length, 20);
  for (const quote of quotes) {
    assert.equal(quote.attribution, "今日句笺");
    assert.match(quote.text, /[，；]/);
    assert.doesNotMatch(quote.text, /[《》]/);
  }
});

test("local quote rotation is deterministic by day and rejects invalid time", () => {
  const date = new Date(2026, 7, 11, 12, 0);
  assert.deepEqual(quoteForTime(date), quoteForTime(date.getTime()));
  assert.throws(() => quoteForTime("not-a-date"), /时间无效/);
});

test("home information service publishes local quote plus ready, stale, and disabled weather", async () => {
  let now = new Date(2026, 7, 11, 10, 30).getTime();
  let failWeather = false;
  const patches = [];
  const capabilities = [];
  const assistant = {
    weather: { enabled: true, locationLabel: "上海", latitude: 31.23, longitude: 121.47 },
    quote: { enabled: true },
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
    now: () => now,
  });

  const ready = await service.refreshSettings();
  assert.equal(capabilities.at(-1).deskAssistant, true);
  assert.equal(ready.weather.status, "ready");
  assert.equal(ready.quote.status, "ready");
  assert.equal(ready.quote.tone, "清雅");
  failWeather = true;
  now += 60_000;
  const stale = await service.refresh(assistant);
  assert.equal(stale.weather.status, "stale");
  assert.equal(stale.quote.status, "ready");
  assistant.weather.enabled = false;
  assistant.quote.enabled = false;
  const disabled = await service.refreshSettings();
  assert.equal(capabilities.at(-1).deskAssistant, false);
  assert.equal(disabled.weather.status, "disabled");
  assert.equal(disabled.quote.status, "disabled");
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
    quote: { enabled: true },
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
  assert.equal(result.quote.status, "ready");
});
