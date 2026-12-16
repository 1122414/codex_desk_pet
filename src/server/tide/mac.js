import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { PROGRAMS } from "./policy.js";
import { videoLink } from "./videos.js";

const execute = promisify(execFile);
const programs = Object.freeze({ text: "TextEdit", preview: "Preview" });

export function goodCover(value) {
  return typeof value === "string" && value.length < 56_001 &&
    /^data:image\/webp;base64,UklGR[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function options(signal) {
  return { timeout: 5000, maxBuffer: 8192, signal, env: { PATH: "/usr/bin:/bin" } };
}

export async function notify(signal, run = execute) {
  signal.throwIfAborted();
  await run("/usr/bin/osascript", ["-e", 'display notification "大肥鱼留了一条新消息。" with title "潮汐信箱"'], options(signal));
}

// Only fixed system apps and new files in her own studio. Avoid hiding or
// changing a window in a running application, even when that app is allowed.
export async function makeKeepsake({ program, policy, video, directory, signal }, run = execute) {
  const link = videoLink(video?.source, video?.id);
  if (!Object.hasOwn(PROGRAMS, program) || policy.paused || !policy.programs.includes(program) ||
      !policy.browser || !policy.sources.includes(video.source) || !link) throw new Error("没有这个应用的权限");
  const app = programs[program];
  const text = program === "text";
  if (!text && !goodCover(video.cover)) return "noImage";
  signal.throwIfAborted();
  try {
    await run("/usr/bin/pgrep", ["-x", app], options(signal));
    return "busy";
  } catch (error) {
    if (error.code !== 1) throw new Error("不能确认应用是否空闲");
  }
  const workspace = path.join(directory, "studio");
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  if (!(await lstat(workspace)).isDirectory()) throw new Error("手帐目录无效");
  if ((await readdir(workspace)).length >= 24) return "full";
  const file = path.join(workspace, randomUUID() + (text ? ".txt" : ".webp"));
  const payload = text ? ["潮汐信箱 · 大肥鱼的收藏", "", video.title, video.author,
    video.seconds ? "静音看了开头 " + video.seconds + " 秒" : "只浏览了标题", link, ""].join("\n")
    : Buffer.from(video.cover.split(",")[1], "base64");
  signal.throwIfAborted();
  await writeFile(file, payload, { flag: "wx", mode: 0o600, signal });
  signal.throwIfAborted();
  await run("/usr/bin/open", ["-g", "-j", "-a", "/System/Applications/" + app + ".app", file], options(signal));
  return "opened";
}
