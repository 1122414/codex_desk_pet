import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, stat, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DeskStore } from "../src/server/desk-store.js";
import { TideRepository } from "../src/server/tide/repository.js";
import { TideService } from "../src/server/tide/service.js";
import { blankJournal } from "../src/server/tide/journal.js";

const base = new Date(2026, 11, 16, 10, 0).getTime();
const MIN = 60_000;
const permission = { browser: true, sources: ["nasa"], clips: true, proactive: true };
const sample = { id: "Moon_001", source: "nasa", title: "Moon", author: "NASA", tint: "blue",
  topic: "space", seconds: 4, cover: "" };

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "tide-test-"));
  const repository = new TideRepository(directory);
  const clock = { now: base, busy: false, seconds: 600 };
  const store = { snapshot: () => ({ assistant: { focus: { status: clock.busy ? "focusing" : "idle" } } }) };
  const telemetry = { reads: 0, visits: 0, pings: 0, keeps: 0 };
  const env = {
    store, repository, now: () => clock.now,
    capabilities: async () => ({ model: true, browser: true }),
    journal: async (p, at) => {
      if (p.paused || !p.apps) return blankJournal("off");
      ++telemetry.reads;
      return { status: "ready", updatedAt: at, sites: [{ host: "redact.example", seconds: 78, title: "secret note" }],
        apps: [{ name: "Xcode", seconds: clock.seconds }] };
    },
    find: async () => ({ ...sample, id: "Moon_00" + (++telemetry.visits) }),
    keep: async () => { ++telemetry.keeps; return "opened"; },
    ping: async () => { ++telemetry.pings; },
    chat: async (text) => "收到 " + text,
    ask: async () => "第一行代码是怎么来的？",
    ...overrides,
  };
  const service = new TideService(env);
  t.after(async () => { await service.close(); await rm(directory, { force: true, recursive: true }); });
  await service.start({ schedule: false });
  const command = (action, args = {}) => service.command({ action, commandId: randomUUID(), ...args });
  const apply = (patch) => command("policy", { patch, version: service.view().policyVersion });
  return { service, repository, env, clock, telemetry, command, apply };
}

test("the default does nothing; reading and proactive conversation are distinct grants", async (t) => {
  const { service, apply, repository, env, clock, telemetry } = await fixture(t);
  await service.tick();
  assert.equal(telemetry.reads, 0);
  await apply({ apps: true });
  await service.tick();
  assert.equal(service.view().messages.length, 0);
  await apply({ proactive: true, model: true, notifications: true });
  clock.busy = true;
  await service.tick();
  assert.equal(service.view().status, "focus");
  assert.equal(service.view().messages.length, 0);
  clock.busy = false;
  clock.now += MIN;
  clock.seconds += 55;
  await service.tick();
  assert.equal(service.view().status, "working");
  assert.equal(telemetry.pings, 0);
  clock.now += 3 * MIN;
  await service.tick();
  assert.equal(telemetry.pings, 1);
  assert.equal(service.view().messages[0].text, "第一行代码是怎么来的？");
  assert.equal(service.view().messages[0].origin, "deskModel");
  const body = await readFile(repository.file, "utf8");
  assert.doesNotMatch(body, /Xcode|redact\.example|secret note|keystrokes/);
  assert.equal((await stat(repository.file)).mode & 0o777, 0o600);
  await service.close();
  const fresh = new TideService(env);
  await fresh.start({ schedule: false });
  await fresh.tick();
  assert.equal(fresh.view().unread, 1);
  assert.match(fresh.view().messages[0].explanation, /本机模型/);
  assert.equal(telemetry.pings, 1);
  await fresh.close();
});

test("an incoming chat persists once across retries; feedback changes ranking and survives reopening", async (t) => {
  const { command, apply, service, repository, clock } = await fixture(t);
  await apply({ model: true });
  const packet = { text: "我在学动画", commandId: randomUUID() };
  await Promise.all([command("chat", packet), command("chat", packet)]);
  await service.idle();
  const { messages, interests } = service.view();
  assert.equal(messages.length, 2);
  assert.equal(messages[1].text, "收到 " + packet.text);
  assert.equal(messages[1].origin, "chatModel");
  assert.equal(interests[0].id, "animation");
  await command("feedback", { messageId: messages[1].id, vote: "less" });
  assert.equal((await repository.load()).messages[1].vote, "less");
  await command("read", { messageId: messages[1].id });
  assert.equal(service.view().unread, 0);
  await assert.rejects(command("policy", { version: 0, patch: { sites: true } }), /已变化/);
  clock.now += MIN;
  await command("chat", { text: "先别打扰" });
  await service.idle();
  assert.equal(service.view().snoozeUntil, clock.now + 60 * MIN);
  await command("forget", { version: service.view().policyVersion });
  assert.equal(service.view().status, "paused");
  assert.equal(service.view().messages.length, 0);
  assert.doesNotMatch(await readFile(repository.file, "utf8"), /我在学/);
});

