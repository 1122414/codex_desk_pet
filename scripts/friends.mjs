import { lstatSync, renameSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { LINK_HOME, Lobuddy, permit } from "../src/server/friends/lobuddy.js";
import { Book, digest } from "../src/server/friends/book.js";
import { configureActivity } from "./friends-policy.mjs";
import { account, createPrivateFile, FRIENDS_HOME, privateDirectory } from "../src/server/friends/private-files.js";

const [op = "status", ...names] = process.argv.slice(2);
const policy = ["permissions", "pause", "resume", "allow", "deny"].includes(op);
const target = join(LINK_HOME, "permit");
async function main() {
  if (policy) {
    for (const line of await configureActivity(op, names)) console.log(line);
    return;
  }
  if (names.length) throw Error("多余参数");
  const current = permit();
  if (op === "status") {
    const pulse = current && await new Lobuddy().request({ op: "pulse" });
    console.log("联动", current?.mode ?? "off", pulse?.available === true ? "已连接" : "未连接");
    if (Number.isInteger(pulse?.usage?.social) && Number.isInteger(pulse.usage.direct)) {
      console.log("过去 24 小时的模型请求", "两人交流", pulse.usage.social + "/4", "QQ 和信箱私聊", pulse.usage.direct + "/32");
    }
    let book;
    try { book = new Book(FRIENDS_HOME, { readOnly: true }); } catch { /* Bridge not yet installed. */ }
    try {
      const presence = book?.get("presence");
      const fresh = presence?.at <= Date.now() && presence.at > Date.now() - 90_000;
      for (const [role, title] of [["fish","大肥鱼"],["buddy","浊蒂"]]) {
        const config = account(FRIENDS_HOME, role);
        if (!config) { console.log(title, "QQ 未绑定"); continue; }
        const id = digest(role, config.appId, config.owner);
        const online = fresh && presence.online?.includes(id);
        const sharing = book?.get("share:" + id) === true;
        const paused = book?.get("unanswered:" + id) >= 2;
        console.log(title, online ? "QQ 已在线" : "QQ 已绑定，未确认在线",
          !sharing ? "未开启分享" : paused ? "等待你的回复" : "已接受分享");
      }
    } finally { book?.close(); }
    return;
  }
  if (op === "off") {
    if (current) unlinkSync(target);
    console.log("已停止两人交流和 QQ、信箱的模型回复。QQ 账号可单独解绑。");
    return;
  }
  if (!["direct", "social"].includes(op)) {
    console.error("用法  npm run friends -- status|direct|social|off|permissions|pause|resume|allow|deny");
    process.exitCode = 2;
    return;
  }
  const data = lstatSync(dirname(LINK_HOME));
  if (!data.isDirectory() || data.uid !== process.getuid() ||
      !lstatSync(join(dirname(LINK_HOME), "lobuddy.db")).isFile()) throw Error("找不到 Lobuddy");
  if (!current) {
    createPrivateFile(LINK_HOME, "permit", JSON.stringify({ mode: op, key: randomBytes(32).toString("hex") }));
    console.log("首次授权或重新授权后，请正常重启 Lobuddy。");
  } else if (current.mode !== op) {
    const tmp = randomUUID();
    createPrivateFile(privateDirectory(LINK_HOME), tmp, JSON.stringify({ ...current, mode: op }));
    renameSync(join(LINK_HOME, tmp), target);
  }
  console.log(op === "social" ? "两人可以自主交流，每滚动 24 小时合计最多 4 次模型请求。" : "只允许本人通过 QQ 或信箱主动私聊。");
}
main().catch(() => {
  console.error(policy ? "未确认权限变更。请检查本机 Bridge 和 permissions，标题依赖 sites，片源、片段和应用依赖 browser。" :
    "操作未完成。请确认参数、Lobuddy 本机存档和配对目录可用。");
  process.exitCode = 1;
});
