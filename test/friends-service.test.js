import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Friendship, independentChange } from "../src/server/friends/service.js";
import { DAY } from "../src/server/friends/book.js";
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

async function fixture(t, { fresh = false, initial = {}, legacy = false, journal, proactive = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "desk-friends-"));
  const trace = { time: start, mode: "social", on: true, status: { ...status, ...initial }, requests: [], ideas: [],
    views: [], sent: [], focused: false };
  const s = emptyState();
  s.policy = { ...s.policy, proactive, browser: true, clips: true, sources: ["nasa"] };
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
  const hub = {
    listDevices: () => trace.on ? [{ deviceId: "board", connected: true, transports: ["usb"], compatibility: { compatible: true } }] : [],
    standaloneAgentCommand: async () => ({ ...trace.status, lastReply: "private voice turn", model: "other-model" }),
    offerInspiration: async (...args) => { trace.ideas.push(args); return true; },
  };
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
    trace, tide, peer, get friends() { return friends; },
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
