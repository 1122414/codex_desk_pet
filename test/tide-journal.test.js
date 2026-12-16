import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { blankJournal, localDay, readJournal } from "../src/server/tide/journal.js";
import { attention, learnFromDay, localReply, observe, question, rankInterests, sharedInterest } from "../src/server/tide/curiosity.js";
import { defaultPolicy, quietReason, updatePolicy } from "../src/server/tide/policy.js";

const now = new Date(2026, 11, 16, 13, 30).getTime();
const active = { ...defaultPolicy(), apps: true, sites: true, titles: true, proactive: true };
const when = (at) => new Date(2026, 11, 16, at, 0).getTime();
const day = localDay(now);
const data = {
  day, updatedAt: new Date(now).toISOString(), totalKeystrokes: 230,
  apps: [{ name: "Xcode", seconds: 600, keystrokes: 100 }, { name: "1Password", seconds: 180 },
    { name: "Music", seconds: -1 }, { name: "Ghost", seconds: "50" }],
  websites: [{ host: "www.blender.org", title: "灯光教程", url: "https://redacted", seconds: 420, visits: 14 },
    ...["localhost", "home.lan", "10.0.1.123", "mail.site.org", "docs.google.com", "auth.site.org", "x.org:80",
      "safe.org/secret", "site.local", "a.com?x.org"].map((host) => ({ host, seconds: 420, title: "skip" })),
    ...["付款", "secret", "12345678987654", "x@example.org", "登录", "sk-fixtureabcdefghijklmnop", "x\u202Ey", "x<svg>"]
      .map((title) => ({ host: "web.org", seconds: 400, title })),
  ],
};

