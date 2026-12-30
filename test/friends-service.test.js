import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Friendship, independentChange } from "../src/server/friends/service.js";
import { DAY } from "../src/server/friends/book.js";
import { newMaterial } from "../src/server/friends/ideas.js";
import { bind } from "../src/server/friends/private-files.js";
import { TideService } from "../src/server/tide/service.js";
import { emptyState } from "../src/server/tide/repository.js";
import { blankJournal } from "../src/server/tide/journal.js";

const start = +new Date(2026, 11, 16, 10);
const status = { lifeReady: true, lifeRead: 1, lifeActivity: "看海", lifeDays: 8, lifeBoats: 2, lifeArt: 3, lifeGames: 0 };

test("the album index, a changed picture and a reconnect can never start a conversation", () => {
  const before = { at: start, device: "one", status };
  const change = (data, more) => independentChange(before, {
    at: start + 60_000, device: "one", status: { ...status, ...data }, ...more,
  });
  assert.equal(change({ lifePage: 1, lifeArt: 4 }), undefined);
  assert.equal(change({ lifeBoats: 7 }), undefined);
  assert.equal(change({ lifeBoats: 3 }, { device: "two" }), undefined);
  assert.equal(change({ lifeBoats: 3 }, { at: start + DAY }), undefined);
  assert.equal(change({ lifeDays: 9, lifeGames: 1 }), undefined);
  assert.equal(change({ lifeReady: false, lifeGames: 1 }), undefined);
  assert.equal(change({ lifeRead: 2 }).event, "page");
  assert.equal(change({ lifeGames: 1 }).event, "game");
  assert.equal(change({ lifeBoats: 3 }).event, "boat");
});

async function fixture(t, { fresh = false, initial = {}, legacy = false, journal, proactive = true, policy = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "desk-friends-"));
  const trace = { time: start, mode: "social", on: true, status: { ...status, ...initial }, requests: [], ideas: [],
    views: [], sent: [], focused: false };
  const s = emptyState();
  s.policy = { ...s.policy, proactive, browser: true, clips: true, sources: ["nasa"], ...policy };
  if (legacy) s.messages = [1, 2].map(n => ({ id: randomUUID(), role: "fish", at: start - DAY * n,
    text: String(n), proactive: true, topic: "writing", origin: "deskRule" }));
  const now = () => trace.time;
  const tide = new TideService({
    now, store: { snapshot: () => ({ assistant: { focus: { status: trace.focused ? "focusing" : "idle" } } }) },
    repository: { load: async () => s, save: async () => {} }, journal: journal ?? (async () => blankJournal("off")),
    capabilities: async () => ({ model: false, browser: true }),
    find: async ({ interests }) => {
      trace.views.push(interests[0].id);
      return { id: "Moon_001", source: "nasa", topic: interests[0].id, title: "hidden desktop strings",
        author: "fixture", seconds: fresh ? 4 : 0, tint: "blue", cover: "" };
    },
  });
  await tide.start({ schedule: false });
  const hub = Object.assign(new EventEmitter(), {
    listDevices: () => trace.on ? [{ deviceId: trace.device ?? "board", connected: true, transports: ["usb"], compatibility: { compatible: true } }] : [],
    standaloneAgentCommand: async () => ({ ...trace.status, lastReply: "private voice turn", model: "other-model" }),
    offerInspiration: async (...args) => { trace.ideas.push(args); return true; },
  });
  const peer = {
    mode: () => trace.mode,
    request: async (request) => {
      if (request.op === "pulse") return { social: !trace.quiet, available: true, release: trace.release };
      trace.requests.push(request);
      if (request.op === "direct") return { text: "听到了" };
      if (trace.outcome) return trace.outcome;
      return { role: "fish", note: "浊蒂给纸船取名不沉号", keep: "star" };
    },
  };
  const events = {};
  const bot = () => ({
    start: async () => events.ready(), stop() {}, on: (event, fn) => { events[event] = fn; },
    sendText: async (target, text) => trace.sent.push({ target, text }),
  });
  const options = { dir, peer, tide, hub, now, bot };
  let friends = tide.friendship = new Friendship(options);
  t.after(async () => { await friends.close(); await tide.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    trace, tide, peer, hub, get friends() { return friends; },
    async chat(text, commandId = randomUUID()) {
      await tide.command({ action: "chat", commandId, engine: "workbuddy", text });
      await tide.idle();
    },
    async dm(content, messageId = randomUUID()) {
      await events.message({}, { kind: "c2c", senderId: "test_owner", messageId, content,
        timestamp: new Date(now()).toISOString(), replyTarget: { scope: "c2c", targetId: "test_owner", msgId: messageId } });
    },
    async step(diff = {}, ms = 60_000) { trace.time += ms; Object.assign(trace.status, diff); await friends.check(); },
    async reload() { await friends.close(); friends = tide.friendship = new Friendship(options); },
    async startQQ(role = "fish") {
      bind(dir, role, { appId: "100000", appSecret: "offline-fixture", owner: "test_owner" });
      friends.qq.refresh();
      await events.message({}, { kind: "c2c", senderId: "test_owner", messageId: "opt", content: "开启分享",
        timestamp: new Date(now()).toISOString(), replyTarget: { scope: "c2c", targetId: "test_owner", msgId: "opt" } });
    },
  };
}

test("daytime rest, night sleep and the rendered sleeping pose silence only the fish, even during focus", async t => {
  const f = await fixture(t);
  const { trace, tide } = f;
  await f.startQQ();
  await f.step();
  for (const [lifeActivity, lifePose, expected] of [["打盹", 15, "打盹"], ["睡觉", 6, "睡觉"], ["看海", 6, "睡觉"]]) {
    trace.focused = true;
    await f.step({ lifeActivity, lifePose, lifeRead: trace.status.lifeRead + 1 });
    assert.deepEqual(tide.view().presence, { state: "asleep", activity: expected });
    trace.focused = false;
    await tide.tick();
    await assert.rejects(tide.command({ action: "explore", commandId: randomUUID() }), /等她醒来/);
    assert.equal(tide.view().allowedVisit, false);
    await f.dm("近况");
    assert.equal(trace.sent.at(-1).text, "【状态】大肥鱼正在" + expected + "。");
    await f.dm("表情 小船");
    assert.equal(trace.sent.at(-1).text, "【状态】大肥鱼正在" + expected + "。");
  }
  await f.dm("留一句");
  await f.dm("再留一句");
  assert.equal(trace.sent.length, 8);
  assert.deepEqual(trace.views, []);
  assert.deepEqual(trace.requests, []);
  const signal = new AbortController().signal;
  const buddy = await f.friends.respond({ role: "buddy", id: "a".repeat(64), text: "嗨", signal });
  assert.equal(buddy.text, "听到了");
  assert.equal(trace.requests[0].world, null);
  await f.step({ lifeActivity: "伸懒腰", lifePose: 7, lifeRead: 5 });
  assert.equal(trace.requests.length, 1);
  await f.dm("醒了吗");
  assert.equal(trace.requests.at(-1).channel, undefined);
  assert.deepEqual(trace.requests.at(-1).turns.map(t => t.text), ["留一句", "再留一句"]);
  assert.equal(trace.requests.at(-1).world.activity, "伸懒腰");
  assert.equal(trace.sent.at(-1).text, "听到了");
});

