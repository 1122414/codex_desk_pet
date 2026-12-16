import { Book, digest, DAY } from "./book.js";
import { FRIENDS_HOME } from "./private-files.js";
import { QQChannel } from "./qq.js";
import { Lobuddy } from "./lobuddy.js";
import { videoLink } from "../tide/videos.js";
import { TOPICS } from "../tide/curiosity.js";

const inspirations = { star: "space", whale: "nature", sail: "design", light: "animation", none: null };
const motifs = { star: "星空", whale: "鲸鱼", sail: "帆船", light: "灯塔" };
const counter = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff;
const line = (s, n) => typeof s === "string" && s.length > 0 && s.length <= n && !/[\p{Cc}\p{Cf}]/u.test(s);

function boardView(status) {
  if (status?.lifeReady !== true || !counter(status.lifeBoats) || !counter(status.lifeArt)) return null;
  const activity = /^[\u4e00-\u9fff]{2,6}$/.test(status.lifeActivity) ? status.lifeActivity : undefined;
  return { boats: status.lifeBoats, paintings: status.lifeArt, activity };
}

// Never turn a restart, page navigation, a painting inspired by a friend, or a jump in counters into a new invitation.
export function independentChange(prev, current) {
  if (!prev || !current || prev.device !== current.device || current.at <= prev.at || current.at - prev.at > 150_000) return;
  const a = prev.status, b = current.status;
  if (!boardView(a) || !boardView(b) || b.lifeArt < a.lifeArt || b.lifeBoats < a.lifeBoats) return;
  const id = (...data) => digest(current.device, ...data);
  if (b.lifeBoats === a.lifeBoats + 1) return { event: "boat", id: id("boat", b.lifeBoats) };
  if (counter(a.lifeGames) && b.lifeGames === a.lifeGames + 1 && counter(b.lifeDays) && a.lifeDays === b.lifeDays) {
    return { event: "game", id: id("game", b.lifeDays, b.lifeGames) };
  }
  if (counter(a.lifeRead) && b.lifeRead === a.lifeRead + 1) return { event: "page", id: id("read", b.lifeRead) };
}

function publicRelease(release, now, start) {
  if (!release || typeof release.id !== "string" || !/^[a-f0-9]{64}$/.test(release.id) ||
      !Number.isSafeInteger(release.at) || release.at < start || release.at > now || now - release.at > 180_000 ||
      typeof release.url !== "string" || release.url.length > 500 ||
      !/^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/releases\/tag\/[a-zA-Z0-9_.%~-]+$/.test(release.url)) return;
  return { event: "release", id: release.id, url: release.url, at: release.at };
}

export class Friendship {
  #recent = null;
  #start;
  #timer;
  #task;
  #life = new AbortController();
  #lastCheck = -Infinity;
  #release = null;
  constructor({ hub, tide, dir = FRIENDS_HOME, peer = new Lobuddy(), now = Date.now,
    book = new Book(dir), bot } = {}) {
    Object.assign(this, { hub, tide, now, peer, book });
    this.#start = this.now();
    this.qq = new QQChannel({ dir, now, book, bot, reply: (message) => this.respond(message) });
  }

