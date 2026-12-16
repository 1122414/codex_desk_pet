import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unlinkSync } from "node:fs";
import { FRIENDS_HOME as dir, ROLES, account, bind, createPrivateFile } from "../src/server/friends/private-files.js";
import { onboard } from "../src/server/friends/onboard.js";

const [action = "status", role, flag] = process.argv.slice(2);
const names = { fish: "大肥鱼", buddy: "浊蒂" };
const image = role + "-scan.png";
let displayed = false;
const cleanup = () => {
  if (!displayed) return;
  try { unlinkSync(join(dir, image)); } catch { /* Already removed. */ }
  displayed = false;
};
const controller = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { cleanup(); controller.abort(); });

async function main() {
  if (action === "status") {
    for (const role of ROLES) console.log(names[role], account(dir, role) ? "已绑定" : "未绑定");
    return;
  }
  if (!ROLES.includes(role) || !["bind", "unbind"].includes(action) || (flag && flag !== "--local-qr")) {
    console.error("用法  npm run qq -- bind fish|buddy    或    npm run qq -- unbind fish|buddy");
    process.exitCode = 2;
    return;
  }
  const current = account(dir, role);
  if (action === "unbind") {
    if (current) unlinkSync(join(dir, role + ".qq"));
    console.log(names[role], "已在本机解除绑定");
    return;
  }
  if (current) {
    console.error(names[role], "已绑定。更换机器人前请先在本机解除绑定。");
    process.exitCode = 1;
    return;
  }
  const png = flag === "--local-qr";
  if (!png && !process.stdout.isTTY) throw Error("需要本地终端");
  const credentials = await onboard((url) => {
    const args = [fileURLToPath(new URL("./qq-qr.swift", import.meta.url)), ...(png ? ["--png"] : [])];
    const result = spawnSync("/usr/bin/swift", args, { input: url, timeout: 30_000 });
    if (result.status !== 0 || !result.stdout?.length) throw Error("二维码生成失败");
    console.log("请用自己的手机 QQ 扫码，确认绑定给" + names[role] + "。请勿转发二维码。");
    if (png) {
      createPrivateFile(dir, image, result.stdout);
      displayed = true;
      console.log(join(dir, image));
    } else process.stdout.write(result.stdout);
  }, { signal: controller.signal });
  controller.signal.throwIfAborted();
  bind(dir, role, credentials);
  console.log(names[role], "已绑定。请在 QQ 私聊发「帮助」或「表情 小船」。");
}

main().catch((error) => {
  console.error(error.code === "EEXIST" ? "已有绑定文件或正在扫码，未覆盖。" :
    "绑定未完成。请检查网络、手机 QQ 授权、是否重复使用同一机器人及本机目录权限。");
  process.exitCode = 1;
}).finally(cleanup);
