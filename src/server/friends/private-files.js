import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const FRIENDS_HOME = join(homedir(), ".codex-desk", "friends");
export const ROLES = ["fish", "buddy"];

export function privateDirectory(path, create = false) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw Error("请检查本机配对目录的归属与权限");
  }
  return path;
}

export function privateFile(dir, name) {
  const file = join(privateDirectory(dir), name);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid() || s.mode & 0o077 || s.nlink !== 1 || s.size > 4096) {
      throw Error("配对文件不安全");
    }
    const data = Buffer.alloc(4097);
    const length = readSync(fd, data, 0, data.length, 0);
    if (length !== s.size) throw Error("配对文件已改变");
    return data.toString("utf8", 0, length);
  } finally { closeSync(fd); }
}

// Publish once. A failed/repeated scan must not replace the previous owner.
export function createPrivateFile(dir, name, content) {
  const file = join(privateDirectory(dir, true), name);
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, content, { flag: "wx", mode: 0o600, flush: true });
  try { linkSync(tmp, file); } finally { unlinkSync(tmp); }
}

export function checkAccount(input) {
  if (typeof input?.appId !== "string" || !/^[0-9]{4,24}$/.test(input.appId) ||
      typeof input.appSecret !== "string" || !/^[\x21-\x7e]{12,256}$/.test(input.appSecret) ||
      typeof input.owner !== "string" || !/^[a-z0-9_-]{8,128}$/i.test(input.owner)) {
    throw Error("没有取得完整的 QQ 机器人及主人身份");
  }
  return { appId: input.appId, appSecret: input.appSecret, owner: input.owner };
}

export function boundAccount(dir, role) {
  if (!ROLES.includes(role)) throw Error("未知角色");
  try {
    const data = JSON.parse(privateFile(dir, role + ".qq"));
    const credentials = checkAccount(data);
    if (data.binding === undefined) return credentials;
    if (typeof data.binding !== "string" || !/^[0-9a-f-]{36}$/.test(data.binding)) throw Error("绑定版本无效");
    return { ...credentials, binding: data.binding };
  }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

export function account(dir, role) {
  const data = boundAccount(dir, role);
  return data && checkAccount(data);
}

export function bind(dir, role, input) {
  const credentials = checkAccount(input);
  if (!ROLES.includes(role) || ROLES.some((r) => account(dir, r)?.appId === credentials.appId)) {
    throw Error("请为两位朋友分别选用不同的 QQ 机器人");
  }
  createPrivateFile(dir, role + ".qq", JSON.stringify({ ...credentials, binding: randomUUID() }));
}
