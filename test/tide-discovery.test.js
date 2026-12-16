import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, symlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fetchBoundedHttps } from "../src/server/bounded-https-client.js";
import { blankJournal } from "../src/server/tide/journal.js";
import { defaultPolicy } from "../src/server/tide/policy.js";
import { rankInterests } from "../src/server/tide/curiosity.js";
import { clipPrefix, discover, feedUrl, readFeed, shareText, shortlist, videoLink } from "../src/server/tide/videos.js";
import { browserOptions, visitVideo } from "../src/server/tide/browser.js";
import { makeKeepsake, notify } from "../src/server/tide/mac.js";
import { acceptableLine, composeChat, composeQuestion, pickIndex } from "../src/server/tide/model.js";

const signal = new AbortController().signal;
const policy = { ...defaultPolicy(), model: true, browser: true, sources: ["nasa", "bili", "blender"] };
const news = (title = "山里的云") => ({ collection: { items: [
  { data: [{ nasa_id: "NASA_100", media_type: "video", title }] },
  { data: [{ nasa_id: "NASA_200", media_type: "video", title: "鲸鱼的海" }] },
] } });
const blenderId = "e2104062-3256-425f-9cfb-b531016f861f";
const blender = { uuid: blenderId, isLocal: true, nsfw: false, isLive: false, name: "Blender 高级动画" };
const bili = { bvid: "BVabcdefghij", owner: { name: "海风" }, title: "用代码画一棵树" };
const interests = rankInterests({ days: [], messages: [], finds: [] }, blankJournal("off"), null, Date.now());
const request = { policy, signal, history: [], cycle: 0, interests };
const fixture = readFeed("nasa", news())[0];

test("only canonical provider IDs, no redirects or arbitrary site-supplied media URLs", () => {
  for (const [source, id] of [["nasa", "../.ssh"], ["bili", "BVabcdefghij/.."], ["blender", "http://evil"],
    ["constructor", "ok"], ["nasa", "file%2f"], ["x", "id"]]) assert.equal(videoLink(source, id), null);
  assert.equal(videoLink("bili", bili.bvid), "https://www.bilibili.com/video/" + bili.bvid);
  assert.equal(readFeed("nasa", news("Earth Day - Student Briefing")).length, 1);
  assert.equal(readFeed("nasa", news("Earth - Clouds in Motion")).length, 2);
  const long = { data: [{ ...blender, duration: 2930 }] };
  assert.equal(readFeed("blender", long, { clips: true }).length, 0);
  assert.equal(readFeed("blender", long).length, 1);
  assert.throws(() => feedUrl("https://example.com", 0));
  const images = readFeed("bili", { code: 0, data: { list: [{ ...bili, pic: "https://i0.hdslb.com.evil/bfs/abc.jpg" }] } });
  assert.equal(images[0].thumbnail, undefined);
  assert.deepEqual(readFeed("bili", { code: -1, data: { list: [bili] } }), []);
  const list = readFeed("blender", { data: [null, blender, { ...blender, isLocal: false }, { ...blender, nsfw: true },
    { ...blender, previewPath: "/foo", isLive: true }, { ...blender, uuid: "bad" }] });
  assert.equal(list.length, 1);
  assert.equal(list[0].topic, "animation");
  const bad = news("云<script> http://169.254.169.254/");
  assert.doesNotMatch(readFeed("nasa", bad)[0].title, /https?:|[<>]/);
});

