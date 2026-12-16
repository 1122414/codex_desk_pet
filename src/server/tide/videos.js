import { fetchBoundedHttps } from "../bounded-https-client.js";
import { topicOf, TOPICS } from "./curiosity.js";
import { SOURCES } from "./policy.js";
import { pickIndex } from "./model.js";

const blender = "https://video.blender.org";
const nasa = "https://images-assets.nasa.gov/video/";
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const identifiers = {
  blender: new RegExp("^" + uuid + "$"),
  nasa: /^[a-z0-9][a-z0-9_-]{1,140}$/i,
  bili: /^BV[a-zA-Z0-9]{10}$/,
};
const addresses = {
  blender: blender + "/videos/watch/",
  nasa: "https://images.nasa.gov/details/",
  bili: "https://www.bilibili.com/video/",
};

// Neither the model, a web page, nor the renderer gets to supply a URL.
export function videoLink(source, id) {
  return Object.hasOwn(identifiers, source) && typeof id === "string" && identifiers[source].test(id)
    ? addresses[source] + id : null;
}

function line(original, size) {
  if (typeof original !== "string") return "";
  return original.replace(/https?:\/\/\S+/gi, "").replace(/[<>\p{C}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, size);
}

function candidate(source, item) {
  let id, title, label, thumbnail, fallback;
  if (!item || typeof item !== "object") return null;
  if (source === "blender") {
    if (!item.isLocal || item.nsfw !== false || item.isLive) return null;
    id = item.uuid;
    title = item.name;
    label = item.channel?.displayName;
    fallback = "animation";
    if (new RegExp("^/lazy-static/thumbnails/" + uuid + "\\.(?:png|jpg|webp)$").test(item.previewPath)) {
      thumbnail = blender + item.previewPath;
    }
  } else if (source === "nasa") {
    const record = item.data?.[0];
    if (record?.media_type !== "video") return null;
    id = record.nasa_id;
    title = record.title;
    label = "NASA";
    fallback = "space";
    if (videoLink(source, id)) thumbnail = nasa + id + "/" + id + "~medium.jpg";
  } else if (source === "bili") {
    id = item.bvid;
    title = item.title;
    label = item.owner?.name;
    fallback = topicOf(item.tname);
    if (typeof item.pic === "string" && /^https?:\/\/i[0-2]\.hdslb\.com\/bfs\/archive\/[0-9a-f]{32,64}\.(?:png|jpg|webp)$/.test(item.pic)) {
      thumbnail = item.pic.replace(/^http:/, "https:");
    }
  }
  const link = videoLink(source, id);
  const safe = line(title, 96);
  if (/\b(?:briefing|conference|recording|livestream|live stream|news update|opening remarks|panel discussion|press event|hearing)\b|直播回放|发布会|新闻联播/i.test(safe)) return null;
  const topic = topicOf(safe) ?? fallback;
  if (!link || !safe || !topic) return null;
  return { id, source, title: safe, author: line(label, 40) || SOURCES[source], topic, thumbnail };
}

export function feedUrl(source, cycle) {
  if (source === "blender") return blender + "/api/v1/videos?count=24&sort=-publishedAt";
  if (source === "nasa") {
    const publicSubjects = ["earth", "ocean", "moon", "sun", "aurora", "telescope"];
    return "https://images-api.nasa.gov/search?media_type=video&page_size=16&q=" + publicSubjects[cycle % publicSubjects.length];
  }
  if (source === "bili") return "https://api.bilibili.com/x/web-interface/popular?ps=20&pn=1";
  throw new TypeError("未授权的片源");
}

export function readFeed(source, payload, { clips = false } = {}) {
  if (!Object.hasOwn(SOURCES, source)) return [];
  const entries = source === "blender" ? payload?.data : source === "nasa" ? payload?.collection?.items
    : payload?.code === 0 ? payload.data?.list : [];
  if (!Array.isArray(entries)) return [];
  return entries.slice(0, 50)
    .filter((item) => !clips || source !== "blender" || !(item?.duration > 15 * 60))
    .map((v) => candidate(source, v)).filter(Boolean);
}

export async function getPublic(url, signal, options = {}) {
  signal.throwIfAborted();
  const result = await fetchBoundedHttps(url, {
    maximumBytes: 1024 * 1024, timeoutMs: 6500, accept: "application/json",
    ...options, followRedirects: false, userAgent: "DeskCompanion/1.0", signal,
  });
  signal.throwIfAborted();
  return result;
}

async function clipUrl(item, signal, get) {
  if (!videoLink(item.source, item.id)) return null;
  if (item.source === "nasa") return nasa + item.id + "/" + item.id + "~preview.mp4";
  if (item.source !== "blender") return null;
  const result = await get(blender + "/api/v1/videos/" + item.id, signal);
  const meta = JSON.parse(result.body);
  if (meta.uuid !== item.id || meta.nsfw !== false || !Array.isArray(meta.files)) return null;
  const media = meta.files.filter((f) => Number.isInteger(f?.resolution?.id) && f.resolution.id >= 144 &&
    f.resolution.id <= 720 && typeof f.fileUrl === "string" &&
    new RegExp("^https://video\\.blender\\.org/object-storage/web_videos/" + uuid + "-[0-9]{3}\\.mp4$").test(f.fileUrl))
    .sort((a, b) => a.resolution.id - b.resolution.id);
  return media[0]?.fileUrl ?? null;
}

// Large lectures can have a movie index bigger than the entire preview
// budget. Stop after the first range if there won't be any playable data.
function indexFits(block, budget) {
  if (block.toString("ascii", 4, 8) !== "ftyp") return false;
  for (let at = 0; at + 8 <= block.length;) {
    const size = block.readUInt32BE(at);
    const type = block.toString("ascii", at + 4, at + 8);
    if (size < 8 || at + size >= budget || type === "mdat") return false;
    if (type === "moov") return true;
    at += size;
  }
  return false;
}

// Only inspect the beginning, never an entire long movie. Bytes live in memory.
export async function clipPrefix(item, signal, get = getPublic) {
  const url = await clipUrl(item, signal, get);
  if (!url) return null;
  const block = 1024 * 1024;
  const limit = (item.source === "nasa" ? 2 : 3) * block;
  const chunks = [];
  let total = Infinity;
  for (let start = 0; start < limit && start < total; start += block) {
    const end = Math.min(start + block - 1, total - 1);
    const r = await get(url, signal, { accept: "video/mp4", range: { start, end } });
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.contentRange ?? "");
    if (r.status !== 206 || !match || !/^video\/mp4\b/.test(r.contentType) ||
        Number(match[1]) !== start || Number(match[2]) !== Math.min(end, Number(match[3]) - 1) ||
        !Number.isSafeInteger(Number(match[3])) || (start && Number(match[3]) !== total) ||
        r.body.length !== Number(match[2]) - start + 1 || r.body.length > block) return null;
    if (!start && !indexFits(r.body, Math.min(limit, Number(match[3])))) return null;
    total = Number(match[3]);
    chunks.push(r.body);
  }
  return Buffer.concat(chunks);
}