test("a new sleep transition wins over a late model reply, a visit and a release invitation", async t => {
  const f = await fixture(t, { initial: { lifeInspiration: true } });
  const { trace, tide } = f;
  await f.startQQ();
  await f.step();
  const chat = Promise.withResolvers(), started = Promise.withResolvers();
  const request = f.peer.request;
  f.peer.request = (r, signal) => {
    if (r.op !== "direct") return request(r, signal);
    started.resolve(signal);
    return chat.promise;
  };
  const pending = f.dm("还在吗");
  const signal = await started.promise;
  trace.status.lifeActivity = "打盹";
  chat.resolve({ text: "迟到的回复" });
  await pending;
  assert.ok(signal.aborted);
  assert.match(trace.sent.at(-1).text, /^【状态】大肥鱼正在打盹/);
  assert.equal(trace.sent.length, 2);
  trace.release = { id: "b".repeat(64), at: trace.time, url: "https://github.com/fixture/package/releases/tag/1" };
  await f.step({ lifeRead: 2 });
  await f.step({ lifeActivity: "画画" });
  assert.equal(trace.requests.length, 0);
  const opened = Promise.withResolvers(), visit = Promise.withResolvers();
  tide.find = ({ signal }) => { opened.resolve(signal); return visit.promise; };
  await tide.command({ action: "explore", commandId: randomUUID() });
  const browser = await opened.promise;
  trace.status.lifeActivity = "睡觉";
  await tide.refreshLife(true);
  assert.ok(browser.aborted);
  visit.resolve({ source: "nasa", id: "late", topic: "space" });
  await tide.idle();
  assert.deepEqual(tide.view().finds, []);
  assert.deepEqual(tide.view().messages, []);
});

test("chat never trusts an old social sample or an ambiguous or disconnected board", async t => {
  const f = await fixture(t);
  const { tide, trace } = f;
  trace.mode = "direct";
  await f.step();
  assert.equal(tide.view().presence.activity, "看海");
  trace.status.lifeActivity = "打盹";
  await tide.command({ action: "chat", commandId: randomUUID(), engine: "workbuddy", text: "先别打扰" });
  await tide.idle();
  assert.equal(tide.view().snoozeUntil, trace.time + 3600000);
  assert.equal(tide.view().presence.state, "asleep");
  assert.deepEqual(tide.view().messages.map(m => [m.role, m.delivery]), [["me", "quiet"]]);
  await f.chat("近况");
  assert.deepEqual(tide.view().messages.map(m => [m.role, m.delivery]), [["me", "quiet"], ["me", "asleep"]]);
  trace.on = false;
  assert.deepEqual(tide.view().presence, { state: "unknown" });
  await f.startQQ();
  await f.dm("在吗");
  assert.match(trace.sent.at(-1).text, /没有送达/);
  trace.on = true;
  const [device] = f.hub.listDevices();
  f.hub.listDevices = () => [device, { ...device, deviceId: "other" }];
  assert.deepEqual(await tide.refreshLife(), { state: "unknown" });
  assert.equal(trace.requests.length, 0);
});

test("concurrent status reads never pile up on USB or apply a late sample across a reconnect", async t => {
  const { hub, tide, trace } = await fixture(t);
  const wait = Promise.withResolvers();
  let calls = 0;
  hub.standaloneAgentCommand = async (id, command) => {
    assert.equal(id, "board");
    assert.equal(command, "agent.status");
    ++calls;
    return wait.promise;
  };
  const readers = Array.from({ length: 8 }, () => tide.refreshLife(true));
  assert.equal(calls, 1);
  trace.on = false;
  await tide.refreshLife();
  trace.on = true;
  wait.resolve(status);
  for (const p of await Promise.all(readers)) assert.deepEqual(p, { state: "unknown" });
  assert.equal((await tide.refreshLife()).state, "awake");
  assert.equal(calls, 2);
  trace.time += 16_000;
  assert.equal(tide.view().presence.state, "unknown");
});

test("a slow final USB read hides the online light and retries only status, preserving a single paid turn", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const { tide, hub, trace } = f;
  const late = Promise.withResolvers(), started = Promise.withResolvers();
  let calls = 0;
  hub.standaloneAgentCommand = async (device, command) => {
    assert.equal(command, "agent.status");
    ++calls;
    if (calls === 2) { started.resolve(); return late.promise; }
    return { ...status, lifeActivity: calls === 1 ? "喝茶" : "读书" };
  };
  const turn = f.chat("嗨");
  await started.promise;
  const quick = tide.refreshLife();
  trace.time += 2100;
  t.mock.timers.tick(2100);
  assert.deepEqual(await quick, { state: "unknown" });
  assert.equal(calls, 2);
  assert.equal(tide.view().messages.length, 1);
  late.resolve({ ...status, lifeActivity: "画画" });
  await turn;
  assert.equal(trace.requests.length, 1);
  assert.equal(calls, 3);
  assert.equal(tide.view().presence.activity, "读书");
  assert.equal(tide.view().messages.at(-1).origin, "workbuddy");
});

test("one failed read can recover, but sleep, a second failure or USB loss always veto the reply", async t => {
  for (const outcome of ["awake", "sleep", "failure", "unplug", "late-sleep"]) {
    const f = await fixture(t);
    const { tide, hub, trace } = f;
    let calls = 0;
    hub.standaloneAgentCommand = async () => {
      if (++calls === 1) return status;
      if (calls === 2) {
        if (outcome === "late-sleep") {
          trace.time += 2200;
          return { ...status, lifeActivity: "睡觉" };
        }
        hub.emit("deviceDisconnected", { transport: outcome === "unplug" ? "usb" : "ble" });
        throw Error("USB status timeout");
      }
      if (outcome === "failure") throw Error("still late");
      return outcome === "sleep" ? { ...status, lifeActivity: "打盹" } : status;
    };
    await f.chat("测试");
    assert.equal(trace.requests.length, 1);
    assert.equal(calls, ["unplug", "late-sleep"].includes(outcome) ? 2 : 3);
    const messages = tide.view().messages;
    assert.equal(messages.length, outcome === "awake" ? 2 : 1);
    if (outcome !== "awake") assert.equal(messages[0].delivery, outcome === "sleep" ? "waiting" : "unknown");
    assert.equal(hub.listenerCount("deviceDisconnected"), 1);
    await f.reload();
    assert.equal(hub.listenerCount("deviceDisconnected"), 1);
  }
});