test("private inputs stay local, unsupported model choices and rejected feeds cannot supply commands", async () => {
  const calls = [];
  const result = await discover({ ...request, policy: { ...policy, sources: ["bili", "nasa"] } }, {
    get: async (url) => {
      calls.push(url);
      const payload = url.includes("bilibili") ? { code: -352 } : news();
      return { contentType: "application/json", body: Buffer.from(JSON.stringify(payload)) };
    },
    select: async () => "open -a Finder",
    visit: async (item) => ({ seconds: 0, tint: "", cover: "" }),
  });
  assert.deepEqual(calls, [feedUrl("bili", 0), feedUrl("nasa", 0)]);
  const firstRanked = shortlist(readFeed("nasa", news()), interests, [])[0];
  assert.equal(result.id, firstRanked.id);
  assert.doesNotMatch(shareText(result), /看了开头/);
  assert.match(shareText({ ...result, seconds: 3 }), /开头 3 秒/);
  assert.equal(shortlist([result], interests, [result]).length, 0);
  const declined = interests.map((v) => v.id === result.topic ? { ...v, score: -10 } : v);
  assert.equal(shortlist([result], declined, []).length, 0);
});

test("discovery refuses paused or absent grants and cancellation cuts off a pending selection", async () => {
  for (const patch of [{ paused: true }, { browser: false }, { sources: [] }]) {
    await assert.rejects(discover({ ...request, policy: { ...policy, ...patch } }), /没有浏览权限/);
  }
  const cancel = new AbortController();
  let visited = false;
  await assert.rejects(discover({ ...request, signal: cancel.signal, policy: { ...policy, sources: ["nasa"] } }, {
    get: async () => ({ contentType: "application/json", body: Buffer.from(JSON.stringify(news())) }),
    select: async () => { cancel.abort(); return 0; },
    visit: async () => { visited = true; },
  }), /abort/i);
  assert.equal(visited, false);
});

test("range requests have hard caps and only accept verified MP4 prefixes", async () => {
  const n = 1024 * 1024;
  for (const range of [{ start: -1, end: 1 }, { start: 10, end: 3 }, { start: 0, end: n }]) {
    await assert.rejects(fetchBoundedHttps("https://example.com/", { maximumBytes: n, range }), /分段/);
  }
  await assert.rejects(fetchBoundedHttps("https://example.com/", { signal: AbortSignal.abort() }), /abort/i);
  const part = { status: 206, contentType: "video/mp4", body: Buffer.alloc(n) };
  part.body.writeUInt32BE(24, 0);
  part.body.write("ftyp", 4);
  part.body.writeUInt32BE(512, 24);
  part.body.write("moov", 28);
  const list = [];
  const body = await clipPrefix(fixture, signal, async (url, _, { range }) => {
    list.push(range);
    return { ...part, contentRange: "bytes " + range.start + "-" + range.end + "/" + n * 10 };
  });
  assert.equal(body.length, n * 2);
  assert.equal(list.length, 2);
  const oversized = Buffer.from(part.body);
  oversized.writeUInt32BE(4333842, 24);
  let reads = 0;
  assert.equal(await clipPrefix(fixture, signal, async (url, _, { range }) => {
    ++reads;
    return { ...part, body: oversized, contentRange: "bytes " + range.start + "-" + range.end + "/" + n * 10 };
  }), null);
  assert.equal(reads, 1);
  for (const response of [{ ...part, status: 200 }, { ...part, contentRange: "bytes 0-1/3" },
    { ...part, contentRange: "bytes 0-1048575/1048576", body: Buffer.alloc(n) }]) {
    assert.equal(await clipPrefix(fixture, signal, async () => response), null);
  }
  const [video] = readFeed("blender", { data: [blender] });
  const files = [{ fileUrl: "https://127.0.0.1/something", resolution: { id: 480 } }];
  assert.equal(await clipPrefix(video, signal, async () => ({
    body: Buffer.from(JSON.stringify({ ...blender, files })),
  })), null);
});

