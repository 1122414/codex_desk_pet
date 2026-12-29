// One read of the paired room and its local inbox presence. No notifications,
// model calls, ability grants, game edits, care observations or voice tools.
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { asleep, worldOf } from "../src/server/friends/board-life.js";
import { lifeFields, projectText } from "../src/shared/life-actions.js";

const base = "http://127.0.0.1:4317";

export async function checkLifeDevice(request = fetch) {
  const headers = { Origin: base, "Content-Type": "application/json" };
  async function read(path, body) {
    const response = await request(base + path, {
      headers: { ...headers }, redirect: "error", signal: AbortSignal.timeout(13_000),
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(path + " HTTP " + response.status);
    const data = await response.json().catch(() => { throw new Error(path + " 返回格式异常"); });
    if (path === "/api/session") {
      const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
      if (!data?.csrfToken || !cookie) throw new Error("缺少本机会话");
      headers.Cookie = cookie;
      headers["X-Codex-Desk-CSRF"] = data.csrfToken;
    }
    return data;
  }
  await read("/api/session");
  const { devices } = await read("/api/devices");
  const boards = devices.filter(d => d.connected && d.compatibility?.compatible && d.transports?.includes("usb"));
  if (boards.length !== 1 || !boards[0].deviceId) throw new Error("需要唯一一台已配对、兼容、USB 在线的设备");
  const board = await read("/api/devices/agent", {
    deviceId: boards[0].deviceId, command: "agent.status", commandId: randomUUID(),
  });
  const world = worldOf(board), life = lifeFields(board);
  if (!world || life.lifeApi !== 1 || !projectText(board) ||
      life.lifeAgreement === undefined || life.lifeUptimeMs === undefined || !Number.isSafeInteger(board.lifeFrames) ||
      board.lifeFrames < 0 || typeof life.lifeCanSave !== "boolean") throw new Error("小屋状态或能力不完整");
  if (life.lifeStoreError !== 0 || board.lifeDecodeErrors !== 0 || !life.lifeCommitted) {
    throw new Error("请检查存档提交与图片解码");
  }
  if (life.lifeStep === 6 && !(life.lifeOutcome > 0 && life.lifeOutcome <= world.boats)) {
    throw new Error("目标完成却缺少对应纸船");
  }
  const { presence, allowedVisit } = await read("/api/tide");
  const resting = asleep(board), state = resting ? "asleep" : "awake";
  if (presence?.state !== state || (resting && (allowedVisit !== false || life.lifeCanSave))) {
    throw new Error("小屋和本机作息暂未对齐，或睡眠时仍可访问或接受约定");
  }
  // Never print the original status, board ID, wish, inbox or session fields.
  return {
    state, ...world, uptimeMs: life.lifeUptimeMs, frames: board.lifeFrames,
    generation: life.lifeCommitted, canSave: life.lifeCanSave, agreement: life.lifeAgreement,
    goal: life.lifeGoal, step: life.lifeStep, wish: Boolean(life.lifeDream), inspiration: board.lifeInspiration === true,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await checkLifeDevice()));
}
