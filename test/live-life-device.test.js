import test from "node:test";
import assert from "node:assert/strict";
import { checkLifeDevice } from "../scripts/check-life-device.mjs";

function fixture({ count = 1, board, inbox } = {}) {
  const calls = [];
  const request = async (url, { headers, method = "GET", body, redirect }) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, "http://127.0.0.1:4317");
    assert.equal(redirect, "error");
    calls.push([method, pathname]);
    if (pathname === "/api/session") {
      return Response.json({ csrfToken: "csrf" }, { headers: { "set-cookie": "session=test; HttpOnly" } });
    }
    assert.equal(headers.Cookie, "session=test");
    assert.equal(headers["X-Codex-Desk-CSRF"], "csrf");
    assert.equal(headers.Origin, origin);
    if (pathname === "/api/devices") return Response.json({ devices: Array.from({ length: count },
      (_, i) => ({ deviceId: "private" + i, connected: true, compatibility: { compatible: true }, transports: ["usb"] })) });
    if (pathname === "/api/devices/agent") {
      const command = JSON.parse(body);
      assert.deepEqual(command, { deviceId: "private0", command: "agent.status", commandId: command.commandId });
      assert.ok(command.commandId);
      return Response.json({ lifeReady: true, lifeApi: 1, lifeArt: 5, lifeBoats: 2, lifeActivity: "看海",
        lifeGoal: 1, lifeStep: 4, lifeAgreement: 0, lifeUptimeMs: 100, lifeFrames: 9,
        lifeCommitted: 48, lifeCanSave: true, lifeStoreError: 0, lifeDecodeErrors: 0,
        lifeDream: "想看看另一片海", reply: "private", ...board });
    }
    assert.equal(pathname, "/api/tide");
    return Response.json({ presence: { state: "awake" }, allowedVisit: true, messages: ["private"], ...inbox });
  };
  return { calls, request };
}

test("live room check reads a single paired board and reports only public counters", async () => {
  const { calls, request } = fixture();
  assert.deepEqual(await checkLifeDevice(request), {
    state: "awake", activity: "看海", boats: 2, paintings: 5, uptimeMs: 100, frames: 9,
    generation: 48, canSave: true, agreement: 0, goal: 1, step: 4, wish: true, inspiration: false,
  });
  assert.deepEqual(calls, [["GET", "/api/session"], ["GET", "/api/devices"],
    ["POST", "/api/devices/agent"], ["GET", "/api/tide"]]);
  for (const count of [0, 2]) {
    const ambiguous = fixture({ count });
    await assert.rejects(checkLifeDevice(ambiguous.request), /唯一/);
    assert.equal(ambiguous.calls.length, 2);
  }
});

test("live room check separates night or nap from stale presence and missing evidence", async () => {
  const board = { lifePose: 6, lifeCanSave: false };
  const inbox = { presence: { state: "asleep" }, allowedVisit: false };
  for (const lifeActivity of ["睡觉", "打盹", "看海"]) {
    const result = await checkLifeDevice(fixture({ board: { ...board, lifeActivity }, inbox }).request);
    assert.equal(result.state, "asleep");
  }
  for (const input of [{ board }, { board, inbox: { ...inbox, allowedVisit: true } },
    { board: { ...board, lifeCanSave: true }, inbox }, { inbox: { presence: { state: "unknown" } } }]) {
    await assert.rejects(checkLifeDevice(fixture(input).request), /作息/);
  }
  for (const bad of [{ lifeApi: 0 }, { lifeStoreError: 1 }, { lifeDecodeErrors: 2 },
    { lifeCommitted: 0 }, { lifeStep: 6, lifeOutcome: 3 }]) {
    await assert.rejects(checkLifeDevice(fixture({ board: bad }).request), /能力|存档|纸船/);
  }
});