test("the media sandbox is a disposable headless profile with no OS credential environment or web access", async () => {
  const options = browserOptions();
  assert.equal(options.headless, true);
  assert.equal(options.chromiumSandbox, true);
  assert.ok(options.args.includes("--mute-audio"));
  assert.equal(options.userDataDir, undefined);
  assert.deepEqual(Object.keys(options.env).sort(), ["HOME", "PATH", "TMPDIR"]);
  let closed = 0;
  const launch = async () => ({
    newContext: async (config) => {
      assert.equal(config.offline, true);
      assert.equal(config.serviceWorkers, "block");
      assert.equal(config.acceptDownloads, false);
      assert.deepEqual(config.permissions, []);
      throw new Error("synthetic");
    },
    close: async () => { ++closed; },
  });
  await assert.rejects(visitVideo({ ...fixture, thumbnail: "https://untrusted.test/" }, {
    signal, clips: false, get: () => assert.fail("Unexpected fetch"),
  }, launch), /synthetic/);
  assert.equal(closed, 1);
});

test("the local model can pick only one known candidate or supply plain text", async () => {
  const list = readFeed("nasa", news());
  for (const reply of ["<tool>", "2", "1;open", "-1", "1 0"]) {
    assert.equal(await pickIndex(list, "nature", signal, async () => reply), 0);
  }
  assert.equal(await pickIndex(list, "nature", signal, async () => "1"), 1);
  assert.equal(await composeQuestion("nature", signal, async () => "我刚看了鲸鱼。你呢？"), "");
  assert.equal(await composeQuestion("nature", signal, async () => "喜欢哪种海？"), "喜欢哪种海？");
  assert.equal(acceptableLine("已看到你在做什么"), "");
  assert.equal(acceptableLine("我最近也在研究新的动画技术。"), "");
  for (const line of ["我最近也在尝试用代码做动画，有没有什么有趣的点子可以分享？",
    "最近也在尝试用代码做动画。", "我也正在画这个！", "咱们以前一起给它配过音。", "大肥鱼前几天也试过。"]) {
    assert.equal(acceptableLine(line), "");
  }
  assert.equal(acceptableLine("我有点好奇，第一帧会是什么样？"), "我有点好奇，第一帧会是什么样？");
  assert.equal(acceptableLine("要不要先让水面动起来？"), "要不要先让水面动起来？");
  assert.equal(acceptableLine("上一次你看了什么？"), "上一次你看了什么？");
  assert.equal(await composeQuestion("nature", signal, async () => "你昨天看过哪些鲸鱼？"), "");
  assert.equal(acceptableLine("<think>"), "");
  const reply = await composeChat("我的第一笔", [], [], null, signal, async (messages) => {
    assert.deepEqual(messages.map((m) => m.role), ["system", "user"]);
    return "大肥鱼：要画什么呀？";
  });
  assert.equal(reply, "要画什么呀？");
});

test("only authorized quiet Mac apps receive new private artifacts, never arbitrary arguments or an active window", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "tide-studio-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const params = { video: fixture, policy, directory, signal, program: "text" };
  await assert.rejects(makeKeepsake(params), /权限/);
  const allowed = { ...params, policy: { ...policy, programs: ["text"] } };
  await assert.rejects(makeKeepsake({ ...allowed, program: "Terminal" }), /权限/);
  assert.equal(await makeKeepsake(allowed, async () => ({})), "busy");
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, args]);
    if (command.endsWith("pgrep")) throw Object.assign(new Error("idle"), { code: 1 });
  };
  assert.equal(await makeKeepsake(allowed, run), "opened");
  const [command, args] = calls[1];
  assert.equal(command, "/usr/bin/open");
  assert.deepEqual(args.slice(0, 4), ["-g", "-j", "-a", "/System/Applications/TextEdit.app"]);
  assert.equal(path.dirname(args[4]), path.join(directory, "studio"));
  assert.equal((await stat(args[4])).mode & 0o777, 0o600);
  assert.match(await readFile(args[4], "utf8"), /NASA_100/);
  await notify(signal, run);
  assert.doesNotMatch(String(calls.at(-1)), /NASA/);
  const other = await mkdtemp(path.join(os.tmpdir(), "tide-external-"));
  t.after(() => rm(other, { recursive: true, force: true }));
  await symlink(directory, path.join(other, "studio"));
  await assert.rejects(makeKeepsake({ ...allowed, directory: other }, run), /目录无效/);
});
