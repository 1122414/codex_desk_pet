import assert from "node:assert/strict";
import test from "node:test";
import { DesktopInformationService } from "../src/server/desktop-information-service.js";
import {
  LrcLibLyricsClient,
  MacosClipboardProvider,
  MacosTiezClipboardProvider,
  MacosMediaProvider,
  MacosNeteaseMediaProvider,
  MacosSystemStatusProvider,
  clipboardKind,
  isSensitiveClipboardText,
  normalizeMediaOutput,
  parseBatteryStatus,
  parseDiskUsage,
  parseMemoryPressure,
  parseNeteaseOpenFiles,
  parseSyncedLyrics,
} from "../src/server/macos-desktop-information.js";

const NOW = 1_786_000_000_000;

test("macOS media provider normalizes bounded Now Playing data and fixed controls", async () => {
  const calls = [];
  const provider = new MacosMediaProvider({
    platform: "darwin",
    buildHelper: async () => "/tmp/helper",
    neteaseProvider: { current: async () => null },
    now: () => NOW,
    runProcess: async (executable, args) => {
      calls.push({ executable, args });
      if (args[0] === "--media-command") {
        return { stdout: `{"type":"media-command","action":"${args[1]}","ok":true}\n` };
      }
      return {
        stdout: JSON.stringify({
          type: "media",
          status: "playing",
          title: "  一首歌  ",
          artist: "歌手",
          album: "专辑",
          bundleId: "com.example.player",
          durationSeconds: 233.4,
          elapsedSeconds: 20.25,
          playbackRate: 1,
        }),
      };
    },
  });
  assert.deepEqual(await provider.current(), {
    status: "playing",
    title: "一首歌",
    artist: "歌手",
    album: "专辑",
    bundleId: "com.example.player",
    durationMs: 233_400,
    positionMs: 20_250,
    playbackRate: 1,
    updatedAt: NOW,
    error: null,
  });
  assert.deepEqual(await provider.control("next"), { action: "next", message: "媒体控制已发送" });
  assert.deepEqual(calls, [
    { executable: "/tmp/helper", args: ["--media"] },
    { executable: "/tmp/helper", args: ["--media-command", "next"] },
  ]);
  await assert.rejects(() => provider.control("volume-up"), /动作无效/);
  assert.equal(normalizeMediaOutput('{"type":"media","status":"idle"}', NOW).status, "idle");
});

test("macOS media provider applies explicit play and pause intentions idempotently", async () => {
  let status = "paused";
  const helperActions = [];
  const notedActions = [];
  const neteaseProvider = {
    current: async () => ({ title: "一首歌", status }),
    noteControl: (action) => notedActions.push(action),
  };
  const provider = new MacosMediaProvider({
    platform: "darwin",
    buildHelper: async () => "/tmp/helper",
    neteaseProvider,
    runProcess: async (_executable, args) => {
      helperActions.push(args[1]);
      return { stdout: JSON.stringify({
        type: "media-command", action: args[1], ok: true,
      }) };
    },
  });

  assert.equal((await provider.control("play")).message, "媒体控制已发送");
  status = "playing";
  assert.equal((await provider.control("play")).message, "Mac 已在播放");
  assert.equal((await provider.control("pause")).message, "媒体控制已发送");
  assert.deepEqual(helperActions, ["play", "pause"]);
  assert.deepEqual(notedActions, ["play", "play", "pause"]);
});