test("Tide follows a change of subject through the same direct lane, never submitting legacy text or local commands", async t => {
  const f = await fixture(t, { legacy: true });
  const { tide, trace } = f;
  trace.mode = "direct";
  assert.equal(tide.view().direct, "workbuddy");
  const [old] = tide.view().messages;
  await assert.rejects(tide.command({ action: "chat", text: "旧窗口的草稿", commandId: randomUUID() }), /刷新/);
  await f.chat("我今天用了哪些软件？");
  await f.chat("请帮我打开浏览器");
  await f.chat("你现在在做什么呀？");
  assert.match(tide.view().messages.at(-1).text, /正在看海/);
  assert.equal(trace.requests.length, 0);
  f.peer.request = async r => {
    trace.requests.push(r);
    return { text: trace.requests.length === 1 ? "原来你在做 Agent。" : "那我去画一朵歪歪的云。" };
  };
  const id = randomUUID();
  await f.chat("我在做 Agent！", id);
  await f.chat("我在做 Agent！", id);
  trace.status.lifeActivity = "画画";
  await f.chat("我更希望你做好自己，想做什么都行");
  assert.equal(trace.requests.length, 2);
  const [one, two] = trace.requests;
  assert.equal(one.op, "direct");
  assert.equal(one.channel, "tide");
  assert.equal(one.role, "fish");
  assert.match(one.id, /^[a-f0-9]{64}$/);
  assert.notEqual(one.id, two.id);
  assert.deepEqual(one.turns, []);
  assert.deepEqual(two.turns, [{ from: "you", text: one.text }, { from: "fish", text: "原来你在做 Agent。" }]);
  assert.deepEqual(two.world, { activity: "画画", boats: 2, paintings: 3 });
  assert.doesNotMatch(JSON.stringify(trace.requests), /旧窗口|软件|打开浏览器|private voice|other-model/);
  const messages = tide.view().messages;
  assert.deepEqual(messages[0], old);
  assert.equal(messages.at(-4).topic, "code");
  assert.equal(messages.at(-1).text, "那我去画一朵歪歪的云。");
  assert.equal(messages.at(-1).origin, "workbuddy");
  assert.match(messages.at(-1).explanation, /WorkBuddy/);
  await f.chat("上面这句怎么来的？");
  assert.match(tide.view().messages.at(-1).text, /WorkBuddy/);
  assert.equal(trace.requests.length, 2);
});

test("sleeping messages stay local until the next explicit turn, with a one-day and four-line limit", async t => {
  const f = await fixture(t, { initial: { lifeActivity: "睡觉" }, proactive: false });
  const { trace, tide } = f;
  for (const n of [1, 2, 3, 4, 5]) await f.chat("第" + n + "句");
  assert.deepEqual(tide.view().messages.map(m => m.delivery), ["asleep", "waiting", "waiting", "waiting", "waiting"]);
  assert.ok(tide.view().messages.every(m => m.role === "me"));
  await f.step({ lifeActivity: "读书" });
  await tide.tick();
  assert.equal(trace.requests.length, 0);
  await f.chat("早安");
  assert.deepEqual(trace.requests[0].turns.map(t => t.text), ["第2句", "第3句", "第4句", "第5句"]);
  trace.time += DAY;
  await f.chat("又是新的一天");
  assert.deepEqual(trace.requests[1].turns, []);
});

test("a busy model, duplicates, interrupted replies and revocation never produce a fake answer or retry", async t => {
  const f = await fixture(t, { proactive: false });
  const { tide, trace } = f;
  await f.chat("今天忙什么");
  await f.chat("那明天呢");
  assert.equal(tide.view().messages.at(-1).delivery, "unanswered");
  assert.equal(tide.view().messages.filter(m => m.role === "fish").length, 1);
  let calls = 0;
  f.peer.request = async () => { calls++; return null; };
  await f.chat("试一下");
  assert.equal(tide.view().messages.at(-1).delivery, "unanswered");
  const answered = Promise.withResolvers(), started = Promise.withResolvers();
  f.peer.request = async () => { ++calls; started.resolve(); return answered.promise; };
  const late = f.chat("该睡啦");
  await started.promise;
  trace.status.lifeActivity = "打盹";
  answered.resolve({ text: "已睡着时不应投递" });
  await late;
  assert.equal(tide.view().messages.at(-1).delivery, "waiting");
  trace.status.lifeActivity = "看海";
  trace.mode = "off";
  await f.chat("不许调用模型");
  assert.equal(tide.view().direct, "off");
  assert.equal(tide.view().messages.at(-1).delivery, "off");
  await tide.tick();
  assert.equal(calls, 2);
  assert.deepEqual(tide.view().messages.filter(m => m.role === "fish").map(m => m.text), ["听到了"]);
});

test("a meeting changes the next independent exploration and a new painting cannot talk back", async t => {
  const solo = await fixture(t), met = await fixture(t, { initial: { lifeInspiration: true } });
  for (const f of [solo, met]) {
    await f.step();
    await f.step(f === solo ? {} : { lifeBoats: 3 });
    await f.step({ lifeArt: 4 });
    await f.tide.tick();
  }
  assert.equal(solo.trace.requests.length, 0);
  assert.notEqual(solo.trace.views[0], "space");
  assert.deepEqual(met.trace.views, ["space"]);
  assert.equal(met.trace.requests.length, 1);
  assert.deepEqual(met.trace.ideas, [["board", 3, "star"]]);
  assert.equal(met.trace.requests[0].event, "boat");
  assert.deepEqual(Object.keys(met.trace.requests[0]).sort(), ["at", "event", "id", "op", "past"]);
  await met.reload();
  await met.step();
  assert.equal(met.trace.requests.length, 1);
  assert.equal(met.friends.topic(), "space");
  const question = { text: "还记得船吗", id: "f".repeat(64), turns: [], signal: new AbortController().signal };
  for (const role of ["fish", "buddy"]) await met.friends.respond({ ...question, role });
  assert.match(met.trace.requests[1].past[0], /不沉号/u);
  assert.deepEqual(met.trace.requests[2].past, []);
  assert.equal(met.trace.requests[2].world, null);
  assert.doesNotMatch(JSON.stringify(met.trace.requests), /private voice|other-model|hidden desktop/);
  await met.step({}, 4 * DAY);
  assert.equal(met.friends.topic(), null);
});