  start() {
    if (this.#timer) return;
    const tick = () => {
      try { this.qq.refresh(); } catch { /* Faults stay local to the optional channel. */ }
      if (this.#task || this.now() - this.#lastCheck < 60_000) return;
      this.#lastCheck = this.now();
      this.#task = this.check().catch(() => { this.#recent = null; }).finally(() => { this.#task = null; });
    };
    this.#timer = setInterval(tick, 10_000);
    this.#timer.unref();
    tick();
  }

  async close() {
    clearInterval(this.#timer);
    this.#life.abort();
    this.qq.close();
    await this.#task;
    this.book.close();
  }

  #notes() {
    const data = this.book.get("fish") ?? [];
    if (!Array.isArray(data)) return [];
    const now = this.now();
    return data.filter(m => m && Number.isSafeInteger(m.at) && m.at <= now && m.at > now - 90 * DAY &&
      line(m.note, 220) && Object.hasOwn(inspirations, m.keep)).slice(-12);
  }

  topic() {
    if (this.peer.mode() !== "social" || this.#life.signal.aborted) return null;
    const memory = this.#notes().at(-1);
    return memory && memory.at > this.now() - 3 * DAY ? inspirations[memory.keep] : null;
  }

  #eligible() {
    return !this.#life.signal.aborted && this.peer.mode() === "social" && this.tide?.friendsAllowed();
  }

  async #available() {
    if (!this.#eligible()) return null;
    const pulse = await this.peer.request({ op: "pulse" }, this.#life.signal);
    return this.#eligible() && pulse?.social === true && pulse.available === true ? pulse : null;
  }

  async #contact(role, eventId, text) {
    if (!this.qq.canShare(role) || !await this.#available()) return;
    if (await this.tide.reserveContact(this.#life.signal) && this.#eligible()) {
      await this.qq.share(role, eventId, text).catch(() => {});
    }
  }

  async #board() {
    const devices = this.hub.listDevices().filter(d => d.connected && d.compatibility?.compatible &&
      d.transports.includes("usb"));
    if (devices.length !== 1) return null;
    const device = devices[0].deviceId;
    const data = await this.hub.standaloneAgentCommand(device, "agent.status").catch(() => null);
    if (!boardView(data)) return null;
    const { lifeReady, lifeBoats, lifeArt, lifeGames, lifeDays, lifeRead, lifeActivity, lifeInspiration } = data;
    return { device, at: this.now(), status: { lifeReady, lifeBoats, lifeArt, lifeGames, lifeDays, lifeRead,
      lifeActivity, lifeInspiration } };
  }

  async check() {
    const signal = this.#life.signal;
    const pulse = await this.#available();
    if (!pulse) { this.#recent = null; return; }
    const current = await this.#board();
    const now = this.now();
    const change = independentChange(this.#recent, current);
    this.#recent = current;
    const release = publicRelease(pulse.release, now, this.#start);
    const fresh = release && release.id !== this.#release;
    if (fresh) this.#release = release.id;
    if (!this.#eligible()) return;
    if (fresh) {
      await this.#contact("buddy", release.id, "我刚看到订阅里有个新版本，想把这条留给你。\n" + release.url);
    }
    const event = change ?? (fresh ? release : null);
    if (!event || !this.#eligible() || !this.book.claim(event.id, "encounters", now, 48)) return;
    const memories = this.#notes();
    const reply = await this.peer.request({ op: "meet", event: event.event, id: event.id, at: event.at ?? now,
      past: memories.slice(-3).map(m => m.note) }, signal);
    if (!this.#eligible() || reply?.role !== "fish" || !line(reply.note, 220) || !Object.hasOwn(inspirations, reply.keep)) return;
    this.book.set("fish", [...memories, { at: this.now(), note: reply.note, keep: reply.keep }].slice(-12));
    if (current?.status.lifeInspiration === true && reply.keep !== "none" && this.#eligible()) {
      await this.hub.offerInspiration(current.device, current.status.lifeArt, reply.keep).catch(() => {});
    }
    const speaker = ["boat", "game"].includes(event.event) ? "buddy" : "fish";
    const idea = reply.share?.idea;
    if (reply.share?.role === speaker && typeof idea === "string" && Object.hasOwn(motifs, idea)) {
      const other = speaker === "fish" ? "浊蒂" : "大肥鱼";
      await this.#contact(speaker, event.id, "我刚和" + other + "聊到了" + motifs[idea] + "，也想跟你说说。");
    }
  }

  async respond({ role, text, id, turns, signal }) {
    if (signal.aborted || this.#life.signal.aborted) return null;
    const fish = role === "fish";
    const linked = this.peer.mode() !== "off";
    let world = linked && fish && this.#recent && this.now() - this.#recent.at < 150_000 ? boardView(this.#recent.status) : null;
    const past = fish && this.peer.mode() !== "off" ? this.#notes().slice(-3).map(m => m.note) : [];
    if (fish && text === "我的近况") {
      const topics = linked ? this.tide.todayTopics().filter(id => Object.hasOwn(TOPICS, id)) : [];
      if (!topics.length) return { text: "我今天还没有足够的线索，不想猜错你在忙什么。" };
      return { text: "今天的活动里有些跟" + topics.map(id => TOPICS[id].label).join("、") +
        "有关。我只看得到摘要，你手头具体在做什么，我还不知道。" };
    }
    if (fish && text === "近况") {
      if (!world && linked && this.tide?.friendsAllowed()) world = boardView((await this.#board())?.status);
      if (world) return { text: "我" + (world.activity ? "正在" + world.activity : "在海边的小屋里") +
        "。到现在画了 " + world.paintings + " 幅画，折了 " + world.boats + " 艘纸船。" };
      return { text: "暂时没连上桌上的小屋，我还不知道那边的近况。" };
    }
    const answer = await this.peer.request({ op: "direct", role, text, id, turns, world, past },
      AbortSignal.any([signal, this.#life.signal]));
    if (!line(answer?.text, 180)) return null;
    return { text: answer.text, sticker: answer.sticker };
  }

  acceptsVideo(video) {
    return this.#eligible() && this.qq.canShare("fish") && video?.at >= this.#start;
  }

  async video(video) {
    if (!this.acceptsVideo(video) || !Object.hasOwn(TOPICS, video?.topic)) return false;
    const url = videoLink(video.source, video.id);
    if (!url || !await this.#available() || !this.acceptsVideo(video)) return false;
    const seen = video.seconds > 0 ? "我看了一小段" : "我刚翻到一条";
    return this.qq.share("fish", url, seen + "关于" + TOPICS[video.topic].label + "的视频，想给你看看。\n" + url);
  }
}