test("NetEase media provider resolves the open cache song without MediaRemote", async () => {
  let offsetBytes = 4_000_000;
  const openFiles = () => [
    "p123",
    "f81",
    "ar",
    "s8000000",
    `o0t${offsetBytes}`,
    "n/Users/tester/Library/Application Support/com.netease.163music/Caches/online_play_cache/2124385868-_-_320-_-_0123456789abcdef.uc!",
    "f82",
    "aw",
    "s8000000",
    "o0t8000000",
    "n/Users/tester/Library/Application Support/com.netease.163music/Caches/online_play_cache/2124385868-_-_320-_-_0123456789abcdef.uc!",
  ].join("\n");
  assert.deepEqual(parseNeteaseOpenFiles(openFiles()), {
    songId: "2124385868",
    bitrateKbps: 320,
    offsetBytes: 4_000_000,
    sizeBytes: 8_000_000,
  });
  const metadata = JSON.stringify({
    name: "如果爱忘了 (live)",
    duration: 245_394,
    artists: [{ name: "汪苏泷" }, { name: "单依纯" }],
    album: { name: "声生不息·家年华 第12期" },
  });
  const calls = [];
  let now = NOW;
  const provider = new MacosNeteaseMediaProvider({
    platform: "darwin",
    homeDirectory: "/Users/tester",
    now: () => now,
    runProcess: async (executable, args) => {
      calls.push({ executable, args });
      if (executable === "/usr/sbin/lsof") return { stdout: openFiles() };
      return { stdout: JSON.stringify([{ jsonStr: metadata }]) };
    },
  });
  assert.deepEqual(await provider.current(), {
    status: "playing",
    title: "如果爱忘了 (live)",
    artist: "汪苏泷 / 单依纯",
    album: "声生不息·家年华 第12期",
    bundleId: "com.netease.163music",
    sourceTrackId: "2124385868",
    durationMs: 245_394,
    positionMs: 120_697,
    playbackRate: 1,
    updatedAt: NOW,
    error: null,
  });
  now += 1_000;
  offsetBytes += 400_000;
  assert.equal((await provider.current()).positionMs, 121_697);
  now += 1_000;
  assert.equal((await provider.current()).positionMs, 122_697);
  assert.equal((await provider.current()).status, "playing");
  provider.noteControl("play-pause");
  assert.equal((await provider.current()).status, "paused");
  now += 1_000;
  assert.equal((await provider.current()).positionMs, 122_697);
  now += 5_001;
  assert.equal((await provider.current()).status, "paused");
  assert.equal(calls.filter((call) => call.executable === "/usr/bin/sqlite3").length, 1);
});

test("NetEase media provider follows the cache stream that is still advancing after a track change", async () => {
  const cache = (songId, offsetBytes) => [
    "f81", "ar", "s8000000", `o0t${offsetBytes}`,
    `n/Users/tester/Library/Application Support/com.netease.163music/Caches/online_play_cache/${songId}-_-_320-_-_0123456789abcdef.uc!`,
  ];
  const frames = [
    ["p123", ...cache("1001", 6_000_000)],
    ["p123", ...cache("1001", 6_000_000), ...cache("1002", 100_000)],
    ["p123", ...cache("1001", 6_000_000), ...cache("1002", 165_536)],
  ];
  let frame = 0;
  let now = NOW;
  const provider = new MacosNeteaseMediaProvider({
    platform: "darwin",
    homeDirectory: "/Users/tester",
    now: () => now,
    probePosition: async () => null,
    runProcess: async (executable, args) => {
      if (executable === "/usr/sbin/lsof") return { stdout: frames[frame].join("\n") };
      const songId = args.at(-1).includes("1002") ? "1002" : "1001";
      return { stdout: JSON.stringify([{ jsonStr: JSON.stringify({
        name: `歌曲 ${songId}`,
        duration: 200_000,
        artists: [{ name: "歌手" }],
        album: { name: "专辑" },
      }) }]) };
    },
  });
  assert.equal((await provider.current()).sourceTrackId, "1001");
  frame += 1;
  now += 750;
  assert.equal((await provider.current()).sourceTrackId, "1001");
  frame += 1;
  now += 750;
  const changed = await provider.current();
  assert.equal(changed.sourceTrackId, "1002");
  assert.equal(changed.title, "歌曲 1002");
});

test("NetEase media provider compensates decoder buffering from its audio timestamp", async () => {
  const lsofOutput = [
    "p123", "f9", "ar", "s8000000", "o0t3000000",
    "n/Users/tester/Library/Application Support/com.netease.163music/Caches/online_play_cache/42-_-_320-_-_0123456789abcdef.uc!",
  ].join("\n");
  let probeCalls = 0;
  const provider = new MacosNeteaseMediaProvider({
    platform: "darwin",
    homeDirectory: "/Users/tester",
    now: () => NOW,
    probePosition: async () => {
      probeCalls += 1;
      return 84_250;
    },
    runProcess: async (executable) => executable === "/usr/sbin/lsof"
      ? { stdout: lsofOutput }
      : { stdout: JSON.stringify([{ jsonStr: JSON.stringify({
        name: "歌曲", duration: 200_000,
        artists: [{ name: "歌手" }], album: { name: "专辑" },
      }) }]) },
  });
  assert.equal((await provider.current()).positionMs, 81_250);
  assert.equal((await provider.current()).positionMs, 81_250);
  assert.equal(probeCalls, 1);
});

