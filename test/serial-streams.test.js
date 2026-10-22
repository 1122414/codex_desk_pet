import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createSerialStreams } from "../src/server/transports/serial-streams.js";

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const ioError = (code) => Object.assign(new Error(code), { code });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fakeHandle(overrides = {}) {
  return {
    closeCount: 0,
    async read() { throw ioError("EAGAIN"); },
    async write(buffer, offset, length) { return { bytesWritten: length }; },
    async close() { this.closeCount += 1; },
    ...overrides,
  };
}

test("serial read retries transient errno values without losing the next bytes", async (t) => {
  const responses = ["EAGAIN", "EWOULDBLOCK", "EINTR", Buffer.from("hello\n")];
  let active = 0;
  let maximumActive = 0;
  let calls = 0;
  const handle = fakeHandle({
    async read(buffer, offset, length, position) {
      assert.equal(position, null);
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      calls += 1;
      try {
        await nextTurn();
        const response = responses.shift();
        if (!Buffer.isBuffer(response)) throw ioError(response ?? "EAGAIN");
        assert.ok(length >= response.length);
        response.copy(buffer, offset);
        return { bytesRead: response.length };
      } finally {
        active -= 1;
      }
    },
  });
  const streams = createSerialStreams(handle, { retryMs: 1 });
  t.after(() => streams.close());
  const [chunk] = await once(streams.readable, "data");
  assert.equal(chunk.toString(), "hello\n");
  assert.ok(calls >= 4);
  assert.equal(maximumActive, 1);
  await streams.close();
  assert.equal(handle.closeCount, 1);
});

test("serial close cancels an idle read retry immediately and stops further reads", async () => {
  const attempted = deferred();
  let calls = 0;
  const handle = fakeHandle({
    async read() { calls += 1; attempted.resolve(); throw ioError("EAGAIN"); },
  });
  const streams = createSerialStreams(handle, { retryMs: 60_000 });
  streams.readable.resume();
  await attempted.promise;
  await nextTurn();
  assert.equal(calls, 1, "idle descriptor must not busy-poll before the retry timer");
  await streams.close();
  await nextTurn();
  assert.equal(calls, 1);
  assert.equal(handle.closeCount, 1);
});

test("serial read respects backpressure and resumes only when the consumer drains", async (t) => {
  let calls = 0;
  const handle = fakeHandle({
    async read(buffer, offset, length) {
      calls += 1;
      buffer.fill(calls, offset, offset + length);
      return { bytesRead: length };
    },
  });
  const streams = createSerialStreams(handle);
  t.after(() => streams.close());
  streams.readable.read(0);
  await nextTurn();
  const initialCalls = calls;
  const initialLength = streams.readable.readableLength;
  assert.ok(initialCalls > 0);
  assert.ok(initialLength >= streams.readable.readableHighWaterMark);
  await nextTurn();
  assert.equal(calls, initialCalls, "a full readable buffer must stop descriptor reads");
  const buffered = streams.readable.read(initialLength);
  assert.equal(buffered.length, initialLength);
  assert.equal(buffered[0], 1);
  await nextTurn();
  assert.ok(calls > initialCalls);
  await streams.close();
});

test("serial EOF ends input once instead of polling an unplugged descriptor", async () => {
  let reads = 0;
  const handle = fakeHandle({ async read() { reads += 1; return { bytesRead: 0 }; } });
  const streams = createSerialStreams(handle);
  const ended = once(streams.readable, "end");
  streams.readable.resume();
  await ended;
  await nextTurn();
  assert.equal(reads, 1);
  assert.equal(streams.readable.readableEnded, true);
  await streams.close();
  assert.equal(handle.closeCount, 1);
});

test("serial fatal read failure destroys the stream and releases its descriptor", async () => {
  let reads = 0;
  const failure = ioError("ENXIO");
  const handle = fakeHandle({ async read() { reads += 1; throw failure; } });
  const streams = createSerialStreams(handle);
  const error = once(streams.readable, "error");
  streams.readable.resume();
  assert.equal((await error)[0], failure);
  await streams.close();
  assert.equal(reads, 1);
  assert.equal(handle.closeCount, 1);
});