test("old firmware receives no commands and permission loss during inference suppresses effects and queued catch-up", async t => {
  const f = await fixture(t);
  await f.step();
  await f.step({ lifeBoats: 3 });
  assert.equal(f.trace.requests.length, 1);
  assert.deepEqual(f.trace.ideas, []);
  const late = Promise.withResolvers();
  f.trace.outcome = late.promise;
  const run = f.step({ lifeGames: 1, lifeInspiration: true });
  await new Promise(resolve => setImmediate(resolve));
  f.trace.mode = "direct";
  late.resolve({ role: "fish", note: "撤回", keep: "whale" });
  await run;
  assert.equal(f.friends.topic(), null);
  assert.deepEqual(f.trace.ideas, []);
  await f.step({ lifeGames: 2 });
  f.trace.mode = "social";
  await f.step();
  assert.equal(f.trace.requests.length, 2);
  assert.equal(f.friends.topic(), "space");
  f.trace.focused = true;
  await f.step({ lifeGames: 3 });
  assert.equal(f.trace.requests.length, 2);
});

test("old unread notifications cannot prevent opt-in QQ video sharing, and local evidence stays private", async t => {
  for (const fresh of [true, false]) {
    const f = await fixture(t, { legacy: true, fresh });
    await f.startQQ();
    await f.step({}, 180_000);
    await f.tide.tick();
    assert.equal(f.trace.sent.length, 2);
    const share = f.trace.sent[1];
    assert.equal(share.target.msgId, undefined);
    assert.match(share.text, /https:\/\/images.nasa.gov\/details\/Moon_001/u);
    assert.doesNotMatch(share.text, /hidden desktop|fixture|private voice/u);
    assert.equal(share.text.includes("看了一小段"), fresh);
    assert.equal(f.trace.requests.length, 0);
  }
});

test("desktop do-not-disturb vetoes a QQ share even if it began as an independent browser visit", async t => {
  const f = await fixture(t);
  await f.startQQ();
  await f.step({}, 180_000);
  f.trace.quiet = true;
  await f.tide.tick();
  assert.equal(f.trace.views.length, 1);
  assert.equal(f.trace.sent.length, 1);
  assert.equal(f.trace.requests.length, 0);
});

test("a volunteered topic may reach the owner from the actual speaker, never the dialogue or a third request", async t => {
  for (const [role, event, idea, enabled, expected] of [
    ["buddy", { lifeGames: 1 }, "whale", true, "鲸鱼"],
    ["fish", { lifeRead: 2 }, "light", true, "灯塔"],
    ["fish", { lifeGames: 1 }, "light", true, null],
    ["buddy", { lifeGames: 1 }, "whale", false, null],
    ["buddy", { lifeBoats: 3 }, "__proto__", true, null],
  ]) {
    const f = await fixture(t, { proactive: enabled });
    await f.startQQ(role);
    await f.step();
    f.trace.outcome = { role: "fish", note: "她私下说的话", keep: "whale", share: { role, idea, text: "原始对话" } };
    await f.step(event);
    assert.equal(f.trace.requests.length, 1);
    assert.equal(f.trace.sent.length, expected ? 2 : 1);
    if (expected) {
      const share = f.trace.sent.at(-1);
      assert.ok(share.text.includes(expected));
      assert.doesNotMatch(share.text, /私下|原始|test_owner/);
      assert.equal(share.target.msgId, undefined);
      assert.equal(f.tide.view().status, "cooldown");
      assert.equal(f.tide.view().messages.length, 0);
    }
  }
});

test("a fish QQ question about today only returns categories from fresh authorized observations", async t => {
  const f = await fixture(t, { journal: async () => ({ status: "ready", updatedAt: start, apps: [],
    sites: [{ host: "never-share.example", title: "私人鲸鱼项目", seconds: 420 }] }) });
  const ask = () => f.friends.respond({ text: "我的近况", role: "fish", signal: new AbortController().signal });
  const response = await ask();
  assert.match(response.text, /自然/u);
  assert.doesNotMatch(response.text, /私人|never-share|420/);
  f.trace.mode = "off";
  assert.doesNotMatch((await ask()).text, /自然/u);
  f.trace.mode = "social";
  f.trace.time += 9 * 60_000;
  assert.doesNotMatch((await ask()).text, /自然/u);
  assert.equal(f.trace.requests.length, 0);
});

test("only a fresh public discovery can invite a friend, one time, without sending the URL to the model", async t => {
  const f = await fixture(t);
  const release = { id: "a".repeat(64), at: start + 60_000, url: "http://127.0.0.1/private" };
  f.trace.release = release;
  await f.step();
  assert.equal(f.trace.requests.length, 0);
  release.url = "https://github.com/fixture/package/releases/tag/1.0";
  await f.step();
  await f.step();
  assert.equal(f.trace.requests.length, 1);
  assert.equal(f.trace.requests[0].event, "release");
  assert.ok(!Object.hasOwn(f.trace.requests[0], "url"));
  assert.deepEqual(f.trace.sent, []);
});

function recallPeer(f) {
  const recorded = [];
  const original = f.peer.request;
  f.peer.request = async (request, signal) => {
    if (request.op === "pulse") return { ...await original(request,signal), recall: 1 };
    if (request.op !== "direct") return original(request,signal);
    recorded.push(request);
    const subject = request.text.match(/机器人|几何节点|电机|钢琴|手术|旧项目/)?.[0];
    const candidate = subject && { subject, evidence: request.text, salience: "recent" };
    return { text: "听到了" + recorded.length, candidate };
  };
  return recorded;
}

test("authorized QQ memories survive unrelated turns and restart, corrections remove only their own source", async t => {
  const f = await fixture(t, { policy: { browser: false } });
  const seen = recallPeer(f);
  await f.startQQ();
  await f.dm("我在做旧项目");
  assert.equal(seen[0].recall, undefined);
  await f.dm("开启记忆");
  await f.dm("我想做个机器人");
  assert.equal(seen.at(-1).recall.propose, true);
  for (let i = 0; i < 5; i++) await f.dm("听海浪" + i);
  assert.doesNotMatch(JSON.stringify(seen.at(-1)), /机器人|旧项目/);
  await f.reload();
  f.friends.qq.refresh();
  f.trace.time += DAY;
  await f.dm("还记得我想做什么？");
  assert.deepEqual(seen.at(-1).recall.facts, ["我想做个机器人"]);
  assert.deepEqual(seen.at(-1).turns, []);
  await f.dm("我选好了电机");
  await f.dm("你记得什么");
  assert.match(f.trace.sent.at(-1).text, /电机.*长期兴趣/);
  f.trace.time += DAY;
  await f.dm("我终于让机器人走起来了");
  await f.dm("我正在练钢琴");
  await f.dm("你记得什么");
  assert.match(f.trace.sent.at(-1).text, /走起来了.*深刻印象/);
  await f.dm("忘掉钢琴");
  await f.dm("你怎么知道的");
  assert.match(f.trace.sent.at(-1).text, /这里告诉我的.*机器人/);
  await f.dm("清空对话");
  await f.chat("机器人");
  assert.equal(seen.at(-1).recall, undefined);
  await f.dm("我说的是朋友的项目");
  await f.dm("机器人");
  assert.deepEqual(seen.at(-1).recall.facts, []);
  assert.deepEqual(seen.at(-1).turns, []);
  assert.doesNotMatch(JSON.stringify(f.friends.book.get("qq:fish:recollections")), /电机|钢琴|机器人/);
  await f.reload();
  f.friends.qq.refresh();
  await f.dm("你记得什么");
  assert.match(f.trace.sent.at(-1).text, /没有/);
});

