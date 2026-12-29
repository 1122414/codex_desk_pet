import { readFile, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { normalizeStandaloneAgentConfiguration } from "../src/shared/standalone-agent.js";

const [operation = "status", argument, deviceArgument] = process.argv.slice(2);
if (!["configure", "status", "message", "cancel"].includes(operation)) {
  throw new Error("用法：node scripts/standalone-agent.mjs configure <私有JSON文件> [设备ID] | status | message <文本> | cancel");
}
const address = new URL(process.env.CODEX_DESK_CONFIG_URL ?? "http://127.0.0.1:4317");
if (address.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(address.hostname) ||
    address.username || address.password || address.pathname !== "/" || address.search || address.hash) {
  throw new Error("配置服务地址必须是本机回环 HTTP 地址");
}
const baseUrl = address.origin;
const landing = await fetch(`${baseUrl}/api/session`, { signal: AbortSignal.timeout(5_000) });
const cookie = landing.headers.get("set-cookie")?.split(";")[0];
const csrf = (await landing.json()).csrfToken;
if (!cookie || !csrf) throw new Error("本机配置服务未准备好");
const devices = await (await fetch(`${baseUrl}/api/devices`, { headers: { Cookie: cookie } })).json();
const targets = (devices.devices ?? []).filter((device) => device.connected && device.transports?.includes("usb"));
const target = deviceArgument ? targets.find((device) => device.deviceId === deviceArgument) : targets.length === 1 ? targets[0] : null;
if (!target) throw new Error("请通过 USB 连接唯一的已配对 Tab5，或指定设备 ID");
const body = { deviceId: target.deviceId, command: `agent.${operation}`, commandId: randomUUID() };
if (operation === "configure") {
  if (!argument) throw new Error("需要私有配置文件路径");
  const info = await stat(argument);
  if (!info.isFile() || info.size > 4_096 || (info.mode & 0o077) !== 0) {
    throw new Error("配置文件必须小于 4 KiB，并仅当前用户可读写（chmod 600）");
  }
  let value;
  try { value = JSON.parse(await readFile(argument, "utf8")); }
  catch { throw new Error("配置文件必须是有效 JSON"); }
  body.configuration = normalizeStandaloneAgentConfiguration(value);
} else if (operation === "message") {
  if (!argument) throw new Error("需要消息文本");
  body.text = argument;
}
const response = await fetch(`${baseUrl}/api/devices/agent`, {
  method: "POST", headers: { "Content-Type": "application/json", Origin: baseUrl, Cookie: cookie, "X-Codex-Desk-CSRF": csrf },
  body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
});
const result = await response.json();
if (!response.ok) throw new Error(result.error ?? "设备配置失败");
// A status probe can carry the previous voice reply and a private wish.
if (operation === "status") {
  delete result.lastReply;
  delete result.lifeDream;
}
console.log(JSON.stringify(result, null, 2));
