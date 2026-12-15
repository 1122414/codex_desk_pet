import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CARE_ACTION_NAMES,
  DEFAULT_ASSISTANT_SETTINGS,
  DEFAULT_CARE_SETTINGS,
  SettingsRepository,
  validateAssistantSettingsPatch,
  validateCareSettingsPatch,
} from "../src/server/settings-repository.js";

test("care settings are bounded and partial saves preserve existing values", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-settings-"));
  const filePath = path.join(root, "private", "settings.json");
  const repository = new SettingsRepository(filePath);

  const defaults = await repository.load();
  assert.equal(defaults.selectedPetId, "codex-core");
  assert.equal(defaults.care.enabled, false);
  assert.deepEqual(defaults.care.allowedActions, CARE_ACTION_NAMES);
  assert.equal(defaults.assistant.calendarEnabled, false);
  assert.deepEqual(defaults.assistant.focusPresets, DEFAULT_ASSISTANT_SETTINGS.focusPresets);
  assert.equal(defaults.assistant.quote.enabled, true);
  assert.deepEqual(defaults.assistant.weather, DEFAULT_ASSISTANT_SETTINGS.weather);
  assert.deepEqual(defaults.assistant.quote, DEFAULT_ASSISTANT_SETTINGS.quote);

  const saved = await repository.save({
    care: {
      enabled: false,
      observationMinimumMinutes: -10,
      observationMaximumMinutes: 999,
      autoListenSeconds: 2,
      duplicateGuardSeconds: 5_000,
      persona: "  温柔但直接  ",
      allowedActions: ["open_app", "unknown", "open_app"],
      appPresets: [
        { id: "music", label: "网易云", bundleId: "com.netease.163music" },
        { id: "bad id", label: "无效", bundleId: "invalid" },
      ],
      mediaPresets: [
        { id: "focus", label: "专注音乐", url: "https://example.com/focus" },
        { id: "script", label: "无效", url: "javascript:alert(1)" },
      ],
    },
  });
  assert.equal(saved.care.observationMinimumMinutes, 1);
  assert.equal(saved.care.observationMaximumMinutes, 120);
  assert.equal(saved.care.autoListenSeconds, 5);
  assert.equal(saved.care.duplicateGuardSeconds, 600);
  assert.equal(saved.care.persona, "温柔但直接");
  assert.deepEqual(saved.care.allowedActions, ["open_app"]);
  assert.equal(saved.care.appPresets.length, 1);
  assert.equal(saved.care.mediaPresets.length, 1);

  await repository.save({ selectedPetId: "chibi-skadi" });
  await repository.save({ assistant: { calendarEnabled: true } });
  const reloaded = await repository.load();
  assert.equal(reloaded.selectedPetId, "chibi-skadi");
  assert.equal(reloaded.care.enabled, false);
  assert.equal(reloaded.care.persona, "温柔但直接");
  assert.equal(reloaded.assistant.calendarEnabled, true);
  assert.equal(reloaded.assistant.eventSpeechEnabled, true);
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), reloaded);
});

