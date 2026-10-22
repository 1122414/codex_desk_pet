import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createEnvelope, DESKTOP_FRAME, serializeEnvelope } from "../src/shared/device-protocol.js";
import {
  encodeUsbBinaryChunk,
  USB_CDC_BAUD_RATE,
  UsbCdcTransport,
  UsbDeviceManager,
} from "../src/server/transports/usb-cdc-transport.js";

test("USB closes a stalled output queue instead of retaining unlimited messages", () => {
  const transport = new UsbCdcTransport({
    readable: new PassThrough(), writable: new PassThrough(),
    devicePath: "/dev/cu.usbmodem-test", closeHandle: () => {},
  });
  let failure;
  transport.on("error", (error) => { failure = error; });
  try {
    for (let sequence = 1; sequence <= 5000 && transport.open; sequence += 1) {
      transport.send(createEnvelope({ type: "snapshot", sequence,
        payload: { revision: sequence, data: "x".repeat(4096) } }));
    }
    assert.equal(transport.open, false);
    assert.match(failure?.message ?? "", /queue/i);
    assert.equal(transport.outputQueue.length, 0);
  } finally {
    transport.close();
  }
});

test("USB CDC uses a video-capable line rate", () => {
  assert.equal(USB_CDC_BAUD_RATE, 921_600);
});

class FakeUsbTransport extends EventEmitter {
  constructor(devicePath) {
    super();
    this.devicePath = devicePath;
    this.kind = "usb";
    this.wakeCount = 0;
  }

  send() {}

  wakeDevice() {
    this.wakeCount += 1;
  }

  close() {
    this.emit("close");
  }
}

test("USB transport wakes the device and requests descriptor release once", async () => {
  const readable = new PassThrough();
  const writable = new PassThrough();
  let closed = 0;
  const transport = new UsbCdcTransport({
    handle: 123,
    readable,
    writable,
    devicePath: "/dev/cu.usbmodem-test",
    closeHandle: () => {
      closed += 1;
    },
  });
  let output = "";
  writable.on("data", (chunk) => {
    output += chunk.toString("utf8");
  });

  transport.wakeDevice();
  assert.equal(output, "\n\n");
  transport.close();
  transport.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, 1);
});

test("USB transport sends wake through the same retryable output stream as frames", async () => {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const writes = [];
  writable.on("data", (value) => writes.push(value.toString()));
  const transport = new UsbCdcTransport({
    handle: {
      write: async (value) => {
        assert.fail("wake must not bypass nonblocking short-write handling");
      },
    },
    readable,
    writable,
    devicePath: "/dev/cu.usbmodem-test",
    closeHandle: () => {},
  });

  transport.wakeDevice();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(writes, ["\n\n"]);
  transport.close();
});

for (const initialBuffer of ["", '{"type":"ack","sequence":']) {
  test(`USB wake reaches the board with ${initialBuffer ? "a partial JSON line" : "an empty line buffer"}`, async (t) => {
    const writable = new PassThrough();
    const transport = new UsbCdcTransport({
      readable: new PassThrough(), writable,
      devicePath: "/dev/cu.usbmodem-test", closeHandle: () => {},
    });
    t.after(async () => {
      transport.close();
      await transport.closed;
    });
    let receiveBuffer = initialBuffer;
    let wakeRequested = false;
    const receivedLines = [];
    // Model UsbTransport::poll(): nonempty lines go to the protocol handler,
    // while empty lines set a single wake flag consumed after the input poll.
    writable.on("data", (chunk) => {
      for (const character of chunk.toString("utf8")) {
        if (character !== "\n") {
          receiveBuffer += character;
          continue;
        }
        const line = receiveBuffer.trim();
        if (line) receivedLines.push(line);
        else wakeRequested = true;
        receiveBuffer = "";
      }
    });
    const consumeWakeRequest = () => {
      const requested = wakeRequested;
      wakeRequested = false;
      return requested;
    };

    transport.wakeDevice();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(consumeWakeRequest(), true);
    assert.equal(consumeWakeRequest(), false);
    assert.equal(receiveBuffer, "");
    assert.deepEqual(receivedLines, initialBuffer ? [initialBuffer] : []);
  });
}

