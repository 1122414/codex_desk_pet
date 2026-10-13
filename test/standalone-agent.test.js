import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeStandaloneAgentConfiguration, validateStandaloneAgentCommand } from "../src/shared/standalone-agent.js";

test("standalone configuration validates credentials, context, models and input boundaries", () => {
  const value = { enabled: true, deepseekApiKey: "test-key", context: "中文上下文" };
  assert.equal(normalizeStandaloneAgentConfiguration(value).model, "deepseek-v4-flash");
  for (const invalid of [{ ...value, extra: true }, { ...value, deepseekApiKey: "key\r\nSecret: value" },
    { ...value, context: "中".repeat(401) }, { ...value, model: "bad model" }, { ...value, enabled: "true" }]) {
    assert.throws(() => normalizeStandaloneAgentConfiguration(invalid));
  }
  assert.deepEqual(validateStandaloneAgentCommand("agent.message", { text: " 你好 " }), { text: "你好" });
  assert.throws(() => validateStandaloneAgentCommand("agent.message", { text: "中".repeat(667) }));
  assert.throws(() => validateStandaloneAgentCommand("agent.shell", {}));
});

test("native board agent executes validated tools and preserves complete bounded conversation history", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-board-agent-"));
  try {
    const executable = path.join(root, "agent-tests");
    const compile = spawnSync(process.env.CXX ?? "c++", ["-std=c++17", "-Wall", "-Wextra", "-Werror",
      "-I", "firmware/src", "-I", "firmware/.pio/libdeps/m5stack-tab5/ArduinoJson/src",
      "firmware/test_native/standalone_agent.cpp", "-o", executable], { encoding: "utf8" });
    assert.equal(compile.status, 0, compile.stderr || compile.error?.message);
    const result = spawnSync(executable, [], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Standalone board agent checks passed/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
