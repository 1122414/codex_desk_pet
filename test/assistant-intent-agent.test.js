import test from "node:test";
import assert from "node:assert/strict";
import { AssistantIntentAgent } from "../src/server/assistant-intent-agent.js";

function fixture(replies, now = Date.parse("2026-08-10T02:00:00.000Z")) {
  const calls = [];
  const conversation = {
    startThread: async (options) => {
      calls.push({ method: "start", options });
      return "intent-thread-1";
    },
    runTurn: async (threadId, input, options) => {
      calls.push({ method: "turn", threadId, input, options });
      return { reply: replies.shift() };
    },
  };
  return {
    agent: new AssistantIntentAgent({ conversation, now: () => now }),
    calls,
    now,
  };
}

test("assistant intent agent uses a read-only tool-free thread and validates a reminder", async () => {
  const testbed = fixture([JSON.stringify({
    status: "create",
    text: "关烤箱",
    dueAt: "2026-08-10T02:10:00.000Z",
  })]);
  const result = await testbed.agent.interpret("十分钟后提醒我关烤箱");

  assert.deepEqual(result, {
    status: "ready",
    text: "关烤箱",
    dueAt: Date.parse("2026-08-10T02:10:00.000Z"),
  });
  assert.equal(testbed.calls[0].options.approvalPolicy, "never");
  assert.equal(testbed.calls[0].options.sandbox, "read-only");
  assert.equal(testbed.calls[0].options.ephemeral, true);
  assert.equal(testbed.calls[0].options.serviceName, "codex-desk-reminder-intent");
  assert.equal(testbed.calls[0].options.responseFormat, "json");
  const input = JSON.parse(testbed.calls[1].input);
  assert.equal(input.transcript, "十分钟后提醒我关烤箱");
  assert.equal(input.now, "2026-08-10T02:00:00.000Z");
});

test("assistant intent agent preserves an ambiguous draft for explicit confirmation", async () => {
  const testbed = fixture([
    JSON.stringify({
      status: "needs_confirmation",
      text: "拿快递",
      question: "请问是今天还是明天下午三点？",
    }),
    JSON.stringify({
      status: "create",
      text: "拿快递",
      dueAt: "2026-08-11T07:00:00+08:00",
    }),
  ]);
  const pending = await testbed.agent.interpret("下午三点提醒我拿快递");
  assert.equal(pending.status, "needs-confirmation");
  const ready = await testbed.agent.interpret("明天下午三点", { pending });
  assert.equal(ready.status, "ready");
  const clarification = JSON.parse(testbed.calls[3].input);
  assert.equal(clarification.pending.text, "拿快递");
  assert.equal(clarification.clarification, "明天下午三点");
});

test("assistant intent agent converts past model times into confirmation instead of saving", async () => {
  const testbed = fixture([JSON.stringify({
    status: "create",
    text: "开会",
    dueAt: "2026-08-10T01:00:00Z",
  })]);
  const result = await testbed.agent.interpret("一点提醒我开会");
  assert.equal(result.status, "needs-confirmation");
  assert.match(result.question, /已经过去/);
});

test("assistant intent agent rejects malformed or schema-expanding model output", async () => {
  const markdown = fixture(["```json\n{\"status\":\"cancel\",\"message\":\"取消\"}\n```"]);
  await assert.rejects(() => markdown.agent.interpret("取消"), /纯 JSON/);
  const extraField = fixture([JSON.stringify({
    status: "create",
    text: "安全提醒",
    dueAt: "2026-08-10T03:00:00Z",
    command: "shell.run",
  })]);
  await assert.rejects(() => extraField.agent.interpret("提醒我"), /格式/);
  const oversized = fixture([JSON.stringify({
    status: "create",
    text: "字".repeat(241),
    dueAt: "2026-08-10T03:00:00Z",
  })]);
  await assert.rejects(() => oversized.agent.interpret("提醒我"), /长度/);
});