test("USB discovery waits for descriptor release before reopening and during shutdown", async () => {
  const transports = [];
  const releases = [];
  const manager = new UsbDeviceManager({
    hub: { attachTransport() {} },
    explicitPaths: ["/dev/cu.usbmodem-test"],
    openTransport: async (devicePath) => {
      const transport = new UsbCdcTransport({
        readable: new PassThrough(), writable: new PassThrough(), devicePath,
        closeHandle: () => new Promise((resolve) => releases.push(resolve)),
      });
      transports.push(transport);
      return transport;
    },
  });
  await manager.scan();
  transports[0].close();
  await manager.scan();
  assert.equal(transports.length, 1);
  releases.shift()();
  await transports[0].closed;
  await manager.scan();
  assert.equal(transports.length, 2);
  let stopped = false;
  const stopping = manager.close().then(() => { stopped = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  releases.shift()();
  await stopping;
  assert.equal(stopped, true);
});

test("USB transport absorbs late stream errors while closing", async () => {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const transport = new UsbCdcTransport({
    handle: 123,
    readable,
    writable,
    devicePath: "/dev/cu.usbmodem-test",
    closeHandle: () => {},
  });

  transport.close();
  writable.emit("error", new Error("late write"));
});

test("USB transport discards a partial startup frame and resumes at the next line", async (t) => {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const transport = new UsbCdcTransport({
    handle: 123,
    readable,
    writable,
    devicePath: "/dev/cu.usbmodem-test",
    closeHandle: () => {},
  });
  t.after(() => {
    transport.close();
    readable.destroy();
    writable.destroy();
  });
  const message = createEnvelope({
    sequence: 6,
    type: "heartbeat",
    payload: { lastReceivedSequence: 0 },
    id: "usb-startup-sync",
  });
  const received = new Promise((resolve) => transport.once("message", resolve));
  readable.write(`tail-of-an-old-frame}\n${serializeEnvelope(message, "usb")}\n`);

  assert.deepEqual(await received, message);
  assert.equal(transport.open, true);
});

test("USB transport chunks one desktop frame until the device acknowledges it", async () => {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const transport = new UsbCdcTransport({
    handle: 123,
    readable,
    writable,
    devicePath: "/dev/cu.usbmodem-test",
    closeHandle: () => {},
    binaryChunkDelayMs: 0,
  });
  const packets = [];
  readable.write("\n");
  writable.on("data", (chunk) => {
    const packet = Buffer.from(chunk);
    packets.push(packet);
    if (packet.subarray(0, 4).toString("ascii") !== "CDUC") return;
    const nextOffset = packet.readUInt32BE(8) + packet.readUInt32BE(12);
    setImmediate(() => readable.write(
      `CDUA${nextOffset.toString(16).padStart(8, "0")}\n`,
    ));
  });
  const payload = Buffer.alloc(DESKTOP_FRAME.headerBytes + 16_384);
  payload.write(DESKTOP_FRAME.magic, 0, 4, "ascii");
  payload.writeUInt32BE(1, 16);

  const firstWritten = new Promise((resolve) => transport.once("binaryWritten", resolve));
  assert.equal(transport.sendBinary(payload), true);
  assert.equal(transport.sendBinary(payload), false);
  transport.send(createEnvelope({
    sequence: 7,
    type: "heartbeat",
    payload: { lastReceivedSequence: 0 },
    id: "usb-control-between-chunks",
  }));
  assert.equal(await firstWritten, 1);
  const binaryPackets = packets.filter((packet) => packet.subarray(0, 4).toString("ascii") === "CDUC");
  const reconstructed = Buffer.concat(binaryPackets.map((packet) => packet.subarray(16)));
  assert.ok(packets.length >= 3);
  const controlIndex = packets.findIndex((packet) => packet[0] === 0x7b);
  assert.ok(controlIndex > 0 && controlIndex < packets.length - 1);
  let offset = 0;
  for (const packet of binaryPackets) {
    assert.ok(packet.length <= 4_112);
    assert.equal(packet.readUInt32BE(4), payload.length);
    assert.equal(packet.readUInt32BE(8), offset);
    assert.equal(packet.readUInt32BE(12), packet.length - 16);
    offset += packet.length - 16;
  }
  assert.deepEqual(reconstructed, payload);
  assert.equal(transport.acknowledgeBinaryFrame(2), false);
  assert.equal(transport.acknowledgeBinaryFrame(1), true);
  const secondWritten = new Promise((resolve) => transport.once("binaryWritten", resolve));
  payload.writeUInt32BE(2, 16);
  assert.equal(transport.sendBinary(payload), true);
  assert.equal(await secondWritten, 2);
  assert.throws(() => encodeUsbBinaryChunk({
    totalBytes: 512 * 1024 + 57,
    offset: 0,
    chunk: Buffer.alloc(1),
  }), /frame boundary/);
  transport.close();
});

test("USB transport recovers when a desktop frame acknowledgement is lost", async () => {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const transport = new UsbCdcTransport({
    handle: 123,
    readable,
    writable,
    devicePath: "/dev/cu.usbmodem-test",
    closeHandle: () => {},
    binaryChunkDelayMs: 0,
    binaryChunkAckTimeoutMs: 0,
    binaryAckTimeoutMs: 10,
  });
  const payload = Buffer.alloc(DESKTOP_FRAME.headerBytes + 64);
  payload.write(DESKTOP_FRAME.magic, 0, 4, "ascii");
  payload.writeUInt32BE(1, 16);

  let timedOut = null;
  transport.once("binaryAcknowledgementTimeout", (frameId) => {
    timedOut = frameId;
  });
  assert.equal(transport.sendBinary(payload), true);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(timedOut, 1);
  payload.writeUInt32BE(2, 16);
  assert.equal(transport.sendBinary(payload), true);
  transport.close();
});

test("USB discovery coalesces overlapping scans while a port is opening", async (t) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let opens = 0;
  const attached = [];
  const manager = new UsbDeviceManager({
    hub: { attachTransport: (transport) => attached.push(transport) },
    explicitPaths: ["/dev/cu.usbmodem-test"],
    openTransport: async (path) => { opens += 1; await pending; return new FakeUsbTransport(path); },
  });
  t.after(() => manager.close());
  const scans = [manager.scan(), manager.scan(), manager.scan()];
  release();
  await Promise.all(scans);
  assert.equal(opens, 1);
  assert.equal(attached.length, 1);
});

test("USB discovery closes a late port instead of attaching after shutdown", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const transport = new FakeUsbTransport("/dev/cu.usbmodem-test");
  let closed = 0;
  let attached = 0;
  transport.on("close", () => { closed += 1; });
  const manager = new UsbDeviceManager({
    hub: { attachTransport: () => { attached += 1; } },
    explicitPaths: [transport.devicePath],
    openTransport: async () => { await pending; return transport; },
  });
  const scan = manager.scan();
  const stopping = manager.close();
  release();
  await Promise.all([scan, stopping]);
  assert.equal(attached, 0);
  assert.equal(closed, 1);
});

test("USB device manager attaches each configured CDC port without sending a second wake", async (t) => {
  const attached = [];
  const opened = [];
  const hub = {
    attachTransport: (transport) => attached.push(transport),
  };
  const manager = new UsbDeviceManager({
    hub,
    explicitPaths: ["/dev/cu.usbmodem-test"],
    autoDiscover: true,
    pollIntervalMs: 60_000,
    listPorts: async () => ["/dev/cu.usbmodem-test", "/dev/ttyACM0"],
    openTransport: async (devicePath) => {
      opened.push(devicePath);
      return new FakeUsbTransport(devicePath);
    },
  });
  t.after(() => manager.close());
  await manager.start();
  assert.deepEqual(opened, ["/dev/cu.usbmodem-test", "/dev/ttyACM0"]);
  assert.deepEqual(attached.map((transport) => transport.wakeCount), [0, 0]);
  await manager.scan();
  assert.equal(opened.length, 2);
  attached[0].close();
  await manager.scan();
  assert.equal(opened.filter((devicePath) => devicePath === "/dev/cu.usbmodem-test").length, 2);
});