async function fixture(t, journal = data) {
  const root = await mkdtemp(path.join(os.tmpdir(), "tide-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, day + ".json");
  await writeFile(file, JSON.stringify(journal));
  return { file, root, read: (patch = {}) => readJournal({ ...active, ...patch }, now, root) };
}

test("Lobuddy projects only the authorized day totals, without keys, URLs, visits or private pages", async (t) => {
  const { read } = await fixture(t);
  const journal = await read();
  assert.deepEqual(journal, {
    status: "ready", updatedAt: now, apps: [{ name: "Xcode", seconds: 600 }],
    sites: [{ host: "blender.org", title: "灯光教程", seconds: 420 }],
  });
  assert.deepEqual((await read({ sites: false })).sites, []);
  assert.deepEqual((await read({ apps: false })).apps, []);
  assert.deepEqual((await read({ hiddenApps: ["Xcode"] })).apps, []);
  assert.deepEqual((await read({ hiddenSites: ["blender.org"] })).sites, []);
  assert.equal((await read({ titles: false })).sites[0].title, "");
  assert.equal((await read({ paused: true })).status, "off");
});

test("Lobuddy config revocation wins, invalid files cannot masquerade as fresh data", async (t) => {
  const { root, read, file } = await fixture(t);
  const config = path.join(root, "config.json");
  await writeFile(config, JSON.stringify({ enabled: true, trackWebsites: false, trackApps: true }));
  assert.deepEqual((await read()).sites, []);
  await writeFile(config, JSON.stringify({ enabled: false, trackWebsites: true, trackApps: true }));
  assert.equal((await read()).status, "off");
  await writeFile(config, "[");
  assert.equal((await read()).status, "invalid");
  await rm(config);
  for (const raw of ["[]", "{", JSON.stringify({ ...data, day: "2001-01-01" }), "x".repeat(524289)]) {
    await writeFile(file, raw);
    assert.equal((await read()).status, "invalid");
  }
  await rm(file);
  assert.equal((await read()).status, "missing");
  await symlink("another.json", file);
  await writeFile(path.join(root, "another.json"), JSON.stringify(data));
  assert.equal((await read()).status, "invalid");
  await rm(file);
  await mkdir(file);
  assert.equal((await read()).status, "invalid");
});

test("two recent snapshots imply a change; a daily maximum or laptop sleep cannot", async (t) => {
  const { read } = await fixture(t);
  const page = await read();
  const old = structuredClone(page);
  old.updatedAt -= 60_000;
  old.sites[0].seconds -= 40;
  assert.equal(observe(page).recent, null);
  assert.equal(observe(page, old).recent.topic, "animation");
  old.updatedAt -= 30 * 60_000;
  assert.equal(observe(page, old).recent, null);
  assert.deepEqual(observe({ ...page, status: "stale" }, old).topics, {});
  assert.equal(observe(page, blankJournal("off")).recent, null);
});

test("a different desk, encouragement and refusal each affect later choices at matched time", async (t) => {
  const page = await (await fixture(t)).read();
  const quiet = blankJournal("off");
  const state = { days: [], messages: [], finds: [] };
  const first = (p) => rankInterests(state, p, null, now)[0].id;
  assert.notEqual(first(quiet), first(page));
  learnFromDay(state, page, now);
  learnFromDay(state, page, now);
  assert.equal(state.days.length, 1);
  assert.equal(JSON.stringify(state.days).includes("Xcode"), false);
  const lead = first(page);
  const msg = question(state, rankInterests(state, page, null, now), now);
  assert.equal(msg.topic, lead);
  state.messages.push({ ...msg, at: now, vote: "less", proactive: true });
  assert.notEqual(first(page), lead);
  state.messages.push({ at: now, topic: "space", role: "me" });
  assert.equal(first(page), "space");
  assert.match(question(state, rankInterests(state, page, null, now), now).text, /星空/);
  assert.equal(localReply("等会再聊", page, state, now).snoozeUntil, now + 3600000);
  assert.equal(first(quiet), "space");
});

test("permission patches are typed, closed lists and cannot accidentally restore title or clip access", () => {
  assert.equal(defaultPolicy().browser, false);
  for (const key of ["apps", "sites", "proactive", "titles", "browser", "model", "notifications"]) {
    assert.equal(defaultPolicy()[key], false);
    assert.throws(() => updatePolicy(active, { [key]: 1 }));
  }
  for (const patch of [{ command: "open" }, { programs: ["Safari"] }, { programs: ["text;cat"] },
    { sources: ["http://localhost"] }, { hiddenSites: ["*.foo"] }, { sources: ["__proto__"] },
    { cooldown: 0 }, { dailyLimit: 7 }, { shareLimit: -1 }, { shareLimit: 7 }, { quietStart: -1 }, { quietEnd: 7.3 }]) {
    assert.throws(() => updatePolicy(active, patch));
  }
  assert.equal(updatePolicy(active, { sites: false }).titles, false);
  assert.equal(updatePolicy({ ...active, browser: true, clips: true }, { browser: false }).clips, false);
  const old = { ...active, browser: true, clips: true, sources: ["nasa"], programs: ["preview"] };
  const next = updatePolicy(updatePolicy(old, { browser: false }), { browser: true });
  assert.deepEqual(next.programs, []);
  assert.deepEqual(next.sources, []);
});

test("same time and same site, two different subjects affect her question without retaining raw titles", async (t) => {
  const state = { messages: [], days: [], finds: [] };
  const take = (p) => question(state, rankInterests(state, p, null, now), now, p);
  const { read } = await fixture(t, { ...data, apps: [], websites: [
    { host: "blender.org", title: "实验草稿第七章：几何节点", seconds: 355 },
  ] });
  const page = await read();
  assert.equal(take(page).subject, "几何节点");
  assert.doesNotMatch(JSON.stringify(take(page)), /草稿|blender\.org/);
  page.sites[0].title = "我的分镜";
  assert.equal(take(page).subject, "分镜");
  assert.ok(!take(await read({ titles: false })).subject);
  assert.equal(take(await read({ hiddenSites: ["blender.org"] })), null);
  assert.match(sharedInterest(state, { topic: "animation" }, page, now), /动画/);
  assert.equal(sharedInterest(state, { topic: "space" }, page, now), "");
  state.messages.push({ role: "me", at: now, topic: "space", text: "想去看月亮" });
  assert.match(sharedInterest(state, { topic: "space" }, page, now), /你跟我聊过/);
});

test("silence includes focus, a call, late hours, two unanswered messages and cooldown", () => {
  assert.equal(quietReason(active, when(9)), null);
  for (const h of [23, 0, 8]) assert.equal(quietReason(active, when(h)), "night");
  assert.equal(quietReason({ ...active, quietStart: 13, quietEnd: 15 }, now), "night");
  assert.equal(quietReason(active, now, { assistant: { focus: { status: "focusing" } } }), "focus");
  assert.equal(quietReason(active, now, { voice: { status: "listening" } }), "busy");
  assert.equal(quietReason(active, now, { approval: {} }), "busy");
  const event = { occurredAt: now - 4 * 60_000 };
  assert.equal(quietReason(active, now, { assistant: { event } }), "busy");
  assert.equal(quietReason(active, now + 60_000, { assistant: { event } }), null);
  assert.equal(quietReason(active, now + 60_000, { assistant: { event }, userInput: {} }), "busy");
  const state = { policy: active, messages: [], readAt: 0 };
  assert.equal(attention(state, now), null);
  state.messages.push({ proactive: true, at: when(13) });
  assert.equal(attention(state, now), "cooldown");
  state.messages.unshift({ proactive: true, at: when(10) });
  assert.equal(attention(state, now), "unread");
  state.readAt = now;
  assert.equal(attention(state, when(16)), null);
  state.messages.push({ proactive: true, at: when(17) });
  assert.equal(attention(state, when(20)), "limit");
});