test("auto browsing can stay private, then share once on a natural break without rerunning the browser", async (t) => {
  const { service, apply, clock, telemetry, command } = await fixture(t);
  await apply({ ...permission, proactive: false, programs: ["text"], shareLimit: 3 });
  clock.now += 4 * MIN;
  await service.tick();
  assert.equal(telemetry.visits, 1);
  assert.equal(telemetry.keeps, 1);
  assert.equal(service.view().messages.length, 0);
  await apply({ proactive: true });
  await service.tick();
  assert.match(service.view().messages[0].text, /开头 4 秒/);
  assert.equal(service.view().finds[0].url, "https://images.nasa.gov/details/Moon_001");
  assert.equal(telemetry.visits, 1);
  await service.tick();
  assert.equal(service.view().messages.length, 1);
  await assert.rejects(command("explore"), /次数限制/);
  clock.now += 3 * 60 * MIN + MIN;
  await service.tick();
  assert.equal(service.view().unread, 2);
  clock.now += 3 * 60 * MIN + MIN;
  await service.tick();
  assert.equal(service.view().unread, 2);
  assert.equal(service.view().finds.length, 3);
  assert.equal(telemetry.keeps, 1);
  assert.equal(service.view().status, "unread");
  await command("read", { messageId: service.view().messages.at(-1).id });
  await service.tick();
  assert.equal(service.view().unread, 1);
  assert.equal(service.view().status, "limit");
});

test("pause during a slow fetch is immediate; an uncooperative late result cannot write or notify", async (t) => {
  const waiting = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const { service, apply, command, telemetry, repository } = await fixture(t, {
    find: ({ signal }) => { entered.resolve(signal); return waiting.promise; },
  });
  await apply({ ...permission, apps: true, notifications: true, programs: ["text"] });
  await command("explore");
  const signal = await entered.promise;
  assert.equal((await repository.load()).attempts.length, 1);
  await apply({ paused: true });
  assert.equal(signal.aborted, true);
  assert.equal(service.view().journal.apps.length, 0);
  waiting.resolve(sample);
  await service.idle();
  assert.equal(telemetry.keeps + telemetry.pings, 0);
  assert.equal(service.view().messages.length + service.view().finds.length, 0);
  await assert.rejects(command("explore"), /已暂停/);
});

test("focus starting during playback postpones sharing and prevents opening a system app", async (t) => {
  const { service, clock, apply, telemetry } = await fixture(t, { find: async () => { clock.busy = true; return sample; } });
  await apply({ ...permission, notifications: true, programs: ["text"] });
  clock.now += 3 * MIN;
  await service.tick();
  assert.equal(service.view().finds.length, 1);
  assert.equal(telemetry.keeps + telemetry.pings, 0);
  clock.busy = false;
  await service.tick();
  assert.equal(telemetry.pings, 1);
  assert.equal(telemetry.keeps, 0);
});

test("across sleep there is no catch-up burst; automatic and manual traffic both have durable limits", async (t) => {
  const { service, apply, clock, command, telemetry } = await fixture(t);
  await apply(permission);
  clock.now += 14 * 60 * MIN;
  await service.tick();
  assert.equal(telemetry.visits, 0);
  clock.now += 10 * 60 * MIN;
  await service.tick();
  assert.equal(telemetry.visits, 1);
  for (let i = 0; i < 7; i++) {
    clock.now += MIN;
    await command("explore");
    await service.idle();
  }
  clock.now += MIN;
  await assert.rejects(command("explore"), /次数限制/);
  await command("forget", { version: service.view().policyVersion });
  await apply({ paused: false });
  await assert.rejects(command("explore"), /次数限制/);
  assert.equal(telemetry.visits, 8);
});

test("a failed permission write stops background work; a corrupt file is preserved, never reset", async (t) => {
  const { service, repository, apply, telemetry } = await fixture(t);
  repository.save = async () => { throw new Error("private disk reason"); };
  await assert.rejects(apply(permission), /已停止/);
  await service.tick();
  assert.equal(service.view().status, "failed");
  assert.equal(telemetry.visits, 0);
  await writeFile(repository.file, '{"version":1,"policy":{"model":true}}');
  await assert.rejects(repository.load(), /保留原文件/);
  assert.equal(await readFile(repository.file, "utf8"), '{"version":1,"policy":{"model":true}}');
});