test("media provider skips denied MediaRemote while NetEase is running", async () => {
  let helperBuilds = 0;
  const neteaseMedia = {
    status: "idle", title: "", artist: "", album: "",
    bundleId: "com.netease.163music", durationMs: 0, positionMs: 0,
    playbackRate: 0, updatedAt: NOW, error: null,
  };
  const provider = new MacosMediaProvider({
    platform: "darwin",
    buildHelper: async () => { helperBuilds += 1; return "/tmp/helper"; },
    neteaseProvider: { current: async () => neteaseMedia },
  });
  assert.deepEqual(await provider.current(), neteaseMedia);
  assert.equal(helperBuilds, 0);
});

test("NetEase media provider accepts valid lsof records emitted with status one", async () => {
  const lsofOutput = [
    "p123", "f9", "ar", "s1000000", "o0t500000",
    "n/Users/tester/Library/Application Support/com.netease.163music/Caches/online_play_cache/42-_-_320-_-_0123456789abcdef.uc!",
  ].join("\n");
  const provider = new MacosNeteaseMediaProvider({
    platform: "darwin",
    homeDirectory: "/Users/tester",
    now: () => NOW,
    runProcess: async (executable) => {
      if (executable === "/usr/sbin/lsof") {
        const error = new Error("Command failed");
        error.code = 1;
        error.stdout = lsofOutput;
        throw error;
      }
      return { stdout: JSON.stringify([{ jsonStr: JSON.stringify({
        name: "歌曲", duration: 100_000,
        artists: [{ name: "歌手" }], album: { name: "专辑" },
      }) }]) };
    },
  });
  assert.equal((await provider.current()).title, "歌曲");
});

test("NetEase media provider accepts cloud songs without artist or album metadata", async () => {
  const lsofOutput = [
    "p123", "f9", "ar", "s84461870", "o0t66631244",
    "n/Users/tester/Library/Application Support/com.netease.163music/Caches/online_play_cache/1971148241-_-_1999-_-_a732e5f6b3a5b061e2ecfc4d18d268c0.uc!",
  ].join("\n");
  const provider = new MacosNeteaseMediaProvider({
    platform: "darwin",
    homeDirectory: "/Users/tester",
    now: () => NOW,
    runProcess: async (executable) => {
      if (executable === "/usr/sbin/lsof") return { stdout: lsofOutput };
      return { stdout: JSON.stringify([{ jsonStr: JSON.stringify({
        name: "无双", duration: 231_640,
        artists: [{ name: "" }], album: { name: "" },
      }) }]) };
    },
  });
  const media = await provider.current();
  assert.equal(media.title, "无双");
  assert.equal(media.artist, "");
  assert.equal(media.album, "");
  assert.equal(media.status, "playing");
});

test("NetEase missing local metadata uses matching remote song details and caches only success", async () => {
  const urls = [];
  let localReads = 0;
  const provider = new MacosNeteaseMediaProvider({
    platform: "darwin", homeDirectory: "/Users/tester", now: () => NOW,
    probePosition: async () => null,
    runProcess: async (executable) => {
      if (executable === "/usr/sbin/lsof") return { stdout: [
        "p123", "f9", "ar", "s8000000", "o0t2000000",
        "n/Users/tester/Library/Application Support/com.netease.163music/Caches/online_play_cache/42-_-_320-_-_0123456789abcdef.uc!",
      ].join("\n") };
      localReads += 1;
      return { stdout: '[{"jsonStr":null}]' };
    },
    fetchJson: async (url, options) => {
      urls.push(url);
      assert.equal(options.maximumBytes, 64 * 1024);
      return { code: 200, songs: [{ id: 42, name: "歌曲", duration: 200000,
        artists: [{ name: "歌手" }], album: { name: "专辑" } }] };
    },
  });
  const media = await provider.current();
  assert.equal(media.title, "歌曲");
  assert.equal(media.artist, "歌手");
  assert.equal(media.album, "专辑");
  assert.equal(media.status, "playing");
  assert.equal(media.sourceTrackId, "42");
  assert.equal((await provider.current()).title, "歌曲");
  assert.equal(localReads, 1);
  assert.equal(urls.length, 1);
  assert.equal(urls[0].origin, "https://music.163.com");
  assert.equal(urls[0].pathname, "/api/song/detail/");
  assert.equal(urls[0].searchParams.get("ids"), "[42]");
});

