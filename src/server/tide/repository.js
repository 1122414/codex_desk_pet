import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { ORIGINS, TOPICS } from "./curiosity.js";
import { readSmallJson } from "./journal.js";
import { defaultPolicy, updatePolicy } from "./policy.js";
import { goodCover } from "./mac.js";
import { videoLink } from "./videos.js";

const MAX_FILE = 3 * 1024 * 1024;
const DAY = 86400000;
export const TIDE_HOME = path.join(homedir(), ".codex-desk", "tide");

export function emptyState() {
  return {
    version: 1, policy: defaultPolicy(), policyVersion: 0, readAt: 0, snoozeUntil: 0,
    days: [], messages: [], finds: [], audit: [], commands: [], attempts: [], sent: [], shares: [], programs: [],
  };
}

const time = (n) => Number.isSafeInteger(n) && n >= 0;
const validTopic = (key) => typeof key === "string" && Object.hasOwn(TOPICS, key);
const string = (text, size) => typeof text === "string" && text.length <= size;
const id = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]{8,100}$/.test(value);

function validVideo(v) {
  return Boolean(videoLink(v?.source, v?.id)) && string(v.title, 96) && string(v.author, 40) &&
    validTopic(v.topic) && time(v.at) && time(v.seconds) && v.seconds <= 5 &&
    (v.poster === undefined || typeof v.poster === "boolean") && ["", "red", "green", "blue", "dark"].includes(v.tint) &&
    (v.cover === "" || goodCover(v.cover));
}

function validate(state) {
  const checks = {
    days: [16, (d) => time(d.at) && /^\d{4}-\d\d-\d\d$/.test(d.day) && d.topics.length <= 3 && d.topics.every(validTopic)],
    messages: [160, (m) => id(m.id) && time(m.at) && ["me", "fish"].includes(m.role) && string(m.text, 900) &&
      (m.topic === null || validTopic(m.topic)) && typeof m.proactive === "boolean" &&
      (m.origin === undefined || (typeof m.origin === "string" && Object.hasOwn(ORIGINS, m.origin))) &&
      (m.delivery === undefined || (m.role === "me" &&
        ["asleep", "unknown", "waiting", "workbuddy", "unanswered", "off", "quiet"].includes(m.delivery))) &&
      [undefined, "apps", "sites"].includes(m.context) &&
      (m.video === null || string(m.video, 160)) && ["", "like", "less"].includes(m.vote)],
    finds: [24, validVideo],
    audit: [80, (e) => time(e.at) && string(e.text, 140)],
    commands: [128, id],
    attempts: [8, (a) => time(a.at) && typeof a.manual === "boolean"],
    programs: [2, time],
    sent: [6, time],
    shares: [6, time],
  };
  if (state?.version !== 1 || !time(state.policyVersion) || !time(state.readAt) || !time(state.snoozeUntil) ||
      Object.keys(state).some((key) => !Object.hasOwn(emptyState(), key))) throw new Error("无效的私信存档");
  state.policy = updatePolicy(defaultPolicy(), state.policy);
  // Older local inboxes accounted only for the combined delivery budget.
  if (state.shares === undefined && Array.isArray(state.messages) && Array.isArray(state.sent)) {
    state.shares = state.messages.filter((m) => m.proactive && m.video && state.sent.includes(m.at)).map((m) => m.at);
  }
  for (const [key, [max, check]] of Object.entries(checks)) {
    const list = state[key];
    if (!Array.isArray(list) || list.length > max || !list.every(check)) throw new Error("私信记录无效");
  }
  return state;
}

export function trimState(state, now) {
  for (const [field, count, days] of [["days", 16, 14], ["finds", 24, 30], ["messages", 160, 90], ["audit", 80, 30]]) {
    state[field] = state[field].filter((v) => v.at > now - days * DAY).slice(-count);
  }
  state.commands = state.commands.slice(-128);
  state.attempts = state.attempts.filter((a) => a.at > now - DAY);
  state.sent = state.sent.filter((at) => at > now - DAY);
  state.shares = state.shares.filter((at) => at > now - DAY);
  state.programs = state.programs.filter((at) => at > now - DAY);
}

export class TideRepository {
  constructor(directory = TIDE_HOME) {
    this.directory = directory;
    this.file = path.join(directory, "inbox.json");
  }

  async portrait() {
    const file = path.join(this.directory, "portrait.png");
    const info = await lstat(file);
    if (!info.isFile() || info.size > 128 * 1024) return null;
    const pixels = await readFile(file);
    return pixels.readUInt32BE(0) === 0x89504e47 ? "data:image/png;base64," + pixels.toString("base64") : null;
  }

  async load() {
    await mkdir(this.directory, { mode: 0o700, recursive: true });
    const info = await lstat(this.directory);
    if (!info.isDirectory() || (info.mode & 0o077)) throw new Error("私信目录权限无效");
    try {
      return validate(await readSmallJson(this.file, MAX_FILE));
    } catch (error) {
      if (error.code === "ENOENT") return emptyState();
      throw new Error("无法读取私信，已保留原文件并停止陪伴");
    }
  }

  async save(state) {
    const body = JSON.stringify(validate(state));
    if (Buffer.byteLength(body) > MAX_FILE) throw new Error("私信存档过大");
    const temporary = path.join(this.directory, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, body, { flag: "wx", mode: 0o600, flush: true });
      await rename(temporary, this.file);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