test("first-version inboxes retain their active share budget across upgrade, clear and reload", async (t) => {
  const { service, repository, apply, command, clock } = await fixture(t);
  await apply(permission);
  clock.now += 4 * MIN;
  await service.tick();
  const before = await repository.load();
  const legacy = structuredClone(before);
  delete legacy.shares;
  delete legacy.policy.shareLimit;
  await writeFile(repository.file, JSON.stringify(legacy));
  const migrated = await repository.load();
  assert.deepEqual(migrated, before);
  assert.deepEqual(migrated.shares, [clock.now]);
  await command("forget", { version: service.view().policyVersion });
  await apply({ paused: false });
  clock.now += 190 * MIN;
  await service.tick();
  assert.equal(service.view().messages.length, 0);
  assert.equal(service.view().finds.length, 1);
  await assert.rejects(command("explore"), /间隔/);
  clock.now += MIN;
  await command("explore");
  await service.idle();
  assert.equal(service.view().messages.length, 1);
  assert.equal(service.view().messages[0].proactive, false);
});

test("inbox content never enters desk snapshots", async (t) => {
  const store = new DeskStore();
  const { command, service } = await fixture(t, { store });
  await command("chat", { text: "本地私信样本" });
  await service.idle();
  assert.doesNotMatch(JSON.stringify(store.snapshot()), /本地私信样本|tide/i);
});

test("ongoing work permits a single quiet message, explicit focus and application limits win", async (t) => {
  const { service, clock, telemetry, apply, command } = await fixture(t);
  await apply({ ...permission, notifications: true, programs: ["text"], apps: true, cooldown: 30 });
  const advance = async (minutes) => {
    for (let i = 0; i < minutes; ++i) {
      clock.now += MIN;
      clock.seconds += 51;
      await service.tick();
    }
  };
  await advance(15);
  assert.equal(service.view().messages.length, 0);
  clock.busy = true;
  await advance(5);
  assert.equal(service.view().messages.length, 0);
  clock.busy = false;
  await advance(1);
  assert.equal(service.view().messages.length, 1);
  assert.equal(telemetry.keeps + telemetry.pings, 0);
  await command("read", { messageId: service.view().messages[0].id });
  await advance(31);
  assert.equal(service.view().messages.length, 1);
  assert.equal(service.view().status, "working");
  clock.now += 3 * MIN;
  await service.tick();
  assert.equal(telemetry.pings, 1);
  assert.equal(service.view().messages.length, 2);
});

test("direct conversation preempts browsing; late results are not posted over a reply", async (t) => {
  const entered = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const { apply, command, service, clock, telemetry } = await fixture(t, {
    find: ({ signal }) => { entered.resolve(signal); return waiting.promise; },
  });
  await apply({ ...permission, notifications: true, programs: ["text"], model: true });
  clock.now += 3 * MIN;
  const tick = service.tick();
  const signal = await entered.promise;
  await command("chat", { text: "我在学动画" });
  assert.equal(signal.aborted, true);
  waiting.resolve(sample);
  await tick;
  await service.idle();
  assert.deepEqual(service.view().messages.map((m) => m.text), ["我在学动画", "收到 我在学动画"]);
  assert.equal(telemetry.keeps + telemetry.pings + service.view().finds.length, 0);
});

test("activity answers reference the local day without putting app names or sites into the model or inbox file", async (t) => {
  let requests = 0;
  const { service, apply, command, repository } = await fixture(t, { chat: async () => { ++requests; return "不该执行"; } });
  await apply({ apps: true, sites: true, model: true });
  for (const [text, source] of [["我今天用了哪些软件？", "apps"], ["我今天看了哪些网页？", "sites"]]) {
    await command("chat", { text });
    await service.idle();
    assert.equal(service.view().messages.at(-1).context, source);
    assert.equal(service.view().messages.at(-1).origin, "summary");
  }
  await apply({ apps: false, sites: false });
  await command("chat", { text: "我今天用了哪些软件？" });
  await service.idle();
  assert.match(service.view().messages.at(-1).text, /没有可用/);
  await command("chat", { text: "请帮我打开浏览器" });
  await service.idle();
  assert.equal(service.view().policy.browser, false);
  assert.equal(requests, 0);
  assert.doesNotMatch(await readFile(repository.file, "utf8"), /Xcode|redact\.example|secret note/);
});

test("provenance reflects what was used, including a reserved reply and a title-only find", async (t) => {
  const { service, command, apply } = await fixture(t, {
    ask: async () => "", chat: async () => "不该使用", find: async () => ({ ...sample, seconds: 0 }),
  });
  await apply({ ...permission, model: true, apps: true });
  await service.tick();
  const last = () => service.view().messages.at(-1);
  const say = async (text) => {
    await command("chat", { text });
    await service.idle();
    return last();
  };
  assert.equal(last().origin, "deskRule");
  const why = last().explanation;
  assert.match(why, /预先写好/);
  assert.equal((await say("这句话是你自己想的吗？")).text, why);
  assert.match((await say("写代码写了好久，有点累。")).text, /歇一小会儿/);
  assert.match((await say("翻贝壳是谁写的？")).text, /开发者/);
  await command("explore");
  await service.idle();
  assert.equal(last().origin, "video");
  assert.match(last().explanation, /实际浏览/);
  assert.match((await say("给我看看你最近在看什么视频")).text, /只读了标题/);
});
