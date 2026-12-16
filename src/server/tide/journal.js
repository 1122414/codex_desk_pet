import { constants } from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isIP } from "node:net";

export const JOURNAL = path.join(os.homedir(), "Library/Application Support/lobuddy-desktop/typescript/data/daily-journal");

export function localDay(ms) {
  const d = new Date(ms);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}

// Open once and cap the read itself, even if the file grows after stat.
export async function readSmallJson(file, limit) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error("无效的本地文件");
    const buffer = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset <= limit) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > limit) throw new Error("本地文件过大");
    return JSON.parse(buffer.toString("utf8", 0, offset));
  } finally {
    await handle.close();
  }
}

const sensitive = /(?:密码|验证码|密钥|付款|银行|支付宝|支付|钱包|登录|验证码|邮箱|邮件|医疗|病历|财务|账单|钥匙串|隐私|私信|无痕|秘钥|内网|客户名单|password|passcode|1password|bitwarden|keychain|lastpass|dashlane|vault|paypal|alipay|bank|captcha|auth|sign[ -]?in|log[ -]?in|payments?|wallet|checkout|token|secret|credential|account|private|incognito|mail|icloud|outlook|console|[a-z0-9]{28}|[0-9]{8}|(?:^|\W)(?:mfa|2fa|otp|sso|idp|key|stripe|vpn|internal|chatgpt|chat|inbox|slack|wechat|feishu|lark|docs\.google|drive\.google|notion|calendar|finance|admin)(?:\W|$))/i;
const controls = /[\p{C}\p{Zl}\p{Zp}]/u;
const reserved = /\.(?:local|localhost|internal|invalid|test|onion|home|arpa|lan|localdomain)$/;
export function publicHost(input) {
  if (typeof input !== "string" || input.length > 150 || controls.test(input)) return "";
  const host = input.trim().toLowerCase().replace(/^www\./, "");
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(host) ||
      isIP(host) || reserved.test(host) || sensitive.test(host)) return "";
  return host;
}

export function cleanText(value, max = 80) {
  if (typeof value !== "string" || value.length > 512 || controls.test(value) || sensitive.test(value) ||
      /@|[\\<>?=&]|:\/\/|[A-Za-z0-9_-]{30,}|(?:sk|ghp|gho|xoxb)[_-]/i.test(value)) return "";
  return Array.from(value.trim()).slice(0, max).join("");
}

function seconds(row) {
  const n = row?.seconds;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.min(86400, Math.floor(n)) : 0;
}

export function blankJournal(reason) {
  return { status: reason, updatedAt: null, apps: [], sites: [] };
}

export async function readJournal(policy, now, directory = JOURNAL) {
  if (policy.paused || (!policy.apps && !policy.sites)) return blankJournal("off");
  try {
    // Lobuddy's documented defaults apply only when its config does not exist.
    const config = await readSmallJson(path.join(directory, "config.json"), 8192).catch((error) => {
      if (error.code === "ENOENT") return { enabled: true, trackApps: true, trackWebsites: true };
      throw error;
    });
    const apps = policy.apps && config.enabled === true && config.trackApps === true;
    const sites = policy.sites && config.enabled === true && config.trackWebsites === true;
    if (!apps && !sites) return blankJournal("off");
    const day = localDay(now);
    const raw = await readSmallJson(path.join(directory, day + ".json"), 512 * 1024);
    const updatedAt = Date.parse(raw.updatedAt);
    if (raw.day !== day || !Number.isFinite(updatedAt) || localDay(updatedAt) !== day || updatedAt > now + 30_000 ||
        (apps && !Array.isArray(raw.apps)) || (sites && !Array.isArray(raw.websites))) return blankJournal("invalid");
    const result = blankJournal(now - updatedAt > 8 * 60_000 ? "stale" : "ready");
    result.updatedAt = updatedAt;
    if (apps) {
      for (const item of raw.apps.slice(0, 512)) {
        const name = cleanText(item?.name, 64);
        if (!name || name.includes("/") || !seconds(item) || policy.hiddenApps.includes(name)) continue;
        result.apps.push({ name, seconds: seconds(item) });
      }
    }
    if (sites) {
      for (const item of raw.websites.slice(0, 1024)) {
        const host = publicHost(item?.host);
        if (!host || !seconds(item) || policy.hiddenSites.some((h) => host === h || host.endsWith("." + h))) continue;
        const title = cleanText(item.title);
        if (item.title && !title) continue;
        result.sites.push({ host, seconds: seconds(item), title: policy.titles && title !== host ? title : "" });
      }
    }
    for (const rows of [result.apps, result.sites]) {
      rows.sort((a, b) => b.seconds - a.seconds);
      rows.splice(64);
    }
    return result;
  } catch (error) {
    return blankJournal(error.code === "ENOENT" ? "missing" : "invalid");
  }
}
