import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { DesktopDisplayService } from "../src/server/desktop-display-service.js";

class FakePointer extends EventEmitter {
  stopped = false;

  stop() {
    this.stopped = true;
  }
}

class FakeHub extends EventEmitter {
  starts = [];
  stops = [];
  pointers = [];
  sendResult = true;
  transport = "usb";
  effectiveFps = null;
  devices = [];
  startFailures = 0;

  async startPointerInput(deviceId, options) {
    this.starts.push({ deviceId, options });
    if (this.startFailures > 0) {
      this.startFailures -= 1;
      throw new Error("POINTER_ALREADY_ACTIVE");
    }
    return {
      deviceId,
      streamId: options.streamId,
      transport: this.transport,
      fps: this.effectiveFps ?? options.fps,
    };
  }

  listDevices() {
    return this.devices;
  }

  sendPointerInput(deviceId, streamId, pointer) {
    this.pointers.push({ deviceId, streamId, pointer });
    return { sent: this.sendResult };
  }

  async stopPointerInput(deviceId, streamId) {
    this.stops.push({ deviceId, streamId });
    return { stopped: true };
  }
}

test("desktop display service routes Mac pointer events to the native Tab5 UI", async () => {
  const hub = new FakeHub();
  const pointer = new FakePointer();
  const captureProvider = {
    enabled: true,
    listDisplays: async () => [{ id: "7", name: "Tab5 Virtual", width: 1280, height: 720, x: 1280, y: 0 }],
    startPointer: async () => pointer,
    close() {},
  };
  const service = new DesktopDisplayService({
    hub,
    captureProvider,
    streamIdFactory: () => "1234567890abcdef",
    now: () => 1_800_000_000_000,
  });

  const started = await service.start({ deviceId: "tab5-desk-1", displayId: "7", fps: 45 });
  assert.equal(started.state, "running");
  assert.equal(started.displayName, "Tab5 Virtual");
  assert.equal(started.transport, "usb");
  assert.equal(hub.starts[0].options.streamId, "1234567890abcdef");

  assert.equal(started.mode, "pointer");
  pointer.emit("pointer", { x: 120, y: 240, buttons: 0, inside: true });
  hub.sendResult = false;
  pointer.emit("pointer", { x: 120, y: 240, buttons: 1, inside: true });
  assert.equal(service.status().eventsSent, 1);
  assert.equal(service.status().eventsDropped, 1);
  assert.equal(service.status().framesSent, 0);

  const stopped = await service.stop();
  assert.equal(stopped.state, "idle");
  assert.equal(stopped.stopped, true);
  assert.equal(pointer.stopped, true);
  assert.deepEqual(hub.stops, [{ deviceId: "tab5-desk-1", streamId: "1234567890abcdef" }]);
  await service.close();
});

test("desktop display service uses the BLE rate selected by the device hub", async () => {
  const hub = new FakeHub();
  hub.transport = "ble";
  hub.effectiveFps = 15;
  let captureFps = null;
  const service = new DesktopDisplayService({
    hub,
    captureProvider: {
      enabled: true,
      listDisplays: async () => [{ id: "8", name: "Tab5 BLE", width: 1280, height: 720 }],
      startPointer: async ({ fps }) => {
        captureFps = fps;
        return new FakePointer();
      },
      close() {},
    },
    streamIdFactory: () => "2234567890abcdef",
  });

  const started = await service.start({ deviceId: "tab5-ble", displayId: "8", fps: 45 });
  assert.equal(started.transport, "ble");
  assert.equal(started.fps, 15);
  assert.equal(captureFps, 15);
  await service.close();
});

