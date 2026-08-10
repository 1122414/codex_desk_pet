import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DeskStore } from "../src/server/desk-store.js";
import {
  SceneExecutionRepository,
  createDefaultSceneExecutionDocument,
} from "../src/server/scene-execution-repository.js";
import { SceneService } from "../src/server/scene-service.js";
import { SettingsRepository } from "../src/server/settings-repository.js";

async function harness(t, { failMacVolume = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-scene-"));
  let now = 1_800_000_000_000;
  const calls = [];
  const settings = new SettingsRepository(path.join(root, "settings.json"));
  await settings.save({
    care: {
      appPresets: [{ id: "editor", label: "编辑器", bundleId: "com.example.Editor" }],
      mediaPresets: [{ id: "focus-music", label: "专注音乐", url: "https://example.com/focus" }],
    },
    assistant: {
      scenes: [{
        id: "work",
        label: "开始工作",
        icon: "work",
        actions: [
          { type: "open_app", presetId: "editor" },
          { type: "open_media_preset", presetId: "focus-music" },
          { type: "set_macos_volume", value: 30 },
          { type: "set_tab5_volume", value: 35 },
          { type: "set_tab5_brightness", value: 70 },
          { type: "start_focus", presetId: "standard" },
        ],
      }],
    },
  });
  const repositoryPath = path.join(root, "scene-executions.json");
  const repository = new SceneExecutionRepository(repositoryPath, { now: () => now });
  const store = new DeskStore();
  const focusService = {
    available: true,
    execute: async (action, args, options) => {
      calls.push({ adapter: "focus", action, args, options });
      return { ok: true };
    },
  };
  const service = new SceneService({
    repository,
    settings,
    store,
    now: () => now++,
    macosActions: {
      openApp: async (presetId) => {
        calls.push({ adapter: "app", presetId });
        return { message: "已打开编辑器" };
      },
      openMediaPreset: async (presetId) => {
        calls.push({ adapter: "media", presetId });
        return { message: "已打开专注音乐" };
      },
      setVolume: async (value) => {
        calls.push({ adapter: "mac-volume", value });
        if (failMacVolume) throw new Error("Mac 音量不可用");
        return { message: "Mac 音量已调整" };
      },
    },
    deviceActions: {
      setVolume: async (deviceId, value) => {
        calls.push({ adapter: "tab5-volume", deviceId, value });
        return { message: "Tab5 音量已调整" };
      },
      setBrightness: async (deviceId, value) => {
        calls.push({ adapter: "tab5-brightness", deviceId, value });
        return { message: "Tab5 亮度已调整" };
      },
    },
    focusService,
  });
  await service.start();
  t.after(() => service.close());
  return {
    service,
    settings,
    repository,
    repositoryPath,
    store,
    calls,
    now: () => now,
  };
}

test("scene service executes six whitelisted actions in order and persists idempotent results", async (t) => {
  const testbed = await harness(t);
  const first = await testbed.service.run("work", {
    commandId: "scene-command-work-0001",
    deviceId: "core-s3-1",
  });
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.execution.status, "succeeded");
  assert.deepEqual(first.execution.steps.map((step) => step.type), [
    "open_app",
    "open_media_preset",
    "set_macos_volume",
    "set_tab5_volume",
    "set_tab5_brightness",
    "start_focus",
  ]);
  assert.deepEqual(testbed.calls.map((call) => call.adapter), [
    "app",
    "media",
    "mac-volume",
    "tab5-volume",
    "tab5-brightness",
    "focus",
  ]);
  assert.equal(testbed.calls.at(-1).options.commandId.startsWith("scene-step:"), true);

  const duplicate = await testbed.service.run("work", {
    commandId: "scene-command-work-0001",
    deviceId: "core-s3-1",
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(testbed.calls.length, 6);
  assert.equal((await testbed.repository.load()).executions.length, 1);
  await assert.rejects(
    () => testbed.service.run("work", {
      commandId: "scene-command-work-0001",
      deviceId: "other-tab5",
    }),
    /已用于其他执行/,
  );
});

test("scene service stops on the first failed step and exposes the exact failure", async (t) => {
  const testbed = await harness(t, { failMacVolume: true });
  const result = await testbed.service.run("work", {
    commandId: "scene-command-failure-0001",
    deviceId: "core-s3-1",
  });
  assert.equal(result.ok, false);
  assert.equal(result.execution.status, "failed");
  assert.equal(result.execution.steps.length, 3);
  assert.equal(result.execution.steps[2].status, "failed");
  assert.match(result.execution.error, /第 3 步失败.*Mac 音量不可用/);
  assert.deepEqual(testbed.calls.map((call) => call.adapter), ["app", "media", "mac-volume"]);
  assert.equal(testbed.store.snapshot().assistant.event.type, "scene.failed");
  assert.match(testbed.store.snapshot().assistant.event.detail, /第 3 步失败/);
});

test("scene service validates preset references and target devices before any side effect", async (t) => {
  const testbed = await harness(t);
  await testbed.settings.save({
    assistant: {
      scenes: [{
        id: "broken",
        label: "未配置",
        icon: "warning",
        actions: [{ type: "open_app", presetId: "missing-app" }],
      }, {
        id: "device-only",
        label: "设备音量",
        icon: "volume",
        actions: [{ type: "set_tab5_volume", value: 20 }],
      }],
    },
  });
  const listed = await testbed.service.list();
  assert.equal(listed.find((scene) => scene.id === "broken").ready, false);
  assert.equal(listed.find((scene) => scene.id === "device-only").ready, true);
  await assert.rejects(
    () => testbed.service.run("broken", { commandId: "scene-command-broken-0001" }),
    /应用预设 missing-app 不存在/,
  );
  await assert.rejects(
    () => testbed.service.run("device-only", { commandId: "scene-command-device-0001" }),
    /需要选择已连接的 Tab5/,
  );
  assert.equal(testbed.calls.length, 0);
  assert.equal((await testbed.repository.load()).executions.length, 0);
});

test("scene startup marks interrupted executions failed instead of replaying side effects", async (t) => {
  const testbed = await harness(t);
  testbed.service.close();
  const document = createDefaultSceneExecutionDocument();
  document.executions.push({
    id: "scene-command-interrupted-0001",
    sceneId: "work",
    deviceId: "core-s3-1",
    status: "running",
    startedAt: testbed.now() - 1_000,
    finishedAt: null,
    steps: [{
      index: 0,
      type: "open_app",
      status: "succeeded",
      message: "已打开编辑器",
      completedAt: testbed.now() - 500,
    }],
    error: null,
  });
  await testbed.repository.save(document);
  await testbed.service.start();
  const [execution] = testbed.service.recentExecutions();
  assert.equal(execution.status, "failed");
  assert.match(execution.error, /未自动重放/);
  assert.equal(testbed.calls.length, 0);
});

test("corrupt scene execution data is preserved and fails closed", async (t) => {
  const testbed = await harness(t);
  testbed.service.close();
  await writeFile(testbed.repositoryPath, "{broken", "utf8");
  await assert.rejects(() => testbed.service.start(), SyntaxError);
  assert.equal(await readFile(testbed.repositoryPath, "utf8"), "{broken");
});
