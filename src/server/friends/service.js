import { Book, digest, DAY } from "./book.js";
import { FRIENDS_HOME } from "./private-files.js";
import { QQChannel } from "./qq.js";
import { Lobuddy } from "./lobuddy.js";
import { BoardLife, asleep, worldOf } from "./board-life.js";
import { Agreements, agreementIntent } from "./agreements.js";
import { newMaterial, stillCurrent } from "./ideas.js";
import { projectText, validIdea } from "../../shared/life-actions.js";
import { videoLink } from "../tide/videos.js";
import { TOPICS } from "../tide/curiosity.js";

const inspirations = { star: "space", whale: "nature", sail: "design", light: "animation", none: null };
const motifs = { star: "星空", whale: "鲸鱼", sail: "帆船", light: "灯塔" };
const counter = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff;
const line = (s, n) => typeof s === "string" && s.length > 0 && s.length <= n && !/[\p{Cc}\p{Cf}]/u.test(s);

// Never turn a restart, page navigation, a painting inspired by a friend, or a jump in counters into a new invitation.
export function independentChange(prev, current) {
  if (!prev || !current || prev.device !== current.device || current.at <= prev.at || current.at - prev.at > 150_000) return;
  const a = prev.status, b = current.status;
  if (!worldOf(a) || !worldOf(b) || asleep(a) || asleep(b) || b.lifeArt < a.lifeArt || b.lifeBoats < a.lifeBoats) return;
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
  #thinking;
  #contactAt = 0;
  constructor({ hub, tide, dir = FRIENDS_HOME, peer = new Lobuddy(), now = Date.now,
    book = new Book(dir), bot } = {}) {
    Object.assign(this, { hub, tide, now, peer, book });
    this.#start = this.now();
    this.body = new BoardLife(hub, now, () => {
      this.#recent = null;
      this.pauseIdeas();
      this.tide?.rest();
    });
    this.agreements = new Agreements({ book, hub, body: this.body, now, owner: () => this.qq.owner });
    this.qq = new QQChannel({ dir, now, book, bot, agreements: this.agreements, reply: (message) => this.respond(message),
      contact: () => { this.#contactAt = this.now(); this.pauseIdeas(); },
      presence: () => this.refreshLife(true) });
  }

  async refreshLife(fresh = false) {
    await this.body.read(fresh);
    return this.body.presence;
  }

  get directEnabled() {
    return !this.#life.signal.aborted && this.peer.mode() !== "off";
  }

  start() {
    if (this.#timer) return;
    const tick = () => {
      if (this.#thinking && !this.#idle()) this.pauseIdeas();
      try { this.qq.refresh(); } catch { /* Faults stay local to the optional channel. */ }
      if (this.#task || this.now() - this.#lastCheck < 60_000) {
        void this.refreshLife().catch(() => {});
        return;
      }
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
    this.body.close();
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
    if (role === "fish" && (await this.refreshLife(true)).state !== "awake") return;
    if (await this.tide.reserveContact(this.#life.signal) && this.#eligible()) {
      await this.qq.share(role, eventId, text).catch(() => {});
    }
  }

  pauseIdeas() { this.#thinking?.abort(); }

  #idle() {
    const owner = this.qq.owner;
    return this.#eligible() && this.tide.idleForIdea?.() && owner?.enabled("ideas") &&
      this.now() - Math.max(this.#contactAt, owner.state.last) >= 12 * 60_000;
  }

  async #imagine(request, current, signal) {
    const owner = this.qq.owner;
    if (!this.#idle() || !owner || request.at < owner.state.flags.ideas || signal.aborted || this.#thinking) return;
    const controller = this.#thinking = new AbortController();
    const run = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(55_000)]);
    const live = () => !run.aborted && this.qq.owner === owner && this.#idle() &&
      request.at >= owner.state.flags.ideas;
    try {
      const fresh = await this.body.read(true);
      if (!live() || !stillCurrent(fresh, current, this.now()) ||
          !this.book.claim(request.id, "ideas", this.now(), 48)) return;
      const proposal = await this.peer.request(request, run);
      if (!live() || !validIdea(proposal)) return;
      const pulse = await this.#available();
      if (!live() || pulse?.ideas !== 1) return;
      const after = await this.body.read(true);
      if (!live() || !stillCurrent(after, current, this.now())) return;
      await this.hub.lifeAction(current.device, "idea", {
        ...proposal, expected: current.status.lifeChange, at: Math.floor(this.now() / 1000),
      }).catch(() => null);
    } finally { if (this.#thinking === controller) this.#thinking = null; }
  }

  async check() {
    const current = await this.body.read();
    await this.agreements.reconcile(current);
    const signal = AbortSignal.any([this.#life.signal, this.body.signal]);
    const pulse = await this.#available();
    if (!pulse) { this.#recent = null; return; }
    const now = this.now();
    const change = independentChange(this.#recent, current);
    const material = pulse.ideas === 1 && this.#idle() ? newMaterial(this.#recent, current) : null;
    this.#recent = current && !asleep(current.status) && !signal.aborted ? current : null;
    const release = publicRelease(pulse.release, now, this.#start);
    const fresh = release && release.id !== this.#release;
    if (fresh) this.#release = release.id;
    if (!this.#eligible()) return;
    if (fresh) {
      await this.#contact("buddy", release.id, "我刚看到订阅里有个新版本，想把这条留给你。\n" + release.url);
    }
    const event = change ?? (fresh ? release : null);
    // An actual encounter takes precedence. A refused encounter never triggers a second inference.
    if (material && !fresh && (!event || pulse.usage?.encounters >= 2 || pulse.usage?.social >= 4)) {
      return this.#imagine(material, current, signal);
    }
    if (!event || !this.#recent || !this.#eligible() || (await this.refreshLife(true)).state !== "awake" ||
        signal.aborted || !this.book.claim(event.id, "encounters", now, 48)) return;
    const memories = this.#notes();
    const reply = await this.peer.request({ op: "meet", event: event.event, id: event.id, at: event.at ?? now,
      past: memories.slice(-3).map(m => m.note) }, signal);
    if (!this.#eligible() || reply?.role !== "fish" || !line(reply.note, 220) || !Object.hasOwn(inspirations, reply.keep) ||
        (await this.refreshLife(true)).state !== "awake" || signal.aborted || !this.#eligible()) return;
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

  async respond({ role, text, id, turns = [], channel = "qq", signal, recall }) {
    this.pauseIdeas();
    if (signal.aborted || this.#life.signal.aborted) return null;
    const fish = role === "fish";
    const current = fish ? await this.body.read(true) : null;
    if (signal.aborted || this.#life.signal.aborted) return null;
    if (fish && (!current || asleep(current.status))) return this.#held();
    const linked = this.directEnabled;
    const world = linked && fish ? worldOf(current.status) : null;
    if (fish && text === "我的近况") {
      const topics = linked ? this.tide.todayTopics().filter(id => Object.hasOwn(TOPICS, id)) : [];
      if (!topics.length) return { text: "我今天还没有足够的线索，不想猜错你在忙什么。" };
      return { text: "今天的活动里有些跟" + topics.map(id => TOPICS[id].label).join("、") +
        "有关。我只看得到摘要，你手头具体在做什么，我还不知道。" };
    }
    if (fish && agreementIntent(text)) return { text: "留牌只在本人绑定的大肥鱼 QQ 里确认，可以发「留牌进度」核对。" };
    if (fish && /^(?:你(?:的|有)?|我的)?(?:打算|有什么打算|有什么梦想|梦想|愿望|想做什么)[呢吗？?。]*$/.test(text))
      return { local: true, text: projectText(current.status) || "还看不到小屋里的打算，等能核对后再告诉你。" };
    if (fish && text === "近况") {
      if (world) return { local: true, text: "我" + (world.activity ? "正在" + world.activity : "在海边的小屋里") +
        "。到现在画了 " + world.paintings + " 幅画，折了 " + world.boats + " 艘纸船。" + projectText(current.status) };
      return { text: "暂时没连上桌上的小屋，我还不知道那边的近况。" };
    }
    if (!linked) return null;
    const past = fish ? this.#notes().slice(-3).map(m => m.note) : [];
    const run = AbortSignal.any([signal, this.#life.signal, ...(fish ? [this.body.signal] : [])]);
    const supported = fish && channel === "qq" && recall &&
      (await this.peer.request({ op: "pulse" }, run))?.recall === 1;
    if (run.aborted || !this.directEnabled) return null;
    const answer = await this.peer.request({ op: "direct", role, text, id, turns, world, past,
      ...(supported ? { recall } : {}),
      ...(channel === "tide" ? { channel } : {}) }, run);
    if (fish && (await this.refreshLife(true)).state !== "awake") return this.#held();
    if (run.aborted || this.peer.mode() === "off" || !line(answer?.text, 180) ||
        turns.findLast(t => t.from === role)?.text === answer.text) return null;
    if (fish && /留(?:好|下)?(?:了|着)?(?:牌|最后一对)|最后(?:的)?一对.{0,10}(?:留|等|翻)|给你留.{0,8}贝壳/.test(answer.text))
      return { text: "留牌要由小屋确认。可以在大肥鱼 QQ 发「留牌进度」核对。" };
    return { text: answer.text, sticker: answer.sticker, origin: "workbuddy",
      ...(supported && recall.propose && answer.candidate ? { candidate: answer.candidate } : {}) };
  }

  #held() {
    const { state, activity } = this.body.presence;
    return { held: state, activity };
  }

  greeting() {
    if (!this.#eligible() || this.body.presence.state !== "awake") return;
    return this.qq.greeting(this.tide.deskClue());
  }

  recentlyAsked(topic) {
    const owner = this.qq.owner;
    return owner?.enabled("greetings") && owner.state.asked[topic] > this.now() - 2 * DAY;
  }

  async greet(lead, signal) {
    const live = () => !signal.aborted && this.tide.contactAllowed(lead.topic) &&
      this.greeting()?.id === lead.id && this.qq.owner?.state.revision === lead.revision;
    if (!live() || !await this.#available() || (await this.refreshLife(true)).state !== "awake" || !live()) return;
    if (await this.tide.reserveContact(signal) && live()) await this.qq.greet(lead, this.tide.deskClue());
  }

  acceptsVideo(video) {
    return this.#eligible() && this.body.presence.state === "awake" && this.qq.canShare("fish") && video?.at >= this.#start;
  }

  async video(video) {
    if (!this.acceptsVideo(video) || !Object.hasOwn(TOPICS, video?.topic)) return false;
    const url = videoLink(video.source, video.id);
    if (!url || !await this.#available() || (await this.refreshLife(true)).state !== "awake" || !this.acceptsVideo(video)) return false;
    const seen = video.seconds > 0 ? "我看了一小段" : "我刚翻到一条";
    return this.qq.share("fish", url, seen + "关于" + TOPICS[video.topic].label + "的视频，想给你看看。\n" + url);
  }
}