test("assistant settings validate focus presets and strictly whitelisted scenes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-assistant-settings-"));
  const repository = new SettingsRepository(path.join(root, "settings.json"));
  const assistant = validateAssistantSettingsPatch({
    calendarEnabled: true,
    eventSpeechEnabled: false,
    focusPresets: [{
      id: "writing",
      label: "写作 40 分钟",
      focusMinutes: 40,
      restMinutes: 8,
    }],
    scenes: [{
      id: "start-writing",
      label: "开始写作",
      icon: "work",
      actions: [
        { type: "open_app", presetId: "editor" },
        { type: "set_macos_volume", value: 35 },
        { type: "start_focus", presetId: "writing" },
      ],
    }],
  });
  const saved = await repository.save({ assistant });
  assert.equal(saved.assistant.calendarEnabled, true);
  assert.equal(saved.assistant.eventSpeechEnabled, false);
  assert.equal(saved.assistant.focusPresets[0].focusMinutes, 40);
  assert.deepEqual(
    saved.assistant.scenes[0].actions.map((action) => action.type),
    ["open_app", "set_macos_volume", "start_focus"],
  );

  assert.throws(
    () => validateAssistantSettingsPatch({
      scenes: [{
        id: "unsafe",
        label: "不安全",
        icon: "warning",
        actions: [{ type: "shell.run", command: "rm -rf /" }],
      }],
    }),
    /场景动作/,
  );
  assert.throws(
    () => validateAssistantSettingsPatch({
      focusPresets: [{ id: "one", label: "一个", focusMinutes: 25, restMinutes: 5 }],
      scenes: [{
        id: "missing-focus",
        label: "不存在的专注",
        icon: "work",
        actions: [{ type: "start_focus", presetId: "missing" }],
      }],
    }),
    /不存在的专注预设/,
  );
  assert.throws(
    () => validateAssistantSettingsPatch({ unknown: true }),
    /未知的桌面助理设置/,
  );
});

test("assistant weather and local quote settings validate independently", () => {
  const assistant = validateAssistantSettingsPatch({
    weather: {
      enabled: true,
      automaticLocation: false,
      locationLabel: "上海",
      latitude: 31.2304,
      longitude: 121.4737,
    },
    quote: { enabled: false },
  });
  assert.deepEqual(assistant.weather, {
    enabled: true,
    automaticLocation: false,
    locationLabel: "上海",
    latitude: 31.2304,
    longitude: 121.4737,
  });
  assert.equal(assistant.quote.enabled, false);

  const automatic = validateAssistantSettingsPatch({
    weather: { enabled: true, automaticLocation: true },
  });
  assert.deepEqual(automatic.weather, {
    enabled: true,
    automaticLocation: true,
    locationLabel: "",
    latitude: null,
    longitude: null,
  });

  assert.throws(
    () => validateAssistantSettingsPatch({ weather: { enabled: true } }),
    /启用天气/,
  );
  assert.throws(
    () => validateAssistantSettingsPatch({ weather: { latitude: 91 } }),
    /纬度/,
  );
  assert.throws(
    () => validateAssistantSettingsPatch({ quote: { enabled: "yes" } }),
    /今日一句开关/,
  );
  assert.throws(
    () => validateAssistantSettingsPatch({ quote: { enabled: true, feeds: [] } }),
    /格式无效/,
  );
});

test("legacy settings gain assistant defaults without losing existing private presets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-settings-migration-"));
  const filePath = path.join(root, "settings.json");
  await writeFile(filePath, JSON.stringify({
    selectedPetId: "chibi-skadi",
    assistant: {
      news: {
        enabled: true,
        feeds: [{ id: "legacy", label: "旧资讯", url: "https://example.com/feed.xml" }],
      },
    },
    care: {
      enabled: true,
      appPresets: [{ id: "music", label: "音乐", bundleId: "com.example.music" }],
      mediaPresets: [{ id: "focus", label: "专注", url: "https://example.com/focus" }],
    },
  }));
  const repository = new SettingsRepository(filePath);
  const migrated = await repository.load();
  assert.equal(migrated.selectedPetId, "chibi-skadi");
  assert.equal(migrated.care.enabled, true);
  assert.equal(migrated.care.appPresets[0].bundleId, "com.example.music");
  assert.equal(migrated.care.mediaPresets[0].url, "https://example.com/focus");
  assert.deepEqual(migrated.assistant.focusPresets, DEFAULT_ASSISTANT_SETTINGS.focusPresets);
  assert.equal(migrated.assistant.quote.enabled, true);
  assert.equal(Object.hasOwn(migrated.assistant, "news"), false);
  assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), migrated);
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
});

test("legacy installs keep the previous proactive care default while new installs default off", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-settings-care-migration-"));
  const legacyPath = path.join(root, "legacy.json");
  await writeFile(legacyPath, JSON.stringify({ selectedPetId: "codex-core" }));

  const legacy = await new SettingsRepository(legacyPath).load();
  const fresh = await new SettingsRepository(path.join(root, "fresh.json")).load();
  assert.equal(legacy.care.enabled, true);
  assert.equal(fresh.care.enabled, false);
});