test("a named QQ question or correction cannot pick up a different recent topic", async t => {
  const f = await fixture(t);
  const seen = recallPeer(f);
  await f.startQQ();
  await f.dm("开启记忆");
  await f.dm("我想做机器人");
  await f.dm("我在学钢琴");
  f.trace.time += DAY;
  await f.dm("还记得我在学钢琴吗？");
  assert.deepEqual(seen.at(-1).turns, []);
  assert.deepEqual(seen.at(-1).recall.facts, ["我在学钢琴"]);
  await f.dm("还记得上次的吉他吗？");
  assert.deepEqual(seen.at(-1).recall.facts, []);
  await f.dm("你记错了，吉他不是我在学");
  await f.dm("我说的是朋友的项目");
  assert.deepEqual(f.friends.qq.owner.items.map(m => m.subject), ["机器人", "钢琴"]);
  await f.dm("机器人不是我做的");
  await f.dm("你记错了，吉他不是我在学");
  assert.deepEqual(f.friends.qq.owner.items.map(m => m.subject), ["钢琴"]);
  await f.dm("还记得我上次想做什么吗？");
  assert.deepEqual(seen.at(-1).recall.facts, ["我在学钢琴"]);
  assert.deepEqual(seen.at(-1).turns, []);
});

test("stopping questions or closing a named QQ topic is local and survives a restart", async t => {
  const f = await fixture(t);
  const seen = recallPeer(f);
  await f.startQQ();
  await f.dm("开启记忆");
  await f.dm("开启问候");
  await f.dm("我想做机器人");
  await f.dm("我在学钢琴");
  f.trace.time += DAY;
  const lead = f.friends.qq.greeting();
  assert.match(lead.text, /钢琴/);
  await f.dm("这件事别再问");
  assert.equal(await f.friends.qq.greet(lead), false);
  f.trace.time += DAY;
  assert.match(f.friends.qq.greeting().text, /机器人/);
  await f.dm("机器人已经做完了");
  await f.reload();
  f.friends.qq.refresh();
  f.trace.time += DAY;
  assert.equal(f.friends.qq.greeting(), undefined);
  assert.deepEqual(f.friends.qq.owner.items.map(m => [m.subject, m.closed, m.muted]),
    [["机器人", true, false], ["钢琴", true, true]]);
  await f.dm("别再问机器人了");
  assert.equal(f.friends.qq.owner.items[0].muted, true);
  assert.equal(seen.length, 2);
});

test("one explicit QQ note while paused cannot inherit an inactive topic or its importance", async t => {
  const f = await fixture(t);
  const seen = recallPeer(f);
  await f.startQQ();
  await f.dm("开启记忆");
  await f.dm("我终于让机器人走起来了");
  await f.dm("停止记忆");
  await f.dm("只记这件：我在调试电机");
  await f.dm("你记得什么");
  assert.match(f.trace.sent.at(-1).text, /我在调试电机.*近况/);
  assert.doesNotMatch(f.trace.sent.at(-1).text, /机器人|深刻印象/);
  await f.reload();
  f.friends.qq.refresh();
  f.trace.time += DAY;
  await f.dm("还记得机器人吗");
  assert.equal(seen.at(-1).recall, undefined);
  await f.dm("还记得我在调试电机吗");
  assert.deepEqual(seen.at(-1).recall, { version: 1, facts: ["我在调试电机"], propose: false });
  await f.dm("开启记忆");
  assert.equal(f.friends.qq.owner.items[0].evidence, "我终于让机器人走起来了");
});

test("a new QQ subject stays separate and forgetting removes shared details after reopening", async t => {
  const f = await fixture(t);
  const seen = recallPeer(f);
  await f.startQQ();
  await f.dm("开启记忆");
  await f.dm("我想做机器人");
  await f.dm("我在练钢琴，想给机器人弹首歌");
  assert.deepEqual(f.friends.qq.owner.items.map(m => m.subject), ["机器人", "钢琴"]);
  await f.dm("忘掉机器人");
  await f.reload();
  f.friends.qq.refresh();
  assert.doesNotMatch(JSON.stringify(f.friends.book.get("qq:fish:recollections")), /机器人/);
  assert.deepEqual(f.friends.qq.owner.items.map(m => m.subject), ["钢琴"]);
  await f.dm("还记得钢琴吗？");
  assert.deepEqual(seen.at(-1).turns, []);
  assert.deepEqual(seen.at(-1).recall.facts, ["你提过的钢琴"]);
});

test("forgetting a detail never deletes a different QQ topic or guesses from an association", async t => {
  const f = await fixture(t);
  recallPeer(f);
  await f.startQQ();
  await f.dm("开启记忆");
  await f.dm("我在练钢琴，想给机器人弹首歌");
  await f.dm("忘掉机器人");
  await f.dm("你记得什么");
  assert.match(f.trace.sent.at(-1).text, /钢琴/);
  assert.doesNotMatch(f.trace.sent.at(-1).text, /机器人/);
  await f.dm("我在做机器人");
  await f.dm("忘掉电机");
  assert.deepEqual(f.friends.qq.owner.items.map(m => m.subject), ["钢琴", "机器人"]);
  await f.dm("机器人已经完成了？");
  assert.equal(f.friends.qq.owner.items.at(-1).closed, false);
});

