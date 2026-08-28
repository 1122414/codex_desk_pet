import test from "node:test";
import assert from "node:assert/strict";
import { DeepSeekConversation } from "../src/server/deepseek-conversation.js";

function jsonResponse(value, { status = 200 } = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("DeepSeek conversation sends system instructions and preserves local history", async () => {
  const calls = [];
  const replies = ["第一轮回复", "第二轮回复"];
  const conversation = new DeepSeekConversation({
    apiKey: "test-secret",
    model: "deepseek-v4-flash",
    fetchImpl: async (url, options) => {
      calls.push({ url, options, body: JSON.parse(options.body) });
      return jsonResponse({
        id: `completion-${calls.length}`,
        choices: [{ finish_reason: "stop", message: { content: replies.shift() } }],
      });
    },
  });
  const threadId = await conversation.startThread({
    developerInstructions: "只进行简短对话。",
    serviceName: "test-chat",
  });

  assert.equal((await conversation.runTurn(threadId, "你好")).reply, "第一轮回复");
  assert.equal((await conversation.runTurn(threadId, "继续")).reply, "第二轮回复");

  assert.equal(calls[0].url, "https://api.deepseek.com/chat/completions");
  assert.equal(calls[0].options.headers.Authorization, "Bearer test-secret");
  assert.equal(calls[0].body.model, "deepseek-v4-flash");
  assert.deepEqual(calls[0].body.thinking, { type: "disabled" });
  assert.deepEqual(calls[1].body.messages, [
    { role: "system", content: "只进行简短对话。" },
    { role: "user", content: "你好" },
    { role: "assistant", content: "第一轮回复" },
    { role: "user", content: "继续" },
  ]);
  conversation.close();
});

test("DeepSeek conversation enables JSON output only for structured threads", async () => {
  let requestBody;
  const conversation = new DeepSeekConversation({
    apiKey: "test-secret",
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return jsonResponse({
        id: "completion-json",
        choices: [{ finish_reason: "stop", message: { content: "{\"ok\":true}" } }],
      });
    },
  });
  const threadId = await conversation.startThread({
    developerInstructions: "只输出 JSON。",
    serviceName: "test-json",
    responseFormat: "json",
  });

  await conversation.runTurn(threadId, "输出结果");
  assert.deepEqual(requestBody.response_format, { type: "json_object" });
  conversation.close();
});

test("DeepSeek conversation refuses missing credentials, tools, and image input", async () => {
  const missing = new DeepSeekConversation({ apiKey: "" });
  await assert.rejects(
    () => missing.startThread({ developerInstructions: "测试", serviceName: "test" }),
    /DEEPSEEK_API_KEY/,
  );

  const conversation = new DeepSeekConversation({ apiKey: "test-secret" });
  await assert.rejects(
    () => conversation.startThread({
      developerInstructions: "测试",
      serviceName: "test-command",
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      ephemeral: false,
    }),
    /只允许临时、只读、无工具/,
  );
  const threadId = await conversation.startThread({
    developerInstructions: "测试",
    serviceName: "test-vision",
  });
  await assert.rejects(
    () => conversation.runTurn(threadId, [
      { type: "text", text: "描述图片" },
      { type: "localImage", path: "/tmp/frame.jpg" },
    ]),
    (error) => error.code === "AI_VISION_UNSUPPORTED",
  );
  conversation.close();
});

test("DeepSeek conversation does not retain a failed user turn", async () => {
  const calls = [];
  const conversation = new DeepSeekConversation({
    apiKey: "test-secret",
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      if (calls.length === 1) {
        return jsonResponse({ error: { message: "余额不足" } }, { status: 402 });
      }
      return jsonResponse({
        id: "completion-ok",
        choices: [{ finish_reason: "stop", message: { content: "已恢复" } }],
      });
    },
  });
  const threadId = await conversation.startThread({
    developerInstructions: "测试",
    serviceName: "test-retry",
  });

  await assert.rejects(() => conversation.runTurn(threadId, "失败消息"), /HTTP 402.*余额不足/);
  assert.equal((await conversation.runTurn(threadId, "重试消息")).reply, "已恢复");
  assert.deepEqual(calls[1].messages.slice(1), [{ role: "user", content: "重试消息" }]);
  conversation.close();
});

test("DeepSeek conversation rejects overlapping turns and aborts pending work on close", async () => {
  let resolveFetch;
  const conversation = new DeepSeekConversation({
    apiKey: "test-secret",
    timeoutMs: 2_000,
    fetchImpl: (_url, { signal }) => new Promise((resolve, reject) => {
      resolveFetch = resolve;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  });
  const threadId = await conversation.startThread({
    developerInstructions: "测试",
    serviceName: "test-overlap",
  });
  const pending = conversation.runTurn(threadId, "第一轮");
  await Promise.resolve();
  await assert.rejects(() => conversation.runTurn(threadId, "第二轮"), /不能同时运行/);
  conversation.close("测试关闭");
  await assert.rejects(() => pending, /测试关闭/);
  resolveFetch?.(jsonResponse({}));
});