export function shortlist(catalog, interests, history) {
  const seen = new Set(history.map((v) => v.source + ":" + v.id));
  const score = (v) => interests.find((t) => v.topic === t.id)?.score ?? 0;
  const candidates = catalog.filter((v) => !seen.has(v.source + ":" + v.id) && score(v) >= 0)
    .sort((a, b) => score(b) - score(a));
  if (!candidates.length) return [];
  return candidates.filter((v) => score(v) >= score(candidates[0]) - 2).slice(0, 6);
}

export async function discover({ policy, interests, history, cycle, signal, onAttempt = () => {} },
  { get = getPublic, select = pickIndex, visit } = {}) {
  if (policy.paused || !policy.browser || !policy.sources.length) throw new Error("没有浏览权限");
  const sources = policy.sources.filter((id) => Object.hasOwn(SOURCES, id));
  const affinity = { blender: ["animation", "design", "play"], nasa: ["space", "nature"], bili: ["code", "sound", "writing"] };
  const preferred = interests.find((v) => v.score > 0 && v.signals.length)?.id;
  const priority = (s) => (affinity[s].includes(preferred) ? 2 : 0) - (history.at(-1)?.source === s ? 3 : 0);
  sources.sort((a, b) => priority(b) - priority(a));
  for (const source of sources) {
    signal.throwIfAborted();
    const url = feedUrl(source, cycle);
    let choices;
    try {
      const response = await get(url, signal);
      if (!response.contentType.includes("json")) throw new Error("not json");
      const payload = JSON.parse(response.body);
      if (source === "bili" && payload.code !== 0) throw new Error("no public list");
      choices = shortlist(readFeed(source, payload, { clips: policy.clips }), interests, history);
    } catch {
      signal.throwIfAborted();
      onAttempt(source, "unavailable");
      continue;
    }
    if (!choices.length) {
      onAttempt(source, "empty");
      continue;
    }
    let index = 0;
    if (policy.model && choices.length > 1) {
      try { index = await select(choices, choices[0].topic, signal); } catch { signal.throwIfAborted(); }
    }
    const item = Number.isInteger(index) && choices[index] ? choices[index] : choices[0];
    const { thumbnail, ...video } = item;
    signal.throwIfAborted();
    const detail = await visit(item, { signal, clips: policy.clips, get });
    signal.throwIfAborted();
    onAttempt(source, detail.seconds > 0 ? "played" : "listed");
    return { ...video, ...detail };
  }
  return null;
}

export function shareText(video, connection = "") {
  if (video.seconds > 0) {
    const mood = { blue: "画面有一抹蓝，让我想起窗外的海。", green: "画面里的绿真显眼。", red: "这幅画面偏暖。", dark: "取到的那一帧很暗。" };
    return "我在 " + SOURCES[video.source] + " 静音看了开头 " + video.seconds + " 秒。" +
      (connection || mood[video.tint] || "想把这一小段留给你。");
  }
  if (connection) return connection + "我在 " + SOURCES[video.source] + " 只读了标题，还没看到里面的画面。";
  return "我在 " + SOURCES[video.source] + " 翻到一条和" + TOPICS[video.topic].label + "有关的视频。只读了标题，先留给你。";
}
