import { randomUUID } from "node:crypto";
import { PROGRAMS, SOURCES, updatePolicy } from "../src/server/tide/policy.js";

const switches = ["apps", "sites", "titles", "proactive", "browser", "clips", "notifications"];
const lists = { programs: PROGRAMS, sources: SOURCES };
const base = "http://127.0.0.1:4317";

export function permissionPatch(current, action, names) {
  if (["pause", "resume"].includes(action) && !names.length) return { paused: action === "pause" };
  if (!["allow", "deny"].includes(action) || !names.length) throw Error("需要明确指定权限");
  const enabled = action === "allow";
  const patch = {};
  for (const name of names) {
    if (switches.includes(name)) { patch[name] = enabled; continue; }
    const group = Object.keys(lists).find(key => Object.hasOwn(lists[key], name));
    if (!group) throw Error("未知权限");
    const entries = new Set(patch[group] ?? current[group]);
    if (enabled) entries.add(name);
    else entries.delete(name);
    patch[group] = [...entries];
  }
  const next = updatePolicy(current, patch);
  // Never widen adjacent permissions on the user's behalf.
  if (enabled && names.some(name => switches.includes(name) ? !next[name] :
      !(next.programs.includes(name) || next.sources.includes(name)))) throw Error("需要同时授权对应的数据来源");
  return patch;
}

export async function configureActivity(action, names, request = fetch) {
  if (action === "permissions" && names.length) throw Error("多余参数");
  const call = async (path, init) => {
    const r = await request(base + path, { ...init, redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw Error("无法访问或授权已变化");
    return r;
  };
  const session = await call("/api/session");
  const cookie = session.headers.get("set-cookie")?.split(";")[0];
  const token = (await session.json()).csrfToken;
  if (!cookie || !token) throw Error("会话不可用");
  const headers = { Cookie: cookie, "X-Codex-Desk-CSRF": token, Origin: base };
  const read = async () => {
    const { policy, policyVersion } = await (await call("/api/tide", { headers })).json();
    return { policy, policyVersion };
  };
  let { policy, policyVersion } = await read();
  if (action !== "permissions") {
    const patch = permissionPatch(policy, action, names);
    const expected = updatePolicy(policy, patch);
    await call("/api/tide", { method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "policy", patch, version: policyVersion, commandId: randomUUID() }) });
    const latest = await read();
    if (latest.policyVersion !== policyVersion + 1 || Object.keys(expected).some(key =>
      JSON.stringify(expected[key]) !== JSON.stringify(latest.policy[key]))) throw Error("授权发生变化，请核对");
    policy = latest.policy;
  }
  return [
    policy.paused ? "已暂停后台活动" : "后台活动未暂停",
    "已允许 " + (switches.filter(key => policy[key]).join(" ") || "无"),
    "可选开关 " + switches.join(" "),
    ...Object.entries(lists).map(([key, values]) => (key === "programs" ? "应用 " : "来源 ") +
      Object.entries(values).map(([name, label]) => name + "（" + label + "）" +
        (policy[key].includes(name) ? "已允许" : "关闭")).join("  ")),
  ];
}
