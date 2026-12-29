// Exercise the packaged DSH and the QQ path without opening the real permit,
// credentials, chat store, gateway, model server or the user's physical board.
import { strict as assert } from "node:assert";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Friendship } from "../src/server/friends/service.js";
import { Lobuddy } from "../src/server/friends/lobuddy.js";
import { bind } from "../src/server/friends/private-files.js";

const root = resolve(process.env.LOBUDDY_RUNTIME_ROOT || "/Applications/Lobuddy.app/Contents/Resources/app");
const load = name => import(pathToFileURL(join(root, "packages/service/dist", name + ".js")));
const { TaskCoordinator } = await load("tasks/coordinator");
const { ImageStore } = await load("tools/images");
const { DshRuntime } = await load("engine/runtime");
const { openDeskLink } = await load("companion/desk-link");
const { Store } = await load("storage/database");
const { runtimeSettings } = await load("config/settings");
const { KnowledgeService } = await load("knowledge/service");
const { MODEL, readRemaining } = await load("companion/desk-budget");
const { LearningRepository } = await load("storage/learning");
const { runtimeSha256 } = JSON.parse(readFileSync(join(root, "assets/runtime-provenance.json")));
const folder = mkdtempSync("/tmp/desk-life-peer-");
const workspace = join(folder, "work"), data = join(folder, "data"), dir = join(folder, "friends");
const linkDir = join(data, "desk-link"), peer = new Lobuddy(linkDir);
const events = {}, replies = [], requests = [];
const initial = "我最近想做一个小机器人，打算先让它学走直线。";
const later = "你还记得我上次想做什么吗？";
let planned, failure, lost = 0, now = Date.now(), friends, link, coordinator, store;
let minimum = 50, historyReads = 0, slowClosed;

// Only a local, one-use streaming fixture. It cannot forward requests.
const server = createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/v1/magpie/quotas/history?days=1&provider=workbuddy") {
      historyReads++;
      const stamp = Date.now();
      const lines = [95, minimum].map(left => ({ points: [{ left, at: new Date(stamp - 1000),
        start: new Date(stamp - 3600_000), resetsAt: new Date(stamp + 3600_000) }] }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ provider: "workbuddy", lines }] }));
      return;
    }
    const step = planned;
    planned = null;
    assert.ok(step);
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/chat/completions");
    let raw = "";
    for await (const part of req) { raw += part; assert.ok(raw.length < 32_768); }
    const body = JSON.parse(raw);
    assert.equal(body.model, MODEL);
    assert.equal(body.stream, true);
    assert.ok(!body.tools?.length);
    assert.deepEqual(body.messages.map(m => m.role), ["system", "user"]);
    const input = JSON.parse(body.messages[1].content);
    if (step.kind === "idea") {
      assert.deepEqual(input.最近纸船天色, ["淡紫", "天蓝"]);
      assert.equal(input.累计画作, 4);
      assert.ok(!raw.includes("机器人") && !raw.includes("钢琴"));
    } else {
      assert.equal(input.message, step.text);
      assert.deepEqual(input.past, []);
    }
    assert.equal(body.max_tokens ?? body.max_completion_tokens, 1024);
    if (step.text === later) {
      assert.deepEqual(input.previous, []);
      assert.deepEqual(input.回忆, [initial.slice(0, -1)]);
    }
    requests.push({ kind: step.kind, at: clock() });
    if (step.kind === "unavailable") { res.writeHead(503).end("{}"); return; }
    if (step.kind === "timeout") {
      slowClosed = once(res, "close").then(() => { lost++; });
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta, reason) => res.write("data: " + JSON.stringify({
      id: "local-" + requests.length, created: Math.floor(Date.now() / 1000), model: MODEL,
      object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: reason }],
      ...(reason ? { usage: { prompt_tokens: 99, completion_tokens: 24, total_tokens: 123 } } : {}),
    }) + "\n\n");
    chunk({ role: "assistant", content: JSON.stringify(step.output) }, null);
    chunk({}, "stop");
    res.end("data: [DONE]\n\n");
  } catch (error) { failure ??= error; res.writeHead(400).end(); }
});