test("NetEase metadata failures back off, reject mismatched songs, and recover the same track", async () => {
  let now = NOW;
  let calls = 0;
  const provider = new MacosNeteaseMediaProvider({
    platform: "darwin", homeDirectory: "/Users/tester", now: () => now,
    probePosition: async () => null,
    runProcess: async (executable) => executable === "/usr/sbin/lsof"
      ? { stdout: ["p123", "f9", "ar", "s8000000", "o0t2000000",
        "n/Users/tester/Library/Application Support/com.netease.163music/Caches/online_play_cache/42-_-_320-_-_0123456789abcdef.uc!"].join("\n") }
      : { stdout: '[{"jsonStr":null}]' },
    fetchJson: async () => {
      calls += 1;
      if (calls === 1) throw new Error("temporary failure");
      return { code: 200, songs: [{ id: calls === 2 ? 99 : 42,
        name: "恢复的歌曲", duration: 200000 }] };
    },
  });
  await assert.rejects(() => provider.current(), /曲目信息/);
  now += 1000;
  await assert.rejects(() => provider.current(), /曲目信息/);
  assert.equal(calls, 1);
  now += 30000;
  await assert.rejects(() => provider.current(), /曲目信息/);
  assert.equal(calls, 2);
  now += 30000;
  assert.equal((await provider.current()).title, "恢复的歌曲");
  assert.equal(calls, 3);
  assert.equal((await provider.current()).title, "恢复的歌曲");
  assert.equal(calls, 3);
});

test("NetEase media provider reports malformed metadata without dereferencing null", async () => {
  const lsofOutput = [
    "p123", "f9", "ar", "s1000000", "o0t500000",
    "n/Users/tester/Library/Application Support/com.netease.163music/Caches/online_play_cache/42-_-_320-_-_0123456789abcdef.uc!",
  ].join("\n");
  const provider = new MacosNeteaseMediaProvider({
    platform: "darwin",
    homeDirectory: "/Users/tester",
    now: () => NOW,
    runProcess: async (executable) => executable === "/usr/sbin/lsof"
      ? { stdout: lsofOutput }
      : { stdout: JSON.stringify([{ jsonStr: "{}" }]) },
  });
  await assert.rejects(() => provider.current(), /当前曲目信息不完整/);
});

test("NetEase media provider keeps an idle app away from denied MediaRemote", async () => {
  const provider = new MacosNeteaseMediaProvider({
    platform: "darwin",
    homeDirectory: "/Users/tester",
    now: () => NOW,
    runProcess: async () => {
      return { stdout: "p123\ncNeteaseMusic\nfcwd\n" };
    },
  });
  assert.deepEqual(await provider.current(), {
    status: "idle", title: "", artist: "", album: "",
    bundleId: "com.netease.163music", durationMs: 0, positionMs: 0,
    playbackRate: 0, updatedAt: NOW, error: null,
  });
});

test("clipboard provider hides common secrets and only writes validated text", async () => {
  const writes = [];
  const provider = new MacosClipboardProvider({
    platform: "darwin",
    now: () => NOW,
    runProcess: async () => ({ stdout: "https://example.com/path\n" }),
    writeClipboard: async (text) => writes.push(text),
  });
  assert.deepEqual(await provider.current(), {
    status: "ready",
    text: "https://example.com/path",
    sensitive: false,
    updatedAt: NOW,
    error: null,
  });
  assert.equal(clipboardKind("https://example.com/path"), "link");
  assert.equal(clipboardKind("const answer = 42;"), "code");
  assert.equal(isSensitiveClipboardText("api_key=abcdefghijklmnopqrstuvwxyz"), true);
  await provider.write("重新复制");
  assert.deepEqual(writes, ["重新复制"]);
  await assert.rejects(() => provider.write("password=correct-horse-battery-staple"), /敏感信息/);
});