test("corrupt settings fail closed and are not overwritten", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-settings-corrupt-"));
  const filePath = path.join(root, "settings.json");
  const source = "{not-json";
  await writeFile(filePath, source);
  const repository = new SettingsRepository(filePath);
  await assert.rejects(() => repository.load(), SyntaxError);
  await assert.rejects(() => repository.save({ selectedPetId: "codex-core" }), SyntaxError);
  assert.equal(await readFile(filePath, "utf8"), source);
});

test("invalid care setting types fall back to safe defaults", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-settings-defaults-"));
  const repository = new SettingsRepository(path.join(root, "settings.json"));
  const saved = await repository.save({
    care: {
      observationMinimumMinutes: "not-a-number",
      observationMaximumMinutes: null,
      persona: [],
      appPresets: "not-an-array",
      mediaPresets: {},
    },
  });
  assert.equal(
    saved.care.observationMinimumMinutes,
    DEFAULT_CARE_SETTINGS.observationMinimumMinutes,
  );
  assert.equal(
    saved.care.observationMaximumMinutes,
    DEFAULT_CARE_SETTINGS.observationMaximumMinutes,
  );
  assert.equal(saved.care.persona, DEFAULT_CARE_SETTINGS.persona);
  assert.deepEqual(saved.care.appPresets, []);
  assert.deepEqual(saved.care.mediaPresets, []);
});

test("legacy default persona migrates to the resident's natural companion identity", () => {
  const legacy = "你是住在桌面设备里的陪伴伙伴。自然、简短地关心用户，先观察和倾听，不要把每次画面都解读成问题。";
  const migrated = validateCareSettingsPatch({}, {
    ...DEFAULT_CARE_SETTINGS,
    persona: legacy,
  });

  assert.match(migrated.persona, /大肥鱼/);
  assert.doesNotMatch(migrated.persona, /斯卡蒂/);
  assert.match(migrated.persona, /活泼/);
  assert.doesNotMatch(migrated.persona, /赛博女友/);
  assert.doesNotMatch(migrated.persona, /住在桌面设备里/);
});

test("care settings API validation rejects malformed values instead of silently normalizing them", () => {
  const valid = validateCareSettingsPatch({
    observationMinimumMinutes: 3,
    observationMaximumMinutes: 12,
    autoListenSeconds: 18,
    persona: "  简短、自然地陪伴我  ",
    allowedActions: ["open_app", "schedule_follow_up"],
    appPresets: [{
      id: "music",
      label: "音乐",
      bundleId: "com.example.music",
    }],
    mediaPresets: [{
      id: "focus",
      label: "专注",
      url: "https://example.com/focus",
    }],
  });
  assert.equal(valid.persona, "简短、自然地陪伴我");
  assert.equal(valid.autoListenSeconds, 18);
  assert.deepEqual(valid.allowedActions, ["open_app", "schedule_follow_up"]);

  assert.throws(
    () => validateCareSettingsPatch({ observationMinimumMinutes: 30 }, {
      ...DEFAULT_CARE_SETTINGS,
      observationMaximumMinutes: 20,
    }),
    /最短观察间隔/,
  );
  assert.throws(
    () => validateCareSettingsPatch({ autoListenSeconds: "20" }),
    /自动聆听/,
  );
  assert.throws(
    () => validateCareSettingsPatch({ unknown: true }),
    /未知/,
  );
  assert.throws(
    () => validateCareSettingsPatch({
      appPresets: [{
        id: "music",
        label: "音乐",
        bundleId: "com.example.music",
        command: "open anything",
      }],
    }),
    /应用预设/,
  );
  assert.throws(
    () => validateCareSettingsPatch({
      mediaPresets: [{
        id: "script",
        label: "脚本",
        url: "javascript:alert(1)",
      }],
    }),
    /HTTP/,
  );
});
