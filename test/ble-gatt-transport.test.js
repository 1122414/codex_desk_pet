import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createEnvelope } from "../src/shared/device-protocol.js";
import {
  BleFragmentCodec,
  BleFragmentReassembler,
  BleGattTransport,
} from "../src/server/transports/ble-gatt-transport.js";

class FakeGattAdapter extends EventEmitter {
  writes = [];

  connect(peer) {
    this.peer = peer;
  }

  writeFragment(fragment, options) {
    this.writes.push({ fragment: Buffer.from(fragment), options });
    queueMicrotask(() => this.peer.emit("fragment", Buffer.from(fragment)));
  }
}

function createGattPair() {
  const left = new FakeGattAdapter();
  const right = new FakeGattAdapter();
  left.connect(right);
  right.connect(left);
  return { left, right };
}

test("BLE fragment codec reassembles out-of-order and duplicate MTU packets", () => {
  const serialized = JSON.stringify({ value: "x".repeat(1_500) });
  const fragments = BleFragmentCodec.fragment(serialized, 80);
  assert.ok(fragments.length > 20);
  assert.ok(fragments.every((fragment) => fragment.length <= 80));
  const reassembler = new BleFragmentReassembler();
  assert.equal(reassembler.accept(fragments[3]), null);
  assert.equal(reassembler.accept(fragments[3]), null);
  let result = null;
  for (const fragment of fragments.toReversed()) {
    const assembled = reassembler.accept(fragment);
    if (assembled !== null) result = assembled;
  }
  assert.equal(result, serialized);
});

test("BLE GATT transport carries a complete protocol envelope across fragments", async (t) => {
  const adapters = createGattPair();
  const left = new BleGattTransport({ adapter: adapters.left, mtuBytes: 72 });
  const right = new BleGattTransport({ adapter: adapters.right, mtuBytes: 72 });
  t.after(() => {
    left.close();
    right.close();
  });
  const message = createEnvelope({
    sequence: 1,
    type: "snapshot",
    payload: { task: "x".repeat(1_200), state: "running" },
    id: "ble-message-0001",
  });
  const received = new Promise((resolve) => right.once("message", resolve));
  left.send(message);
  assert.deepEqual(await received, message);
  assert.ok(adapters.left.writes.every(({ options }) => options.withoutResponse === true));

  const writeCount = adapters.left.writes.length;
  const heartbeat = createEnvelope({
    sequence: 2,
    type: "heartbeat",
    payload: { lastReceivedSequence: 1 },
    id: "ble-heartbeat-0001",
  });
  const heartbeatReceived = new Promise((resolve) => right.once("message", resolve));
  left.send(heartbeat);
  assert.deepEqual(await heartbeatReceived, heartbeat);
  assert.ok(adapters.left.writes
    .slice(writeCount)
    .every(({ options }) => options.withoutResponse === true));

  const commandWriteCount = adapters.left.writes.length;
  const command = createEnvelope({
    sequence: 3,
    type: "command",
    payload: { command: "media.control", commandId: "ble-command-0001", action: "next" },
    id: "ble-command-0001",
  });
  const commandReceived = new Promise((resolve) => right.once("message", resolve));
  left.send(command);
  assert.deepEqual(await commandReceived, command);
  assert.ok(adapters.left.writes
    .slice(commandWriteCount)
    .every(({ options }) => options.withoutResponse === false));
});