test("desktop display service fails over an interrupted USB pointer to an online BLE device", async () => {
  const hub = new FakeHub();
  hub.devices = [{ deviceId: "tab5-desk-ble", connected: true, transports: ["ble"] }];
  const pointers = [new FakePointer(), new FakePointer()];
  let pointerIndex = 0;
  const service = new DesktopDisplayService({
    hub,
    captureProvider: {
      enabled: true,
      listDisplays: async () => [{ id: "10", name: "Virtual", width: 1280, height: 720 }],
      startPointer: async () => pointers[pointerIndex++],
      close() {},
    },
    streamIdFactory: () => pointerIndex === 0 ? "3234567890abcdef" : "4234567890abcdef",
  });
  await service.start({ deviceId: "tab5-desk-ble", displayId: "10", fps: 45 });
  hub.transport = "ble";
  hub.effectiveFps = 15;
  hub.emit("pointerInputLost", {
    deviceId: "tab5-desk-ble",
    streamId: "3234567890abcdef",
    error: "USB 已断开",
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.status().state, "running");
  assert.equal(service.status().transport, "ble");
  assert.equal(service.status().fps, 15);
  assert.equal(pointers[0].stopped, true);
  assert.equal(pointers[1].stopped, false);
  await service.close();
});

test("desktop display service retries BLE failover while the device clears its stale USB pointer", async () => {
  const hub = new FakeHub();
  hub.devices = [{ deviceId: "tab5-desk-retry", connected: true, transports: ["ble"] }];
  const pointers = [new FakePointer(), new FakePointer()];
  let pointerIndex = 0;
  const service = new DesktopDisplayService({
    hub,
    captureProvider: {
      enabled: true,
      listDisplays: async () => [{ id: "11", name: "Virtual", width: 1280, height: 720 }],
      startPointer: async () => pointers[pointerIndex++],
      close() {},
    },
    streamIdFactory: () => pointerIndex === 0 ? "5234567890abcdef" : "6234567890abcdef",
    restartDelayMs: 5,
  });
  await service.start({ deviceId: "tab5-desk-retry", displayId: "11", fps: 45 });
  hub.transport = "ble";
  hub.effectiveFps = 15;
  hub.startFailures = 1;
  hub.emit("pointerInputLost", {
    deviceId: "tab5-desk-retry",
    streamId: "5234567890abcdef",
    error: "USB 已断开",
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(hub.starts.length, 3);
  assert.equal(service.status().state, "running");
  assert.equal(service.status().transport, "ble");
  assert.equal(service.status().fps, 15);
  assert.equal(pointers[0].stopped, true);
  assert.equal(pointers[1].stopped, false);
  await service.close();
});

test("desktop display service restores pointer routing when the USB device reconnects", async () => {
  const hub = new FakeHub();
  const pointers = [new FakePointer(), new FakePointer()];
  let pointerIndex = 0;
  const service = new DesktopDisplayService({
    hub,
    captureProvider: {
      enabled: true,
      listDisplays: async () => [{ id: "9", name: "Virtual", width: 1280, height: 720, x: 0, y: 0 }],
      startPointer: async () => pointers[pointerIndex++],
      close() {},
    },
    streamIdFactory: () => "fedcba0987654321",
  });
  await service.start({ deviceId: "tab5-desk-2", displayId: "9" });
  hub.emit("pointerInputLost", {
    deviceId: "tab5-desk-2",
    streamId: "fedcba0987654321",
    error: "USB 已断开",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.status().state, "failed");
  assert.equal(service.status().error, "USB 已断开");
  assert.equal(pointers[0].stopped, true);
  assert.equal(hub.stops.length, 0);
  hub.emit("deviceConnected", { deviceId: "tab5-desk-2", transport: "usb" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.status().state, "running");
  assert.equal(hub.starts.length, 2);
  assert.equal(pointers[1].stopped, false);
  await service.close();
});

test("explicitly stopping pointer routing disables reconnect restoration", async () => {
  const hub = new FakeHub();
  const service = new DesktopDisplayService({
    hub,
    captureProvider: {
      enabled: true,
      listDisplays: async () => [{ id: "9", name: "Virtual", width: 1280, height: 720, x: 0, y: 0 }],
      startPointer: async () => new FakePointer(),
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
      startPointer: async () => new FakePointer(),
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

test("desktop display service requires a 1280 by 720 virtual display", async () => {
  const hub = new FakeHub();
  const service = new DesktopDisplayService({
    hub,
    captureProvider: {
      enabled: true,
      listDisplays: async () => [{ id: "8", name: "Wrong", width: 1920, height: 1080, x: 0, y: 0 }],
      startPointer: async () => new FakePointer(),
      close() {},
    },
    streamIdFactory: () => "2222222222222222",
  });
  await assert.rejects(
    service.start({ deviceId: "tab5-desk-4", displayId: "8" }),
    /1280 × 720/,
  );
  assert.equal(hub.starts.length, 0);
  await service.close();
});