test("TieZ clipboard provider returns ten ordered safe text and image records", async () => {
  const writes = [];
  const provider = new MacosTiezClipboardProvider({
    platform: "darwin",
    dataRoot: "/tmp/tiez-provider-test",
    accessDatabase: async () => {},
    now: () => NOW,
    readHistory: async () => [
      { id: 11, contentType: "url", content: "https://example.com", timestamp: NOW - 1 },
      { id: 12, contentType: "image", content: "/tmp/tiez-provider-test/attachments/image.png", timestamp: NOW - 2 },
      { id: 13, contentType: "text", content: "password=not-for-tab5", timestamp: NOW - 3 },
      ...Array.from({ length: 12 }, (_, index) => ({
        id: 20 + index,
        contentType: "text",
        content: `安全文本 ${index + 1}`,
        timestamp: NOW - 10 - index,
      })),
    ],
    writeClipboard: async (text) => writes.push(text),
  });
  const current = await provider.current();
  assert.equal(current.source, "tiez");
  assert.equal(current.sensitive, true);
  assert.equal(current.items.length, 10);
  assert.equal(current.items[0].kind, "link");
  assert.equal(current.items[1].kind, "image");
  assert.equal(Object.hasOwn(current.items[1], "text"), false);
  assert.equal(current.items.some((item) => item.preview.includes("not-for-tab5")), false);
  await provider.write("从 Tab5 复制");
  assert.deepEqual(writes, ["从 Tab5 复制"]);
});