test("old peers, fabricated evidence, one-time consent, held messages and in-flight forgetting", async t => {
  const f = await fixture(t);
  await f.startQQ();
  await f.dm("开启记忆");
  await f.dm("我在做机器人");
  assert.equal(f.trace.requests[0].recall, undefined);
  assert.equal(f.friends.qq.owner.items.length, 0);
  const seen = recallPeer(f);
  await f.dm("我明天手术");
  assert.equal(seen.at(-1).recall.propose, false);
  await f.dm("我的密码是机器人123456");
  assert.equal(seen.at(-1).recall.propose, false);
  await f.dm("朋友说他在学钢琴");
  assert.equal(seen.at(-1).recall.propose, false);
  f.trace.status.lifeActivity = "睡觉";
  await f.dm("我在做机器人");
  f.trace.status.lifeActivity = "画画";
  await f.dm("睡得好吗？");
  assert.equal(f.friends.qq.owner.items.length, 0);
  await f.dm("停止记忆");
  await f.dm("只记这件：我想弹钢琴");
  await f.dm("钢琴有什么练法？");
  assert.deepEqual(seen.at(-1).recall, {version:1, facts:["我想弹钢琴"],propose:false});
  const original = f.peer.request;
  f.peer.request = async r => r.op === "pulse" ? { recall:1 } :
    { text:"合法回答", candidate:{subject:"机器人",evidence:"我买了机器人",salience:"recent"} };
  await f.dm("开启记忆");
  await f.dm("我想做个机器人");
  assert.equal(f.trace.sent.at(-1).text, "合法回答");
  assert.equal(f.friends.qq.owner.items.length, 1);
  const wait = Promise.withResolvers(), started = Promise.withResolvers();
  f.peer.request = (r, signal) => {
    if (r.op !== "direct") return original(r, signal);
    started.resolve(signal);
    return wait.promise;
  };
  const pending = f.dm("我正在做机器人");
  const signal = await started.promise;
  await f.dm("忘掉所有近况");
  assert.equal(signal.aborted, true);
  wait.resolve({ text:"迟到", candidate:{subject:"机器人",evidence:"我正在做机器人",salience:"recent"} });
  await pending;
  assert.equal(f.friends.qq.owner.items.length, 0);
  assert.doesNotMatch(f.trace.sent.at(-1).text, /迟到/);
});

test("a QQ follow-up outranks a video with the local inbox closed and a fresh desktop category stays private", async t => {
  let total = 0;
  const f = await fixture(t, { legacy: true, policy: { apps: true }, journal: async (_, now) => ({
    status:"ready",updatedAt:now,apps:[{name:"Blender-敏感原文",seconds:total}],sites:[],
  }) });
  recallPeer(f);
  await f.startQQ();
  await f.dm("开启记忆");
  await f.dm("开启问候");
  await f.dm("开启桌面线索");
  await f.dm("最近学几何节点，想让一排窗户逐个亮起来");
  f.trace.focused = true;
  f.trace.time += DAY;
  await f.tide.tick();
  total = 30;
  f.trace.time += 60_000;
  await f.tide.tick();
  assert.ok(f.trace.sent.every(s => s.target.msgId));
  f.trace.focused = false;
  await f.tide.tick();
  const posts = () => f.trace.sent.filter(s => !s.target.msgId);
  assert.deepEqual(posts().map(s=>s.text), ["上次那排窗户，后来能一盏一盏亮了吗？"]);
  assert.equal(f.tide.view().messages.length, 2);
  assert.equal(f.tide.view().status, "unread");
  assert.equal(f.friends.qq.canShare("fish"), false);
  f.trace.time += 2 * DAY;
  await f.dm("这件事别问了");
  f.trace.time += 15 * 60_000;
  await f.tide.tick();
  f.trace.time += 60_000;
  total += 30;
  await f.tide.tick();
  assert.ok(posts().every(s => !s.text.includes("敏感原文")));
  assert.equal(posts().filter(s=>s.text.includes("窗户")).length,1);
});

test("seven closed-inbox days keep the QQ cap with new activity, quiet gaps and no desktop titles", async t => {
  for (const [app, enabled, answer] of [["Blender",true,true],["Xcode",true,true],["Xcode",true,false],["Xcode",false,true]]) {
    let total = 0;
    const f = await fixture(t, { legacy:true, policy:{apps:true},journal:async (_,now) => ({
      status:"ready",updatedAt:now,apps:[{name:app + " 私人文件",seconds:total}],sites:[],
    }) });
    await f.startQQ();
    await f.dm("开启问候");
    if (enabled) await f.dm("开启桌面线索");
    f.tide.find = async ({interests}) => {
      const index = f.trace.views.push(interests[0].id);
      return { id:"Video" + index, source:"nasa", topic:interests[0].id, title:"Fixture", author:"Fixture",
        seconds:4,cover:"",tint:"blue" };
    };
    const posts = [];
    for (let d=0;d<7;d++) {
      total = 0;
      for (let minute=1;minute<=720;minute++) {
        f.trace.time = start + d * DAY + minute * 60_000;
        if (minute % 120 < 65) total += 53;
        const count = f.trace.sent.length;
        await f.tide.tick();
        for (const p of f.trace.sent.slice(count)) {
          assert.equal(p.target.msgId, undefined);
          assert.doesNotMatch(p.text,/私人文件|Blender|Xcode|Fixture/);
          assert.ok(!posts.length || f.trace.time - posts.at(-1).at >= DAY);
          posts.push({at:f.trace.time,text:p.text});
          if (answer) await f.dm("帮助");
        }
      }
    }
    const questions = posts.filter(p=>!p.text.includes("https://"));
    assert.equal(f.trace.views.length, 28);
    assert.equal(posts.length,answer ? 7 : 2);
    assert.equal(questions.length,enabled ? answer ? 4 : 1 : 0);
    if (enabled) assert.match(questions[0].text, app==="Blender" ? /动画/ : /编程/);
    assert.equal(new Set(questions.map(q=>q.text)).size, questions.length);
    t.diagnostic([app, enabled, answer, f.trace.views.length, questions.length, posts.length-questions.length].join(" "));
  }
});

const modern = { lifeApi: 1, lifeCanSave: true, lifeCommitted: 41, lifeStoreError: 0, lifeRevision: 0, lifeAgreement: 0 };
const askForPair = "下次翻贝壳，最后一对留给我。";

function pairedRoom(f) {
  const trace = f.trace, s = trace.status;
  Object.assign(s, modern);
  const ops = [];
  let event, until;
  f.hub.lifeAction = async (device, op, args) => {
    ops.push({ device, op, args });
    const reply = saved => ({ saved, generation: s.lifeCommitted, matched: event === args.event, event,
      state: s.lifeAgreement, revision: s.lifeRevision, until });
    if (op === "query") return reply(false);
    assert.equal(args.expected, s.lifeRevision);
    assert.equal(args.at, Math.floor(trace.time / 1000));
    if (op === "reserve") {
      event = args.event;
      until = args.at + 36 * 3600;
      s.lifeRevision++;
      s.lifeAgreement = 1;
    } else {
      assert.equal(op, "release");
      assert.equal(args.event, event);
      s.lifeAgreement = 5;
    }
    s.lifeCommitted++;
    if (trace.lost === op) throw new Error("ack lost");
    return reply(true);
  };
  return { ops, last: () => trace.sent.at(-1).text };
}

