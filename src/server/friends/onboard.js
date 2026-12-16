import { createDecipheriv, randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { checkAccount } from "./private-files.js";

// Tencent qqbot-agent-sdk, onboard.py. The QR contains the one-use task ID only.
async function request(path, body, signal) {
  const timer = AbortSignal.timeout(10_000);
  const response = await fetch("https://q.qq.com/lite/" + path, {
    method: "POST", redirect: "error", body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timer]) : timer,
    headers: { "content-type": "application/json", accept: "application/json" },
  });
  if (!response.ok) throw Error("QQ 扫码服务不可用");
  const chunks = [];
  let size = 0;
  for await (const part of response.body) {
    if ((size += part.length) > 32_768) throw Error("QQ 扫码响应过长");
    chunks.push(part);
  }
  const reply = JSON.parse(Buffer.concat(chunks));
  if (reply?.retcode !== 0 || !reply.data) throw Error("QQ 未接受绑定请求");
  return reply.data;
}

export async function onboard(display, { call = request, pause = wait, signal } = {}) {
  const key = randomBytes(32);
  try {
    const { task_id: id } = await call("create_bind_task", { key: key.toString("base64") }, signal);
    if (typeof id !== "string" || !/^[\x21-\x7e]{1,512}$/.test(id)) throw Error("无效的绑定任务");
    const url = new URL("https://q.qq.com/qqbot/openclaw/connect.html");
    url.searchParams.set("task_id", id);
    url.searchParams.set("_wv", "2");
    url.searchParams.set("source", "codex-desk");
    await display(url.href);
    for (let n = 0; n < 90; n++) {
      await pause(2000, undefined, { signal });
      const state = await call("poll_bind_result", { task_id: id }, signal);
      if (state.status === 1 || state.status === 0) continue;
      if (state.status !== 2) break;
      const blob = Buffer.from(state.bot_encrypt_secret, "base64");
      if (blob.length < 29 || blob.length > 512) throw Error("无效的绑定响应");
      const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
      decipher.setAuthTag(blob.subarray(-16));
      const secret = Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()]);
      try {
        return checkAccount({ appId: String(state.bot_appid), appSecret: secret.toString(), owner: state.user_openid });
      } finally { secret.fill(0); }
    }
    throw Error("二维码已过期");
  } finally { key.fill(0); }
}