test("Mac status parsers and provider expose bounded read-only metrics", async () => {
  assert.deepEqual(
    parseDiskUsage("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk 1000 250 750 25% /\n"),
    { diskPercent: 25, diskFreeBytes: 768_000 },
  );
  assert.deepEqual(parseBatteryStatus("InternalBattery 87%; charging;"), {
    batteryPercent: 87,
    charging: true,
  });
  assert.equal(parseMemoryPressure("System-wide memory free percentage: 43%"), 57);
  const cpuSamples = [
    [{ times: { user: 100, nice: 0, sys: 100, idle: 800, irq: 0 } }],
    [{ times: { user: 200, nice: 0, sys: 150, idle: 950, irq: 0 } }],
  ];
  const system = {
    cpus: () => cpuSamples.shift(),
    totalmem: () => 1_000,
    freemem: () => 250,
    uptime: () => 3_661,
    homedir: () => "/Users/tester",
    networkInterfaces: () => ({ en0: [{ family: "IPv4", internal: false, address: "192.168.1.8" }] }),
  };
  const provider = new MacosSystemStatusProvider({
    platform: "darwin",
    system,
    now: () => NOW,
    runProcess: async (executable) => {
      if (executable === "/bin/df") {
        return { stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk 1000 250 750 25% /\n" };
      }
      if (executable === "/usr/bin/memory_pressure") {
        return { stdout: "System-wide memory free percentage: 25%" };
      }
      return { stdout: "InternalBattery 87%; charging;" };
    },
  });
  assert.equal((await provider.current()).cpuPercent, null);
  const status = await provider.current();
  assert.equal(status.cpuPercent, 50);
  assert.equal(status.memoryPercent, 75);
  assert.equal(status.ipAddress, "192.168.1.8");
  assert.equal(status.uptimeSeconds, 3_661);
});

test("Mac status provider degrades individual denied system metrics without failing", async () => {
  const denied = () => { throw new Error("EPERM"); };
  const provider = new MacosSystemStatusProvider({
    platform: "darwin",
    system: {
      cpus: denied,
      totalmem: denied,
      freemem: denied,
      uptime: denied,
      homedir: denied,
      networkInterfaces: denied,
    },
    now: () => NOW,
    runProcess: async () => { throw new Error("EPERM"); },
  });
  const status = await provider.current();
  assert.equal(status.status, "ready");
  assert.equal(status.cpuPercent, null);
  assert.equal(status.memoryPercent, null);
  assert.equal(status.ipAddress, "");
  assert.equal(status.uptimeSeconds, 0);
});

test("LRCLIB client parses synchronized and plain lyric responses", async () => {
  assert.deepEqual(parseSyncedLyrics("[00:01.25]第一句\n[00:08.5]第二句"), [
    { startMs: 1_250, text: "第一句" },
    { startMs: 8_500, text: "第二句" },
  ]);
  let requestedUrl = null;
  const client = new LrcLibLyricsClient({
    fetchJson: async (url) => {
      requestedUrl = url;
      return { instrumental: false, syncedLyrics: "[00:01.00]第一句\n[00:04.00]第二句" };
    },
  });
  assert.deepEqual(await client.find({
    title: "歌曲", artist: "歌手", album: "专辑", durationMs: 233_000,
  }), {
    status: "synced",
    lines: [
      { startMs: 1_000, text: "第一句" },
      { startMs: 4_000, text: "第二句" },
    ],
  });
  assert.equal(requestedUrl.hostname, "lrclib.net");
  assert.equal(requestedUrl.searchParams.get("duration"), "233");
});

test("lyrics client prefers NetEase timed lyrics by bounded song id", async () => {
  const urls = [];
  const client = new LrcLibLyricsClient({
    fetchJson: async (url) => {
      urls.push(url);
      return { lrc: { lyric: "[00:01.00]第一句\n[00:04.00]第二句" } };
    },
  });
  assert.deepEqual(await client.find({
    title: "歌曲 (live | 典藏)", artist: "歌手", album: "专辑",
    bundleId: "com.netease.163music", sourceTrackId: "2155373481", durationMs: 233_000,
  }), {
    status: "synced",
    lines: [
      { startMs: 1_000, text: "第一句" },
      { startMs: 4_000, text: "第二句" },
    ],
  });
  assert.equal(urls.length, 1);
  assert.equal(urls[0].hostname, "music.163.com");
  assert.equal(urls[0].searchParams.get("id"), "2155373481");
});

test("desktop information service keeps an in-memory clipboard shelf and lyric window", async (t) => {
  const patches = [];
  const copied = [];
  const store = { setAssistant: (patch) => patches.push(patch) };
  const service = new DesktopInformationService({
    store,
    now: () => NOW,
    refreshIntervalMs: 60_000,
    mediaProvider: {
      current: async () => ({
        status: "playing", title: "歌曲", artist: "歌手", album: "专辑",
        bundleId: "player", durationMs: 10_000, positionMs: 5_100,
        playbackRate: 1, updatedAt: NOW, error: null,
      }),
      control: async (action) => ({ action }),
    },
    clipboardProvider: {
      current: async () => ({ status: "ready", text: "一段剪贴板内容", sensitive: false, updatedAt: NOW, error: null }),
      write: async (text) => { copied.push(text); return { message: "已复制回 Mac" }; },
    },
    systemStatusProvider: {
      current: async () => ({ status: "ready", cpuPercent: 10, memoryPercent: 20, updatedAt: NOW, error: null }),
    },
    lyricsClient: {
      find: async () => ({
        status: "synced",
        lines: [0, 2_000, 4_000, 6_000, 8_000].map((startMs, index) => ({ startMs, text: `第${index + 1}句` })),
      }),
    },
  });
  await service.start();
  t.after(() => service.close());
  const patch = patches.at(-1);
  assert.equal(patch.media.lyricsStatus, "synced");
  assert.equal(patch.media.lyricLines.find((line) => line.active).text, "第3句");
  assert.equal(patch.clipboard.items.length, 1);
  assert.equal(Object.hasOwn(patch.clipboard.items[0], "text"), false);
  await service.copyClipboard(patch.clipboard.items[0].id);
  assert.deepEqual(copied, ["一段剪贴板内容"]);
});

test("desktop information service exposes TieZ image metadata without leaking local paths", async (t) => {
  const patches = [];
  const copiedImages = [];
  const thumbnailData = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const service = new DesktopInformationService({
    store: { setAssistant: (patch) => patches.push(patch) },
    now: () => NOW,
    refreshIntervalMs: 60_000,
    mediaRefreshIntervalMs: 60_000,
    mediaProvider: {
      current: async () => ({ status: "idle", title: "", artist: "", album: "", durationMs: 0, positionMs: 0 }),
    },
    clipboardProvider: {
      current: async () => ({
        status: "ready",
        source: "tiez",
        items: [{
          sourceId: "tiez:42",
          kind: "image",
          imagePath: "/private/tiez/attachments/image.png",
          preview: "ignored",
          capturedAt: NOW,
        }],
        sensitive: false,
        updatedAt: NOW,
        error: null,
      }),
      writeImage: async (imagePath) => copiedImages.push(imagePath),
      thumbnail: async () => ({ data: thumbnailData, width: 176, height: 72 }),
    },
    systemStatusProvider: {
      current: async () => ({ status: "ready", cpuPercent: 10, memoryPercent: 20, updatedAt: NOW }),
    },
  });
  await service.start();
  t.after(() => service.close());
  const item = patches.at(-1).clipboard.items[0];
  assert.equal(patches.at(-1).clipboard.source, "tiez");
  assert.equal(item.kind, "image");
  assert.equal(Object.hasOwn(item, "imagePath"), false);
  await service.copyClipboard(item.id);
  assert.deepEqual(copiedImages, ["/private/tiez/attachments/image.png"]);
  const thumbnail = await service.clipboardThumbnail(item.id);
  assert.deepEqual(thumbnail.data, thumbnailData);
  assert.match(thumbnail.sha256, /^[a-f0-9]{64}$/u);
});