test("a question about reserving or canceling cards cannot write to the room", async t => {
  const f = await fixture(t);
  const { ops } = pairedRoom(f);
  await f.startQQ();
  await f.dm("开启留牌");
  await f.dm("留牌？");
  assert.deepEqual(ops, []);
  await f.dm("下次把最后一对留给我好吗？");
  assert.deepEqual(ops.map(o => o.op), ["reserve"]);
  await f.dm("取消留牌？");
  await f.dm("关闭留牌？");
  assert.deepEqual(ops.map(o => o.op), ["reserve"]);
  await f.dm("留牌进度？");
  await f.dm("取消留牌。");
  assert.deepEqual(ops.map(o => o.op), ["reserve", "query", "query", "release"]);
  assert.equal(f.trace.requests.length, 0);
});

test("only a fresh opt-in and matching committed receipt can promise a pair, then ask the original event", async t => {
  const f = await fixture(t);
  const { trace } = f;
  const { ops, last } = pairedRoom(f);
  await f.startQQ();
  await f.dm(askForPair);
  assert.match(last(), /先发「开启留牌」/);
  assert.equal(ops.length, 0);
  await f.dm("开启留牌");
  for (const state of [{ lifeApi: undefined }, { lifeActivity: "睡觉" }, { lifeStoreError: 5 }, { lifeCanSave: false }]) {
    Object.assign(trace.status, modern, { lifeActivity: "看海" }, state);
    await f.dm(askForPair);
    assert.doesNotMatch(last(), /最后一对留给你/);
  }
  assert.equal(ops.length, 0);
  Object.assign(trace.status, modern);
  await f.dm(askForPair, "same");
  assert.match(last(), /好，下一局要是开了，最后一对留给你/);
  assert.deepEqual(Object.keys(ops[0].args).sort(), ["at", "event", "expected"]);
  await f.dm(askForPair, "same");
  await f.dm(askForPair);
  await f.reload();
  f.friends.qq.refresh();
  await f.step({ lifeAgreement: 3, lifeCommitted: 43 }, DAY);
  await f.dm("留牌进度");
  assert.match(last(), /点小屋里的贝壳相框/);
  await f.step({ lifeAgreement: 4, lifeCommitted: 44 });
  await f.dm("留好了吗？");
  assert.match(last(), /你翻出了最后一对/);
  assert.deepEqual(ops.map(o => o.op), ["reserve", "query", "query", "query"]);
  assert.ok(ops.every(o => o.args.event === ops[0].args.event));
  assert.equal(trace.requests.length, 0);
});

test("both missing acknowledgements reconcile by query, independent of social permission and after restart", async t => {
  const f = await fixture(t);
  const { trace } = f;
  const { ops, last } = pairedRoom(f);
  await f.startQQ();
  trace.mode = "off";
  await f.dm("开启留牌");
  trace.lost = "reserve";
  await f.dm(askForPair);
  assert.match(last(), /还没有核实/);
  await f.reload();
  f.friends.qq.refresh();
  await f.step();
  assert.deepEqual(ops.map(o => o.op), ["reserve", "query"]);
  trace.on = false;
  await f.dm("不用等我了");
  assert.match(last(), /已记下取消请求/);
  trace.on = true;
  trace.lost = "release";
  await f.step({ lifeActivity: "睡觉" });
  trace.device = "different";
  await f.step({ lifeActivity: "画画" });
  assert.equal(ops.length, 2);
  trace.device = "board";
  await f.step();
  await f.reload();
  f.friends.qq.refresh();
  await f.step();
  await f.dm("留牌进度");
  assert.match(last(), /已经取消/);
  assert.deepEqual(ops.map(o => o.op), ["reserve", "query", "query", "release", "query"]);
  assert.ok(ops.every(o => o.args.event === ops[0].args.event));
  assert.equal(trace.requests.length, 0);
});

test("revoking with an outstanding pair checks only the old event, never a newer game", async t => {
  const f = await fixture(t);
  const { trace } = f;
  const { ops, last } = pairedRoom(f);
  await f.startQQ();
  await f.dm("开启留牌");
  await f.dm(askForPair);
  trace.on = false;
  await f.dm("关闭留牌");
  assert.match(last(), /已关闭留牌.*取消请求/);
  trace.on = true;
  await f.step({ lifeRevision: 2, lifeAgreement: 1, lifeCommitted: 60 });
  assert.deepEqual(ops.map(o => o.op), ["reserve", "query"]);
  assert.equal(trace.status.lifeAgreement, 1);
  await f.dm(askForPair);
  assert.match(last(), /开启留牌/);
  assert.equal(trace.requests.length, 0);
});

test("a late reserve confirmation cannot overtake an explicit cancellation or be used as a chat turn", async t => {
  const f = await fixture(t);
  const { ops, last } = pairedRoom(f);
  await f.startQQ();
  await f.dm("开启留牌");
  const apply = f.hub.lifeAction;
  const arrived = Promise.withResolvers(), unblock = Promise.withResolvers();
  f.hub.lifeAction = async (...args) => {
    const value = await apply(...args);
    if (args[1] === "reserve") { arrived.resolve(); await unblock.promise; }
    return value;
  };
  const pending = f.dm(askForPair);
  await arrived.promise;
  await f.dm("不用等我了");
  assert.match(last(), /取消请求/);
  unblock.resolve();
  await pending;
  await f.step();
  assert.deepEqual(ops.map(o => o.op), ["reserve", "query", "release"]);
  assert.equal(f.trace.sent.some(m => m.text.includes("好，下一局")), false);
  assert.equal(f.trace.requests.length, 0);
});

test("project replies separate one completed craft and an unfulfilled wish and never enter the peer prompt", async t => {
  const f = await fixture(t, { initial: { ...modern, lifeGoal: 2, lifeStep: 6, lifeOutcome: 2, lifeDream: "去看看海的另一边", lifeNeed: 2 } });
  await f.startQQ();
  await f.dm("你的打算");
  assert.match(f.trace.sent.at(-1).text, /星光.*第 2 艘纸船做到了.*还做不到/);
  assert.deepEqual(f.trace.requests, []);
  await f.dm("最近好吗");
  assert.deepEqual(f.trace.requests[0].world, { activity: "看海", boats: 2, paintings: 3 });
  assert.ok(!JSON.stringify(f.trace.requests).includes("海的另一边"));
});

const workshop = { ...modern, lifeQuiet: true, lifeOpenIdea: true, lifeUptimeMs: 10_000, lifeChange: 8,
  lifeChangedAt: start / 1000 - 45, lifeMaterial: 2, lifeSkies: 0x22, lifeGoal: 1, lifeStep: 2, lifeAttempts: 0 };
