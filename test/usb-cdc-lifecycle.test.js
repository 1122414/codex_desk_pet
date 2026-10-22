import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);
const serialStreamsUrl = new URL("../src/server/transports/serial-streams.js", import.meta.url).href;

// Keep a blocked serial read out of the test runner's shared libuv worker pool.
// The Python fixture owns only its new PTY and exits when the child closes stdin.
const probe = String.raw`
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants, fstatSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
const { createSerialStreams } = await import(process.argv[1]);
const python = String.raw\x60
import base64, hashlib, json, os, pty, select, sys, time, tty
master, slave = pty.openpty()
tty.setraw(slave)
print(json.dumps({"path": os.ttyname(slave)}), flush=True)
try:
    for line in sys.stdin:
        command = json.loads(line)
        if command["type"] == "write":
            data = base64.b64decode(command["data"])
            offset = 0
            while offset < len(data):
                offset += os.write(master, data[offset:])
            result = {"bytes": offset}
        else:
            data = bytearray()
            deadline = time.monotonic() + 5
            while len(data) < command["bytes"] and time.monotonic() < deadline:
                if select.select([master], [], [], 0.1)[0]:
                    data.extend(os.read(master, command["bytes"] - len(data)))
            result = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        print(json.dumps(result), flush=True)
finally:
    os.close(master)
    os.close(slave)
\x60;
const fixture = spawn("python3", ["-u", "-c", python], { stdio: ["pipe", "pipe", "pipe"] });
let fixtureError = "";
fixture.stderr.on("data", (chunk) => { fixtureError += chunk; });
const lines = createInterface({ input: fixture.stdout });
const fixtureExited = once(fixture, "exit");
const receive = async () => JSON.parse((await once(lines, "line"))[0]);
const command = (value) => {
  const response = receive();
  fixture.stdin.write(JSON.stringify(value) + "\n");
  return response;
};
const { path } = await receive();
const flags = constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK;
let active = null;
try {
  for (let cycle = 0; cycle < 12; cycle += 1) {
    const handle = await open(path, flags);
    const fd = handle.fd;
    active = createSerialStreams(handle, { retryMs: 5 });
    active.readable.on("error", () => {});
    active.writable.on("error", () => {});
    active.readable.resume();
    await sleep(25);
    await active.close();
    assert.throws(() => fstatSync(fd), { code: "EBADF" });
    await stat(new URL(process.argv[1]));
    active = null;
  }
  const handle = await open(path, flags);
  const fd = handle.fd;
  active = createSerialStreams(handle, { retryMs: 5 });
  const errors = [];
  active.readable.on("error", (error) => errors.push(error));
  active.writable.on("error", (error) => errors.push(error));
  const chunks = [];
  active.readable.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  const incoming = Buffer.from("{\"type\":\"heartbeat\",\"label\":\"连接\"}\n");
  await sleep(35);
  await command({ type: "write", data: incoming.subarray(0, 9).toString("base64") });
  await sleep(25);
  await command({ type: "write", data: incoming.subarray(9).toString("base64") });
  const inputDeadline = Date.now() + 2_000;
  while (Buffer.concat(chunks).length < incoming.length && Date.now() < inputDeadline) await sleep(10);
  assert.deepEqual(Buffer.concat(chunks), incoming);

  const outgoing = Buffer.alloc(256 * 1024, 0x61);
  let writeCompleted = false;
  const written = new Promise((resolve, reject) => {
    active.writable.write(outgoing, (error) => {
      writeCompleted = true;
      if (error) reject(error); else resolve();
    });
  });
  await sleep(60);
  assert.equal(writeCompleted, false, "PTY must apply backpressure before its peer drains output");
  const received = await command({ type: "read", bytes: outgoing.length });
  await written;
  assert.equal(received.bytes, outgoing.length);
  assert.equal(received.sha256, createHash("sha256").update(outgoing).digest("hex"));
  await active.close();
  assert.throws(() => fstatSync(fd), { code: "EBADF" });
  active = null;
  await stat(new URL(process.argv[1]));
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ idleCloseCycles: 12, inputBytes: incoming.length, outputBytes: received.bytes }));
} finally {
  if (active) await active.close();
  fixture.stdin.end();
  const [code] = await fixtureExited;
  assert.equal(code, 0, fixtureError);
}
`.replaceAll("\\x60", "`");

test("USB serial streams release idle PTYs across reconnects and preserve delayed bidirectional data", {
  skip: !["darwin", "linux"].includes(process.platform),
  timeout: 20_000,
}, async () => {
  const { stdout, stderr } = await execFileAsync(process.execPath, [
    "--input-type=module", "-e", probe, serialStreamsUrl,
  ], { timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 });
  assert.equal(stderr, "");
  const report = JSON.parse(stdout.trim());
  assert.equal(report.idleCloseCycles, 12);
  assert.ok(report.inputBytes > 0);
  assert.equal(report.outputBytes, 256 * 1024);
});
