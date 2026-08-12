import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  WebSocketFrameDecoder,
  WebSocketServerTransport,
  encodeWebSocketFrame,
} from "../src/server/transports/websocket-transport.js";

class FakeSocket extends EventEmitter {
  destroyed = false;
  writableLength = 0;
  writes = [];

  write(data) {
    this.writes.push(Buffer.from(data));
    return true;
  }

  end(data) {
    if (data) this.write(data);
    this.destroyed = true;
  }
}

test("WebSocket frame codec decodes split masked client frames", () => {
  const payload = Buffer.from("x".repeat(700));
  const frame = encodeWebSocketFrame(payload, {
    masked: true,
    maskKey: Buffer.from([1, 2, 3, 4]),
  });
  const decoder = new WebSocketFrameDecoder({ expectMasked: true });
  assert.deepEqual(decoder.push(frame.subarray(0, 17)), []);
  const decoded = decoder.push(frame.subarray(17));
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].opcode, 1);
  assert.deepEqual(decoded[0].payload, payload);
});

test("WebSocket frame codec rejects unmasked client frames and oversized payloads", () => {
  const decoder = new WebSocketFrameDecoder({ expectMasked: true, maxPayloadBytes: 10 });
  assert.throws(() => decoder.push(encodeWebSocketFrame("hello")), /must be masked/);
  const limited = new WebSocketFrameDecoder({ expectMasked: false, maxPayloadBytes: 2 });
  assert.throws(() => limited.push(encodeWebSocketFrame("large")), /payload limit/);
});

test("WebSocket server transport sends bounded binary desktop frames without JSON encoding", () => {
  const socket = new FakeSocket();
  const transport = new WebSocketServerTransport(socket);
  const payload = Buffer.from([0x43, 0x44, 0x53, 0x46, 0x01]);
  assert.equal(transport.sendBinary(payload), true);
  const decoder = new WebSocketFrameDecoder({ expectMasked: false, maxPayloadBytes: 1024 });
  const [frame] = decoder.push(socket.writes[0]);
  assert.equal(frame.opcode, 0x2);
  assert.deepEqual(frame.payload, payload);

  socket.writableLength = 600 * 1024;
  assert.equal(transport.sendBinary(payload), false);
  assert.equal(socket.writes.length, 1);
  transport.close();
});