test("serial writes recover from transient errors and short writes without duplication", async () => {
  const outcomes = [ioError("EAGAIN"), 2, ioError("EINTR"), 0, 1, ioError("EWOULDBLOCK"), 3];
  const writes = [];
  const sent = [];
  const handle = fakeHandle({
    async write(buffer, offset, length, position) {
      assert.equal(position, null);
      writes.push({ offset, length });
      const outcome = outcomes.shift();
      if (outcome instanceof Error) throw outcome;
      assert.ok(outcome <= length);
      sent.push(Buffer.from(buffer.subarray(offset, offset + outcome)));
      return { bytesWritten: outcome };
    },
  });
  const streams = createSerialStreams(handle, { retryMs: 1 });
  await new Promise((resolve, reject) => streams.writable.write("abcdef", (error) => error ? reject(error) : resolve()));
  assert.equal(Buffer.concat(sent).toString(), "abcdef");
  assert.deepEqual(writes, [
    { offset: 0, length: 6 }, { offset: 0, length: 6 },
    { offset: 2, length: 4 }, { offset: 2, length: 4 }, { offset: 2, length: 4 },
    { offset: 3, length: 3 }, { offset: 3, length: 3 },
  ]);
  await streams.close();
});

for (const outcome of ["EAGAIN", "zero bytes"]) {
  test(`serial permanently blocked writes time out (${outcome}) and close once`, async () => {
    let writes = 0;
    const handle = fakeHandle({
      async write() {
        writes += 1;
        if (outcome === "EAGAIN") throw ioError("EAGAIN");
        return { bytesWritten: 0 };
      },
    });
    const streams = createSerialStreams(handle, { retryMs: 1, writeTimeoutMs: 30 });
    const streamError = once(streams.writable, "error");
    const callbackError = new Promise((resolve) => streams.writable.write("blocked", resolve));
    assert.match((await callbackError)?.message ?? "", /timed out/);
    assert.match((await streamError)[0].message, /timed out/);
    await streams.close();
    assert.ok(writes >= 1);
    assert.equal(handle.closeCount, 1);
  });
}

test("serial close waits for pending read and write before releasing the descriptor", async () => {
  const pendingRead = deferred();
  const pendingWrite = deferred();
  const readStarted = deferred();
  const writeStarted = deferred();
  const handle = fakeHandle({
    read() { readStarted.resolve(); return pendingRead.promise; },
    write() { writeStarted.resolve(); return pendingWrite.promise; },
  });
  const streams = createSerialStreams(handle);
  streams.readable.on("error", () => {});
  let dataEvents = 0;
  streams.readable.on("data", () => { dataEvents += 1; });
  const writeResult = new Promise((resolve) => streams.writable.write("x", resolve));
  await Promise.all([readStarted.promise, writeStarted.promise]);
  const closing = streams.close();
  const closingAgain = streams.close();
  await nextTurn();
  assert.equal(handle.closeCount, 0);
  pendingRead.resolve({ bytesRead: 1 });
  await nextTurn();
  assert.equal(handle.closeCount, 0, "the pending write also owns the descriptor");
  pendingWrite.resolve({ bytesWritten: 0 });
  await Promise.all([closing, closingAgain]);
  assert.match((await writeResult)?.message ?? "", /closed|destroyed/);
  assert.equal(dataEvents, 0, "late bytes must not enter a replacement connection");
  assert.equal(handle.closeCount, 1);
});

test("serial close failure is observable and does not close the descriptor twice", async () => {
  const failure = ioError("EIO");
  let closes = 0;
  const streams = createSerialStreams(fakeHandle({ async close() { closes += 1; throw failure; } }));
  const error = once(streams.readable, "error");
  await assert.rejects(streams.close(), (value) => value === failure);
  assert.equal((await error)[0], failure);
  await assert.rejects(streams.close(), (value) => value === failure);
  assert.equal(closes, 1);
});

test("serial close rejects queued writes without sending them through a released descriptor", async () => {
  const pendingWrite = deferred();
  const writeStarted = deferred();
  const sent = [];
  const handle = fakeHandle({
    write(buffer, offset, length) {
      sent.push(buffer.subarray(offset, offset + length).toString());
      writeStarted.resolve();
      return pendingWrite.promise;
    },
  });
  const streams = createSerialStreams(handle);
  streams.writable.on("error", () => {});
  const first = new Promise((resolve) => streams.writable.write("first", resolve));
  const second = new Promise((resolve) => streams.writable.write("second", resolve));
  await writeStarted.promise;
  const closing = streams.close();
  pendingWrite.resolve({ bytesWritten: 2 });
  const [firstError, secondError] = await Promise.all([first, second]);
  await closing;
  assert.match(firstError?.message ?? "", /closed|destroyed/);
  assert.match(secondError?.message ?? "", /closed|destroyed/);
  assert.deepEqual(sent, ["first"]);
  assert.equal(handle.closeCount, 1);
});