const bot = () => ({
  on(name, fn) { events[name] = fn; }, start: async () => events.ready(), stop() {},
  sendText: async (_, text) => replies.push(text),
});
const hub = {
  listDevices: () => [{ deviceId: "demo", connected: true, transports: ["usb"], compatibility: { compatible: true } }],
  standaloneAgentCommand: async () => ({ lifeReady: true, lifeActivity: "看海", lifeBoats: 0, lifeArt: 0 }),
};
const clock = () => now;
function start() {
  friends = new Friendship({ dir, hub, bot, peer, now: clock, tide: { rest() {} } });
  friends.qq.refresh();
}
async function send(content, messageId = randomUUID()) {
  now += 1000;
  await events.message({}, { messageId, kind: "c2c", senderId: "fixture_owner", content,
    timestamp: new Date(now).toISOString(), replyTarget: { scope: "c2c", targetId: "fixture_owner", msgId: messageId } });
  return replies.at(-1);
}
async function turn(kind, text, output) {
  const start = performance.now(), n = requests.length, id = randomUUID(), sent = replies.length;
  planned = { kind, text, output };
  const reply = await send(text, id);
  await send(text, id);
  if (failure) throw failure;
  assert.equal(requests.length, n + 1);
  assert.equal(replies.length, sent + 1);
  if (output) assert.equal(reply, output.text);
  else assert.match(reply, /没有收到回复，未自动重试/);
  const used = requests.filter(r => r.at > clock() - 86_400_000).length;
  assert.equal((await peer.request({ op: "pulse" })).usage.direct, used);
  console.log(kind, Math.round(performance.now() - start), "ms, one local request,", output ? "reply" : "fallback");
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  mkdirSync(workspace);
  mkdirSync(linkDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(linkDir, "permit"), JSON.stringify({ key: randomBytes(32).toString("hex"), mode: "social" }), { mode: 0o600 });
  bind(dir, "fish", { appId: "123456", appSecret: "isolated-qq-only", owner: "fixture_owner" });
  store = new Store(join(data, "lobuddy.db"), { create: true });
  const settings = () => runtimeSettings({ data, workspace, logs: join(folder, "logs") });
  const route = { baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", model: MODEL };
  const learning = new LearningRepository(store);
  const engine = new DshRuntime({
    home: join(folder, "dsh"), workspace, plugin: join(root, "bridge/dsh/dist/index.js"),
    binary: join(root, "assets/dsh-runtime"), binarySha256: runtimeSha256, apiKey: "local-fixture-only",
    ...route,
  });
  coordinator = new TaskCoordinator({ store, settings, engine: () => engine, images: new ImageStore(join(data, "images")),
    applicationRoot: folder, publish() {} });
  await coordinator.prepare();
  link = await openDeskLink(data, {
    knowledge: new KnowledgeService(store, settings), clock, state: () => ({ connected: engine.connected, busy: false, social: true }),
    headroom: signal => readRemaining(route, signal),
    reserveBackground: (admit, keep) => learning.reserveOnce(Math.floor(now / 1000),
      { enabled: true, daily_calls: 10, daily_input_tokens: 60000, daily_output_tokens: 8000 },
      { calls: 1, input_tokens: 8192, output_tokens: 1024 }, admit, keep),
    analyze: (prompt, signal, direct, idea) => {
      assert.ok(direct !== Boolean(idea));
      return coordinator.analyze(prompt, signal, 1024, "off", true, direct ? "desk_qq" : "desk_idea");
    },
  });
  assert.ok(link);
  start();
  assert.match(await send("开启记忆"), /已开启记忆/);
  await turn("plan", initial, { text: "想先让它走多远？",
    candidate: { subject: "机器人", evidence: initial, salience: "recent" } });
  assert.equal(friends.qq.owner.items.length, 1);
  await friends.close();
  now += 86_400_000;
  start();
  await turn("recall", later, { text: "你想做小机器人，先让它学走直线。" });
  await turn("bad-candidate", "我想学钢琴", { text: "听见了。", candidate: { subject: "钢琴", evidence: "已经买了" } });
  await turn("unavailable", "我打算画一朵花");
  if (process.argv.includes("--timeout")) {
    await turn("timeout", "我想画一颗星星");
    assert.ok(slowClosed);
    await Promise.race([slowClosed, once(AbortSignal.timeout(2000), "abort")]);
    assert.equal(lost, 1);
    await turn("recovery", "听得到吗", { text: "在呀。" });
  }
  assert.equal(friends.qq.owner.items.length, 1);
  const n = requests.length;
  const imagine = () => peer.request({ op: "idea", version: 1, optIn: true, id: randomBytes(32).toString("hex"),
    at: now, event: "picture", paintings: 4, boats: 2, skies: [1, 0], capability: 0, goal: 1, step: 2, attempts: 0 });
  assert.equal(await imagine(), null);
  assert.equal(requests.length, n);
  minimum = 62;
  const wish = { title: "顺着晚霞到另一片海", need: 2, aim: 1 };
  planned = { kind: "idea", output: wish };
  const received = await imagine();
  if (failure) throw failure;
  assert.deepEqual(received, wish);
  now += 5 * 3600_000;
  assert.equal(await imagine(), null);
  assert.equal(historyReads, 3);
  assert.equal(requests.length, n + 1);
  const { usage } = await peer.request({ op: "pulse" });
  assert.equal(usage.ideas, 1);
  assert.equal(usage.social, 0);
  assert.equal(usage.direct, n - 1);
  assert.match(await send("忘掉所有近况"), /已忘掉/);
  assert.deepEqual(friends.qq.owner.items, []);
  assert.equal(failure, undefined);
  console.log("Packaged peer passed", { calls: requests.length, closedSlowStreams: lost, historyReads, ideas: usage.ideas });
} finally {
  await friends?.close();
  await link?.close();
  server.closeAllConnections();
  server.close();
  await coordinator?.close();
  store?.close();
  rmSync(folder, { recursive: true, force: true });
}
