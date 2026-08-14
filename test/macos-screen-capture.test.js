import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  MacosScreenCapture,
  parseMacDisplayList,
  spawnMacPointerThroughLaunchd,
} from "../src/server/macos-screen-capture.js";

class FakeCaptureChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;

  kill(signal) {
    this.killed = true;
    queueMicrotask(() => this.emit("exit", null, signal));
    return true;
  }
}

function packet(payload) {
  const data = Buffer.from(payload ?? []);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  return Buffer.concat([header, data]);
}

test("macOS screen capture normalizes a bounded display list", () => {
  assert.deepEqual(parseMacDisplayList(JSON.stringify({
    type: "displays",
    displays: [{ id: "42", name: "Tab5 Virtual", width: 1280, height: 720, x: 1512.4, y: 0 }],
  })), [{
    id: "42",
    name: "Tab5 Virtual",
    width: 1280,
    height: 720,
    x: 1512,
    y: 0,
  }]);
  assert.throws(() => parseMacDisplayList('{"type":"displays","displays":[{"id":"0"}]}'), /无效/);
});

test("macOS screen capture lists displays through the signed helper", async () => {
  const capture = new MacosScreenCapture({
    enabled: true,
    buildHelper: async () => "/tmp/CodexDeskScreenCapture",
    runList: async (binary) => {
      assert.equal(binary, "/tmp/CodexDeskScreenCapture");
      return { stdout: '{"type":"displays","displays":[{"id":"7","name":"虚拟屏","width":1280,"height":720,"x":1280,"y":0}]}' };
    },
  });
  assert.equal((await capture.listDisplays())[0].name, "虚拟屏");
});

test("macOS screen capture parses framed JPEG output and stops the helper", async () => {
  const child = new FakeCaptureChild();
  let actualArgs = null;
  const captureProvider = new MacosScreenCapture({
    enabled: true,
    buildHelper: async () => "/tmp/CodexDeskScreenCapture",
    spawnCapture: (_binary, args) => {
      actualArgs = args;
      queueMicrotask(() => child.stdout.write(packet()));
      return child;
    },
  });
  const capture = await captureProvider.startCapture({ displayId: "7", fps: 15, quality: 0.65 });
  assert.deepEqual(actualArgs, ["--capture", "7", "1280", "720", "15", "0.65"]);
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const framePromise = once(capture, "frame");
  const framed = packet(jpeg);
  child.stdout.write(framed.subarray(0, 5));
  child.stdout.write(framed.subarray(5));
  const [received] = await framePromise;
  assert.deepEqual(received, jpeg);
  const closePromise = once(capture, "close");
  capture.stop();
  await closePromise;
  assert.equal(child.killed, true);
});

test("macOS screen capture preserves a frame that races ahead of the ready marker", async () => {
  const child = new FakeCaptureChild();
  const earlyJpeg = Buffer.from([0xff, 0xd8, 0x03, 0x04, 0xff, 0xd9]);
  const captureProvider = new MacosScreenCapture({
    enabled: true,
    buildHelper: async () => "/tmp/CodexDeskScreenCapture",
    spawnCapture: () => {
      queueMicrotask(() => child.stdout.write(Buffer.concat([
        packet(earlyJpeg),
        packet(),
      ])));
      return child;
    },
  });

  const capture = await captureProvider.startCapture({ displayId: "7", fps: 5, quality: 0.45 });
  const [received] = await once(capture, "frame");
  assert.deepEqual(received, earlyJpeg);
  capture.stop();
});

test("macOS mouse helper parses bounded pointer events without capturing frames", async () => {
  const child = new FakeCaptureChild();
  let actualArgs = null;
  const captureProvider = new MacosScreenCapture({
    enabled: true,
    buildHelper: async () => "/tmp/CodexDeskScreenCapture",
    spawnPointer: (_binary, args) => {
      actualArgs = args;
      queueMicrotask(() => child.stdout.write('{"type":"ready"}\n'));
      return child;
    },
  });
  const pointer = await captureProvider.startPointer({ displayId: "7", fps: 45 });
  assert.deepEqual(actualArgs, ["--pointer", "7", "45"]);
  const eventPromise = once(pointer, "pointer");
  child.stdout.write('{"type":"pointer","x":63,"y":');
  child.stdout.write('127,"buttons":1,"inside":true,"scroll":-2}\n');
  const [event] = await eventPromise;
  assert.deepEqual(event, { x: 63, y: 127, buttons: 1, inside: true, scroll: -2 });
  const closePromise = once(pointer, "close");
  pointer.stop();
  await closePromise;
  assert.equal(child.killed, true);
});

test("macOS mouse helper uses an independent launchd job and cleans it up", async () => {
  const calls = [];
  const streams = new Map();
  const removed = [];
  const child = await spawnMacPointerThroughLaunchd(
    "/tmp/CodexDeskScreenCapture.app/Contents/MacOS/CodexDeskScreenCapture",
    ["--pointer", "7", "45"],
    {
      label: "com.codex-desk.pointer.test",
      uid: 501,
      makeTempDirectory: async () => "/tmp/codex-desk-pointer-test",
      makeFifos: async (paths) => calls.push(["mkfifo", ...paths]),
      openReadStream: (file) => {
        const stream = new PassThrough();
        streams.set(file, stream);
        return stream;
      },
      runLaunchctl: async (args) => {
        calls.push(args);
        if (args[0] === "print") return { stdout: "state = running\n\tpid = 4321\n" };
        return { stdout: "" };
      },
      removeDirectory: async (directory) => removed.push(directory),
      isProcessAlive: () => true,
    },
  );

  assert.deepEqual(calls.slice(0, 4), [
    ["mkfifo", "/tmp/codex-desk-pointer-test/stdout", "/tmp/codex-desk-pointer-test/stderr"],
    ["remove", "com.codex-desk.pointer.test"],
    [
      "submit",
      "-l", "com.codex-desk.pointer.test",
      "-o", "/tmp/codex-desk-pointer-test/stdout",
      "-e", "/tmp/codex-desk-pointer-test/stderr",
      "--",
      "/tmp/CodexDeskScreenCapture.app/Contents/MacOS/CodexDeskScreenCapture",
      "--pointer", "7", "45",
    ],
    ["print", "gui/501/com.codex-desk.pointer.test"],
  ]);
  assert.equal(child.stdout, streams.get("/tmp/codex-desk-pointer-test/stdout"));
  assert.equal(child.stderr, streams.get("/tmp/codex-desk-pointer-test/stderr"));

  const exitPromise = once(child, "exit");
  assert.equal(child.kill("SIGTERM"), true);
  assert.deepEqual(await exitPromise, [null, "SIGTERM"]);
  assert.deepEqual(calls.at(-1), ["remove", "com.codex-desk.pointer.test"]);
  assert.deepEqual(removed, ["/tmp/codex-desk-pointer-test"]);
});

test("macOS screen capture rejects unsafe parameters before spawning", async () => {
  const capture = new MacosScreenCapture({ enabled: true });
  await assert.rejects(
    capture.startCapture({ displayId: "7", width: 1920 }),
    /参数无效/,
  );
  await assert.rejects(
    new MacosScreenCapture({ enabled: false }).listDisplays(),
    /仅支持 macOS/,
  );
  await assert.rejects(
    capture.startPointer({ displayId: "7", fps: 120 }),
    /参数无效/,
  );
});