const proposal = { title: "带着小船去找长夜", aim: 2, need: 2 };
async function studio(t, { opt = true, compatible = true, active = true } = {}) {
  const f = await fixture(t, { initial: workshop });
  const { trace } = f;
  const writes = [];
  await f.startQQ();
  if (opt) await f.dm("开启独处构思");
  const other = f.peer.request;
  f.peer.request = async (req, signal) => {
    if (req.op === "pulse") return { ...await other(req, signal), ideas: compatible ? 1 : undefined,
      usage: { encounters: trace.encounters ?? 0, social: 0 } };
    if (req.op !== "idea") return other(req, signal);
    trace.requests.push(req);
    return trace.answerIdea ? trace.answerIdea(signal) : proposal;
  };
  f.hub.lifeAction = async (...data) => { writes.push(data); return { saved: true }; };
  if (active) await f.step({}, 13 * 60_000);
  const finish = (patch = {}) => f.step({
    lifeUptimeMs: trace.status.lifeUptimeMs + 60_000, lifeArt: trace.status.lifeArt + 1, lifeMaterial: 1,
    lifeChange: trace.status.lifeChange + 1, lifeChangedAt: trace.time / 1000 + 40, ...patch,
  });
  return { f, trace, writes, finish };
}

test("one witnessed material becomes one tool-free proposal, never a QQ post, transcript, new invitation or reboot job", async t => {
  const { f, trace, writes, finish } = await studio(t);
  const count = trace.sent.length;
  await finish();
  assert.equal(trace.requests.length, 1);
  const [request] = trace.requests;
  assert.match(request.id, /^[a-f0-9]{64}$/);
  assert.deepEqual(request, { op: "idea", version: 1, optIn: true, id: request.id,
    at: trace.time - 20_000, event: "picture", paintings: 4, boats: 2, skies: [1,1],
    capability: 0, goal: 1, step: 2, attempts: 0 });
  assert.deepEqual(writes, [["board","idea",{ ...proposal, at: trace.time / 1000, expected: 9 }]]);
  await f.step({ lifeDream: proposal.title, lifeOpenIdea: false, lifeStep: 4, lifeCommitted: 50 });
  await f.reload();
  f.friends.qq.refresh();
  await f.step({ lifeOpenIdea: true });
  await f.step();
  assert.equal(trace.requests.length, 1);
  assert.equal(trace.sent.length, count);
  assert.equal(f.friends.book.get("fish"), null);
});

test("unknown peer, no permission, recent contact, rest, lost clock or a first sample cannot spend idea quota", async t => {
  for (const options of [{ opt:false }, { compatible:false }, { active:false }]) {
    const { trace, writes, finish } = await studio(t, options);
    await finish();
    assert.deepEqual(trace.requests, []);
    assert.deepEqual(writes, []);
  }
  const { f, trace, writes, finish } = await studio(t);
  await f.dm("陪伴设置");
  await finish();
  await f.step({}, 13 * 60_000);
  trace.focused = true;
  await finish();
  trace.focused = false;
  await f.step();
  await finish({ lifeActivity: "睡觉" });
  await f.step({ lifeActivity: "画画" });
  await finish({ lifeQuiet: false });
  await f.step({ lifeQuiet: true });
  await finish({ lifeUptimeMs: 10 });
  await finish({ lifeChange: 34 });
  await finish({ lifeChangedAt: trace.time / 1000 - 200 });
  await finish({ lifeChangedAt: trace.time / 1000 + 65 });
  await finish({ lifeCanSave: false });
  await finish({ lifeCanSave: true });
  await finish({ lifeApi: undefined });
  assert.deepEqual(trace.requests, []);
  assert.deepEqual(writes, []);
});

test("current activity wins against an idea in flight, authorization and the same board are rechecked", async t => {
  for (const change of ["disable","private","paused","focus","sleep","material","device","touch","late","restart","missing","rollback"]) {
    const { f, trace, writes, finish } = await studio(t);
    const started = Promise.withResolvers(), answer = Promise.withResolvers();
    trace.answerIdea = signal => { started.resolve(signal); return answer.promise; };
    const task = finish();
    const signal = await started.promise;
    if (change === "disable") await f.dm("关闭独处构思");
    if (change === "private") await f.dm("我想做机器人");
    if (change === "paused") trace.mode = "direct";
    if (change === "focus") trace.focused = true;
    if (change === "sleep") trace.status.lifeActivity = "打盹";
    if (change === "material") trace.status.lifeChange++;
    if (change === "device") trace.device = "two";
    if (change === "touch") trace.status.lifeQuiet = false;
    if (change === "late") trace.time += 170_000;
    if (change === "restart") trace.status.lifeUptimeMs = 10;
    if (change === "missing") delete trace.status.lifeUptimeMs;
    if (change === "rollback") trace.status.lifeCommitted--;
    if (change === "disable" || change === "private") assert.equal(signal.aborted, true);
    if (change === "private") assert.equal(trace.sent.at(-1).text, "听到了");
    answer.resolve(proposal);
    await task;
    assert.deepEqual(writes, [], change);
    assert.equal(f.friends.book.used("ideas", start), 1);
  }
});

test("an encounter precedes an idea, malformed or failed proposals never reach USB or retry", async t => {
  const { f, trace, writes, finish } = await studio(t);
  await finish({ lifeMaterial: 2, lifeArt: 3, lifeBoats: 3, lifeSkies: 0x321 });
  assert.deepEqual(trace.requests.map(r => r.op), ["meet"]);
  trace.encounters = 2;
  await finish({ lifeMaterial: 2, lifeArt: 3, lifeBoats: 4, lifeSkies: 0x132 });
  assert.deepEqual(trace.requests.at(-1).skies, [1,2,0]);
  assert.equal(writes.length, 1);
  for (const result of [null, { ...proposal, tool: "write" }, { ...proposal, title: "http://x" }, { ...proposal, need: 4 }]) {
    trace.answerIdea = () => result;
    await finish();
    await f.step();
  }
  assert.equal(writes.length, 1);
  assert.equal(trace.requests.length, 6);
});

test("a setback or new ability must have a real source and disciplined window", () => {
  const prev = { device:"one", at:start, status:{ ...status, ...workshop } };
  const candidate = patch => newMaterial(prev, { device:"one", at:start + 60_000,
    status:{ ...prev.status, lifeChange:9, lifeUptimeMs:70_000, lifeChangedAt:start/1000+15, ...patch } });
  assert.equal(candidate({ lifeMaterial:3, lifeArt:4, lifeAttempts:1 }).event, "setback");
  assert.equal(candidate({ lifeMaterial:4, lifeNeed:2 }).capability, 2);
  for (const patch of [{ lifeMaterial:3 }, { lifeMaterial:1 }, { lifeMaterial:2 }, { lifeMaterial:4 },
    { lifeMaterial:1, lifeArt:4, lifeCommitted:40 }, { lifeMaterial:1, lifeArt:4, lifeSkies:0x55 }, { lifeMaterial:1, lifeArt:4, lifeSkies:0x111 }])
    assert.equal(candidate(patch), undefined);
});
