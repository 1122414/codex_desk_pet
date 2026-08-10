import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const OSASCRIPT_EXECUTABLE = "/usr/bin/osascript";
const PROCESS_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const WINDOW_MS = 24 * 60 * 60 * 1_000;
const MAX_EVENTS = 20;

export const CALENDAR_JXA_SCRIPT = String.raw`
function safeValue(fn, fallback) {
  try {
    var value = fn();
    return value === undefined || value === null ? fallback : value;
  } catch (_error) {
    return fallback;
  }
}

function run(argv) {
  var fromMs = Number(argv[0]);
  var untilMs = Number(argv[1]);
  if (!isFinite(fromMs) || !isFinite(untilMs) || untilMs <= fromMs) {
    throw new Error("Invalid calendar window");
  }
  var from = new Date(fromMs);
  var until = new Date(untilMs);
  var dayStart = new Date(fromMs);
  dayStart.setHours(0, 0, 0, 0);
  var dayEnd = new Date(dayStart.getTime());
  dayEnd.setDate(dayEnd.getDate() + 1);
  var app = Application("Calendar");
  var calendars = app.calendars();
  var events = [];
  var allDayCount = 0;

  for (var calendarIndex = 0; calendarIndex < calendars.length; calendarIndex += 1) {
    var matches = calendars[calendarIndex].events.whose({
      _and: [
        { startDate: { _lessThan: until } },
        { endDate: { _greaterThan: dayStart } }
      ]
    })();
    for (var eventIndex = 0; eventIndex < matches.length; eventIndex += 1) {
      var event = matches[eventIndex];
      var startsAt = safeValue(function () { return event.startDate().getTime(); }, NaN);
      var endsAt = safeValue(function () { return event.endDate().getTime(); }, NaN);
      var allDay = Boolean(safeValue(function () { return event.alldayEvent(); }, false));
      if (!isFinite(startsAt) || !isFinite(endsAt)) continue;
      if (allDay) {
        if (startsAt < dayEnd.getTime() && endsAt > dayStart.getTime()) allDayCount += 1;
        continue;
      }
      if (startsAt < fromMs || startsAt >= untilMs) continue;
      events.push({
        id: String(safeValue(function () { return event.uid(); }, "")),
        title: String(safeValue(function () { return event.summary(); }, "")),
        startsAt: startsAt,
        endsAt: endsAt
      });
    }
  }

  events.sort(function (left, right) {
    return left.startsAt - right.startsAt || left.id.localeCompare(right.id);
  });
  return JSON.stringify({ version: 1, events: events.slice(0, 20), allDayCount: allDayCount });
}
`;

async function defaultRunProcess(executable, args) {
  return execFileAsync(executable, args, {
    encoding: "utf8",
    timeout: PROCESS_TIMEOUT_MS,
    maxBuffer: MAX_OUTPUT_BYTES,
    windowsHide: true,
  });
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  return isRecord(value) &&
    Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key));
}

function boundedText(value, maximumLength) {
  if (typeof value !== "string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) return "";
  return Array.from(value.trim()).slice(0, maximumLength).join("");
}

function normalizeResult(value, now) {
  if (!hasExactKeys(value, ["version", "events", "allDayCount"]) || value.version !== 1) {
    throw new TypeError("日历返回格式无效");
  }
  if (!Array.isArray(value.events) || value.events.length > MAX_EVENTS) {
    throw new TypeError("日历事件数量无效");
  }
  if (!Number.isSafeInteger(value.allDayCount) || value.allDayCount < 0) {
    throw new TypeError("全天日程数量无效");
  }
  const until = now + WINDOW_MS;
  const ids = new Set();
  const events = value.events.map((event) => {
    if (!hasExactKeys(event, ["id", "title", "startsAt", "endsAt"])) {
      throw new TypeError("日历事件格式无效");
    }
    const id = boundedText(event.id, 128);
    const title = boundedText(event.title, 120);
    if (
      !id ||
      !title ||
      ids.has(`${id}:${event.startsAt}`) ||
      !Number.isSafeInteger(event.startsAt) ||
      !Number.isSafeInteger(event.endsAt) ||
      event.startsAt < now ||
      event.startsAt >= until ||
      event.endsAt < event.startsAt
    ) {
      throw new TypeError("日历事件字段无效");
    }
    ids.add(`${id}:${event.startsAt}`);
    return { id, title, startsAt: event.startsAt, endsAt: event.endsAt };
  }).sort((left, right) => left.startsAt - right.startsAt || left.id.localeCompare(right.id));
  return {
    status: "ready",
    events,
    allDayCount: Math.min(20, value.allDayCount),
    error: null,
    updatedAt: now,
  };
}

function errorText(error) {
  return boundedText(error?.stderr || error?.message || "日历读取失败", 240) || "日历读取失败";
}

function permissionDenied(error) {
  const text = `${error?.code ?? ""} ${error?.stderr ?? ""} ${error?.message ?? ""}`.toLowerCase();
  return text.includes("-1743") ||
    text.includes("not authorized") ||
    text.includes("not permitted") ||
    text.includes("permission denied") ||
    text.includes("未经授权") ||
    text.includes("没有权限");
}

export class MacosCalendarReader {
  constructor({
    platform = process.platform,
    runProcess = defaultRunProcess,
    now = Date.now,
  } = {}) {
    if (typeof runProcess !== "function" || typeof now !== "function") {
      throw new TypeError("MacosCalendarReader requires a process runner and clock");
    }
    this.platform = platform;
    this.runProcess = runProcess;
    this.now = now;
  }

  async read() {
    const now = this.now();
    if (this.platform !== "darwin") {
      return {
        status: "unavailable",
        events: [],
        allDayCount: 0,
        error: "只支持 macOS 日历",
        updatedAt: now,
      };
    }
    try {
      const result = await this.runProcess(OSASCRIPT_EXECUTABLE, [
        "-l",
        "JavaScript",
        "-e",
        CALENDAR_JXA_SCRIPT,
        String(now),
        String(now + WINDOW_MS),
      ]);
      return normalizeResult(JSON.parse(String(result?.stdout ?? "")), now);
    } catch (error) {
      return {
        status: permissionDenied(error) ? "denied" : "failed",
        events: [],
        allDayCount: 0,
        error: errorText(error),
        updatedAt: now,
      };
    }
  }
}
