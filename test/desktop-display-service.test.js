import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { DesktopDisplayService } from "../src/server/desktop-display-service.js";

class FakeCapture extends EventEmitter {
  stopped = false;

  stop() {
    this.stopped = true;
  }
}

class FakeHub extends EventEmitter {
  starts = [];
  stops = [];
  frames = [];
  sendResult = true;

  async startDesktopStream(deviceId, options) {
    this.starts.push({ deviceId, options });
    return { deviceId, streamId: options.streamId, transport: "usb" };
  }

  sendDesktopFrame(deviceId, streamId, jpeg) {
    this.frames.push({ deviceId, streamId, jpeg });
    return { sent: this.sendResult };
  }

  async stopDesktopStream(deviceId, streamId) {
    this.stops.push({ deviceId, streamId });
    return { stopped: true };
  }
}

test("desktop display service starts a selected Mac display and reports sent and dropped frames", async () => {
  const hub = new FakeHub();
  const capture = new FakeCapture();
  const captureProvider = {
    enabled: true,
    listDisplays: async () => [{ id: "7", name: "Tab5 Virtual", width: 1280, height: 720, x: 1280, y: 0 }],
    startCapture: async () => capture,
    close() {},
  };
  const service = new DesktopDisplayService({
    hub,
    captureProvider,
    streamIdFactory: () => "1234567890abcdef",
    now: () => 1_800_000_000_000,
  });

  const started = await service.start({ deviceId: "tab5-desk-1", displayId: "7", fps: 15 });
  assert.equal(started.state, "running");
  assert.equal(started.displayName, "Tab5 Virtual");
  assert.equal(started.transport, "usb");
  assert.equal(hub.starts[0].options.streamId, "1234567890abcdef");

  capture.emit("frame", Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  hub.sendResult = false;
  capture.emit("frame", Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]));
  assert.equal(service.status().framesSent, 1);
  assert.equal(service.status().framesDropped, 1);

  const stopped = await service.stop();
  assert.equal(stopped.state, "idle");
  assert.equal(stopped.stopped, true);
  assert.equal(capture.stopped, true);
  assert.deepEqual(hub.stops, [{ deviceId: "tab5-desk-1", streamId: "1234567890abcdef" }]);
  await service.close();
});

test("desktop display service restores capture when the USB device reconnects", async () => {
  const hub = new FakeHub();
  const captures = [new FakeCapture(), new FakeCapture()];
  let captureIndex = 0;
  const service = new DesktopDisplayService({
    hub,
    captureProvider: {
      enabled: true,
      listDisplays: async () => [{ id: "9", name: "Virtual", width: 1280, height: 720, x: 0, y: 0 }],
      startCapture: async () => captures[captureIndex++],
      close() {},
    },
    streamIdFactory: () => "fedcba0987654321",
  });
  await service.start({ deviceId: "tab5-desk-2", displayId: "9" });
  hub.emit("desktopStreamLost", {
    deviceId: "tab5-desk-2",
    streamId: "fedcba0987654321",
    error: "USB 已断开",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.status().state, "failed");
  assert.equal(service.status().error, "USB 已断开");
  assert.equal(captures[0].stopped, true);
  assert.equal(hub.stops.length, 0);
  hub.emit("deviceConnected", { deviceId: "tab5-desk-2", transport: "usb" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.status().state, "running");
  assert.equal(hub.starts.length, 2);
  assert.equal(captures[1].stopped, false);
  await service.close();
});

test("explicitly stopping a desktop display disables reconnect restoration", async () => {
  const hub = new FakeHub();
  const service = new DesktopDisplayService({
    hub,
    captureProvider: {
      enabled: true,
      listDisplays: async () => [{ id: "9", name: "Virtual", width: 1280, height: 720, x: 0, y: 0 }],
      startCapture: async () => new FakeCapture(),
      close() {},
    },
    streamIdFactory: () => "abcdef1234567890",
  });
  await service.start({ deviceId: "tab5-desk-2", displayId: "9" });
  await service.stop();
  hub.emit("deviceConnected", { deviceId: "tab5-desk-2", transport: "usb" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.status().state, "idle");
  assert.equal(hub.starts.length, 1);
  await service.close();
});

test("desktop display service rejects stale display selections before starting the device", async () => {
  const hub = new FakeHub();
  const service = new DesktopDisplayService({
    hub,
    captureProvider: {
      enabled: true,
      listDisplays: async () => [],
      startCapture: async () => new FakeCapture(),
      close() {},
    },
    streamIdFactory: () => "1111111111111111",
  });
  await assert.rejects(
    service.start({ deviceId: "tab5-desk-3", displayId: "7" }),
    /不存在/,
  );
  assert.equal(service.status().state, "failed");
  assert.equal(hub.starts.length, 0);
  await service.close();
});
