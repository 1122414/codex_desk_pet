import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DeskHttpServer } from "../src/server/http-server.js";
import { DeskStore } from "../src/server/desk-store.js";
import { TideRepository } from "../src/server/tide/repository.js";
import { TideService } from "../src/server/tide/service.js";

test("IM requires a local host, private session and CSRF on reads and writes, even for its avatar", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "tide-http-"));
  const store = new DeskStore();
  const tide = new TideService({ store, repository: new TideRepository(directory) });
  await tide.start({ schedule: false });
  const server = new DeskHttpServer({ store, bridge: {}, tide });
  t.after(async () => {
    await server.close();
    await tide.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { port } = await server.listen({ port: 0 });
  const url = "http://127.0.0.1:" + port;
  const inbox = url + "/api/tide";
  const start = await fetch(url + "/mail");
  assert.equal(start.status, 200);
  assert.match(start.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(await start.text(), /潮汐信箱/);
  assert.equal((await fetch(inbox)).status, 403);
  assert.equal((await fetch(inbox + "/portrait")).status, 403);
  const session = await fetch(url + "/api/session");
  const { csrfToken } = await session.json();
  const auth = { cookie: session.headers.get("set-cookie").split(";")[0], "x-codex-desk-csrf": csrfToken };
  const json = (body) => ({ method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ commandId: randomUUID(), ...body }) });
  assert.equal((await fetch(inbox, { headers: { ...auth, origin: "https://remote.invalid" } })).status, 403);
  const wrongHost = await new Promise((resolve, reject) => request(inbox, { headers: { ...auth, host: "remote.invalid:" + port } },
    (r) => { r.resume(); resolve(r.statusCode); }).on("error", reject).end());
  assert.equal(wrongHost, 403);
  const view = await fetch(inbox, { headers: auth });
  assert.equal(view.status, 200);
  assert.equal(view.headers.get("cache-control"), "no-store");
  assert.equal((await view.json()).policy.apps, false);
  const same = await fetch(inbox, { headers: { ...auth, "x-tide-revision": view.headers.get("x-tide-revision") } });
  assert.equal(same.status, 204);
  assert.equal((await fetch(inbox, json({ action: "policy", version: 0, patch: { shell: "anything" } }))).status, 400);
  assert.equal((await fetch(inbox, json({ action: "chat", text: "不会送到公共桌面的内容" }))).status, 200);
  await tide.idle();
  assert.doesNotMatch(await (await fetch(url + "/api/snapshot")).text(), /不会送到/);
  assert.match(await (await fetch(inbox, { headers: auth })).text(), /不会送到/);
  assert.equal((await fetch(inbox, json({ action: "explore" }))).status, 409);
  assert.equal((await fetch(inbox, json({ action: "command", path: "/etc" }))).status, 409);
});
