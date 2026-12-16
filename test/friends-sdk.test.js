import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { QQBot } from "@tencent-connect/qqbot-nodejs";
import { QQChannel, imageFor } from "../src/server/friends/qq.js";
import { Book } from "../src/server/friends/book.js";
import { bind } from "../src/server/friends/private-files.js";

// The SDK's own WebSocket implementation stands in for QQ. No external sockets or account are used.
const { WebSocketServer } = createRequire(import.meta.resolve("@tencent-connect/qqbot-nodejs"))("ws");
async function until(predicate) {
  for (let i = 0; i < 250; i++) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail("local QQ gateway deadline");
}

test("Tencent SDK handshake, owner C2C, rich media upload and unsolicited push use distinct QQ payloads", async t => {
  const dir = mkdtempSync(join(tmpdir(), "desk-qq-sdk-"));
  const owner = "owner_synthetic";
  bind(dir, "fish", { appId: "123456", appSecret: "only-for-loopback", owner });
  const book = new Book(dir);
  const messages = [], files = [], routes = [];
  let tokenFetches = 0, now = Date.now() - 60_000;
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    routes.push(pathname);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const payload = raw ? JSON.parse(raw) : {};
    res.setHeader("content-type", "application/json");
    if (pathname === "/app/getAppAccessToken") {
      if (++tokenFetches === 1) return res.writeHead(503).end("{}");
      return res.end(JSON.stringify({ access_token: "local", expires_in: 7200 }));
    }
    if (pathname === "/gateway") return res.end(JSON.stringify({ url: "ws://127.0.0.1:" + server.address().port }));
    if (pathname === "/v2/users/" + owner + "/files") {
      files.push(payload);
      return res.end(JSON.stringify({ file_uuid: "f", file_info: "ticket", ttl: 600 }));
    }
    if (pathname === "/v2/users/" + owner + "/messages") {
      messages.push(payload);
      return res.end(JSON.stringify({ id: String(messages.length) }));
    }
    res.writeHead(404).end("{}");
  });
  const gateway = new WebSocketServer({ server });
  let ws, seq = 0;
  const frame = (t, data) => ws.send(JSON.stringify({ op: 0, s: ++seq, t, d: data }));
  gateway.on("connection", socket => {
    ws = socket;
    socket.on("message", data => {
      const { op } = JSON.parse(data);
      if (op === 2) frame("READY", { session_id: "synthetic-session", user: { id: "robot" } });
      if (op === 1) ws.send(JSON.stringify({ op: 11 }));
    });
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
  });
  let channel;
  t.after(() => {
    channel?.close();
    for (const socket of gateway.clients) socket.terminate();
    gateway.close();
    server.close();
    server.closeAllConnections();
    book.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  let answers = 0, sdk;
  channel = new QQChannel({ dir, book, now: () => now,
    bot: opts => (sdk = new QQBot({ ...opts, baseUrl, tokenBaseUrl: baseUrl, reconnect: { maxAttempts: 0 } })),
    reply: async () => { answers++; return { text: "你好呀" }; } });
  channel.refresh();
  await until(() => tokenFetches === 1 && sdk.connectionState === "disconnected");
  assert.equal(channel.connected("fish"), false);
  for (let i = 0; i < 60; i++) channel.refresh();
  assert.equal(tokenFetches, 1);
  now += 60_000;
  channel.refresh();
  await until(() => channel.connected("fish"));
  assert.equal(tokenFetches, 2);
  const dm = (id, content, user_openid = owner) =>
    frame("C2C_MESSAGE_CREATE", { id, author: { user_openid }, content, timestamp: new Date().toISOString() });
  dm("forbidden", "陌生人", "foreign-user");
  dm("one", "在吗");
  dm("one", "在吗");
  await until(() => messages.length === 1);
  assert.equal(answers, 1);
  assert.equal(messages[0].msg_id, "one");
  assert.equal(messages[0].content, "你好呀");
  dm("two", "表情 小船");
  await until(() => messages.length === 2);
  assert.equal(files.length, 1);
  assert.deepEqual(Buffer.from(files[0].file_data,"base64"), imageFor("小船"));
  assert.equal(messages[1].msg_id, "two");
  assert.equal(messages[1].media.file_info, "ticket");
  dm("three", "开启分享");
  await until(() => messages.length === 3);
  assert.equal(await channel.share("fish", "story", "给你留了一艘船"), true);
  assert.equal(messages.length, 4);
  assert.ok(!("msg_id" in messages[3]) && !("event_id" in messages[3]));
  assert.equal(answers, 1);
  assert.ok(!routes.some(route => route.includes("foreign-user")));
});
