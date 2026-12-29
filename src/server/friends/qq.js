import { QQBot } from "@tencent-connect/qqbot-nodejs";
import { readFileSync } from "node:fs";
import { DAY, digest, identityFor } from "./book.js";
import { boundAccount, ROLES } from "./private-files.js";
import { Recollections } from "./recollections.js";
import { agreementIntent } from "./agreements.js";

const stickers = Object.freeze({
  鲸鱼: "spouting_whale", 小船: "sailboat", 大笑: "grinning_squinting_face",
  委屈: "face_holding_back_tears", 晚安: "sleeping_face", 比心: "sparkling_heart", 偷看: "eyes",
});

export function imageFor(name) {
  if (!Object.hasOwn(stickers, name)) return null;
  return readFileSync(new URL("./stickers/" + stickers[name] + "_3d.png", import.meta.url));
}

function accepts(msg, owner, now) {
  const at = Date.parse(msg?.timestamp);
  return msg?.kind === "c2c" && msg.senderId === owner && msg.replyTarget?.scope === "c2c" &&
    msg.replyTarget.targetId === owner && msg.replyTarget.msgId === msg.messageId &&
    typeof msg.messageId === "string" && msg.messageId.length > 0 && msg.messageId.length <= 512 &&
    Number.isFinite(at) && at <= now + 30_000 && at > now - 180_000 &&
    typeof msg.content === "string" && msg.content.length <= 4000 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(msg.content);
}

function temporaryDisconnect(error) {
  return error?.code === "GATEWAY_RETRY_EXHAUSTED" ||
    /^Network error getting access_token:|^Token fetch failed: HTTP (?:429|5\d\d)\b/.test(error?.message);
}

export class QQChannel {
  #peers = new Map();
  #closed = false;
  #published = 0;
  constructor({ dir, book, reply, presence, agreements, contact, now = Date.now, bot = (options) => new QQBot(options) }) {
    Object.assign(this, { dir, book, reply, presence, agreements, contact, now, bot });
  }

  refresh() {
    if (this.#closed) return;
    const accounts = ROLES.map((r) => {
      try { return boundAccount(this.dir, r); } catch { return null; }
    });
    const collision = accounts[0] && accounts[0].appId === accounts[1]?.appId;
    ROLES.forEach((role, i) => {
      const config = collision ? null : accounts[i];
      const current = this.#peers.get(role);
      if (config && current?.key === digest(config) && !process.env.QQBOT_DEBUG) {
        current.memory?.prune();
        if (current.reconnectAt <= this.now()) this.#connect(current);
        return;
      }
      if (current) this.#stop(role, current);
      if (!config || process.env.QQBOT_DEBUG) return;
      const bot = this.bot({ appId: config.appId, appSecret: config.appSecret,
        markdownSupport: false, reconnect: { maxAttempts: 5 } });
      const peer = { bot, role, key: digest(config), owner: config.owner, ready: false, turns: [], failures: 0,
        identity: identityFor(role, config), active: null, abort: new AbortController() };
      if (role === "fish") peer.memory = new Recollections(this.book, peer.identity, this.now);
      this.#peers.set(role, peer);
      const status = ready => {
        if (this.#peers.get(role) !== peer) return;
        peer.ready = ready;
        if (ready) peer.failures = 0;
        this.#publish();
      };
      bot.on("ready", () => status(true));
      bot.on("resumed", () => status(true));
      bot.on("disconnected", () => status(false));
      bot.on("message", (_, msg) => this.#receive(peer, msg).catch(() => {}));
      this.#connect(peer);
    });
    if (this.#peers.size && this.now() - this.#published >= 60_000) this.#publish();
  }

  // The SDK owns short outages. A Mac can remain offline longer than its whole retry window.
  // Only restart the transport. Never resubmit an inbound message, upload, model request or post.
  #connect(peer) {
    peer.reconnectAt = Infinity;
    void peer.bot.start(peer.abort.signal).catch(error => {
      if (this.#peers.get(peer.role) !== peer) return;
      peer.ready = false;
      if (temporaryDisconnect(error)) {
        const minutes = [1, 5, 15, 60][Math.min(3, peer.failures++)];
        peer.reconnectAt = this.now() + minutes * 60_000;
      }
      this.#publish();
    });
  }

  #publish() {
    try {
      const now = this.now();
      const online = [...this.#peers.values()].filter(p => p.ready).map(p => p.identity);
      this.book.set("presence", { at: now, online });
      this.#published = now;
    } catch { /* Local diagnostics must not interrupt gateway events. */ }
  }

  #live(peer) {
    if (this.#closed || !peer.ready || this.#peers.get(peer.role) !== peer) return false;
    try { return digest(boundAccount(this.dir, peer.role)) === peer.key; }
    catch { return false; }
  }

  #stop(role, peer) {
    this.#peers.delete(role);
    this.#publish();
    peer.abort.abort();
    peer.active?.abort();
    peer.bot.stop();
    peer.turns = [];
  }

  close() {
    this.#closed = true;
    for (const [role, peer] of this.#peers) this.#stop(role, peer);
  }

  connected(role) { return !!this.#peers.get(role)?.ready; }

  get owner() {
    const peer = this.#peers.get("fish");
    return peer && this.#live(peer) ? peer.memory : null;
  }

  async #send(peer, answer, msgId) {
    if (!this.#live(peer) || typeof answer?.text !== "string" || answer.text.length > 800) return false;
    const target = { scope: "c2c", targetId: peer.owner, ...(msgId ? { msgId } : {}) };
    const buffer = imageFor(answer.sticker);
    if (buffer) await peer.bot.sendImage(target, { buffer }, { content: answer.text });
    else if (answer.text.trim()) await peer.bot.sendText(target, answer.text);
    else return false;
    return true;
  }

  async #receive(peer, msg) {
    const now = this.now();
    if (!accepts(msg, peer.owner, now) || !this.#live(peer)) return;
    const id = digest("qq", peer.identity, msg.messageId);
    if (!this.book.claim(id, "incoming:" + peer.identity, now, 16, 60_000)) return;
    this.contact?.();
    this.book.set("unanswered:" + peer.identity, 0);
    const text = msg.content.trim();
    const send = (line, sticker) => this.#send(peer, { text: line, sticker }, msg.messageId);
    const quoted = msg.refMsgIdx != null || msg.quote != null || msg.raw?.message_reference != null;
    const memory = peer.memory;
    const at = Date.parse(msg.timestamp);
    const last = memory?.state.last;
    if (last && (now - last >= DAY || now < last)) peer.turns = [];
    const delayed = memory && at < memory.state.latest;
    memory?.touch(at);
    const interrupt = () => {
      peer.active?.abort();
      peer.active = null;
      peer.turns = [];
      peer.sleepNotified = false;
    };
    if (quoted || msg.attachments?.length) return send("【提示】请直接发一条文字，引用或附件不作为指令和记忆。");
    if (!text || Buffer.byteLength(text) > 1400) return send("【提示】请发一条简短的文字消息。");
    if (delayed && !/^(?:关闭|停止|忘记|忘掉|删除|清空)/.test(text)) {
      return send("【提示】这条消息比已经收到的消息更早，没有用于对话、授权或记忆。");
    }
    const shareKey = "share:" + peer.identity;
    if (text === "关闭分享" || text === "开启分享") {
      this.book.set(shareKey, text === "开启分享");
      return send(text === "开启分享" ? "【设置】已开启主动分享。" : "【设置】已关闭主动分享。");
    }
    if (text === "清空对话") {
      interrupt();
      return send("这次 QQ 对话的上下文清空了。");
    }
    if (text === "帮助") return send((peer.role === "fish" ? "【大肥鱼】" : "【浊蒂】") +
      "可以直接聊天。发「表情 小船」试试，也可以说「近况」「开启分享」「关闭分享」或「清空对话」。" +
      (memory ? "发「陪伴设置」看独立开关。「开启记忆」仅用于此后的本人私聊。「只记这件：…」可单独指定。" +
        "可以问「你记得什么」「你怎么知道的」，说「这件事别问了」「忘掉这件事」「停止记忆」。" +
        "发「开启留牌」再约下一局，或问「留牌进度」「你的打算」。" : ""));
    const control = memory?.control(text);
    const releasing = memory && /^(?:关闭|停止)留牌[。！？!?]*$/u.test(text);
    const op = releasing ? "release" : memory && !control && agreementIntent(text);
    if (control || op === "release") interrupt();
    if (control && !(releasing && this.agreements)) return send(control);
    if (/^表情(?:\s|$)/.test(text)) {
      if (peer.role === "fish" && this.presence) {
        const body = await this.presence();
        if (body.state !== "awake") return send(body.state === "asleep" ?
          "【状态】大肥鱼正在" + body.activity + "。" : "【状态】暂时连不上桌上的小屋。");
      }
      const name = text.slice(2).trim();
      return Object.hasOwn(stickers, name) ? send("", name) : send("选一个吧，" + Object.keys(stickers).join("、"));
    }
    if (peer.active) return send("【提示】上一条还在处理中，请稍后再发。");
    const controller = peer.active = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(50_000)]);
    try {
      if (op) {
        const reply = await this.agreements?.handle({ op, id, owner: memory, at, signal })
          .catch(() => "【状态】还没有核实存档，请发「留牌进度」查询。");
        if (signal.aborted || !this.#live(peer)) return;
        return send((control || "") + (reply || "【状态】现在还不能留牌。"));
      }
      const single = memory && text.match(/^(只记这件|确认记住)[：:]\s*(.+)$/);
      if (single) {
        const body = await this.presence?.();
        if (!this.#live(peer) || signal.aborted) return;
        if (body?.state !== "awake") return send("【状态】小屋没有确认清醒，没有记下这件事。");
        const saved = memory.remember(single[2], null, id, at, true);
        return send(saved ? "好，这件事记下了。" : "没有新增记忆。请用一句简短的本人近况，不要包含账号、凭证或引用。");
      }
      const recall = memory?.recall(text, at, quoted);
      const answer = await this.reply({ role: peer.role, text, id, turns: peer.turns.slice(-4), signal, recall })
        .catch(() => null);
      if (signal.aborted || !this.#live(peer)) return;
      if (answer?.held === "unknown") return send("【状态】暂时连不上大肥鱼的小屋，这条消息没有送达。");
      if (answer?.held === "asleep") {
        const status = "【状态】大肥鱼正在" + answer.activity + "。";
        if (text === "近况" || text === "我的近况") return send(status);
        peer.turns = [...peer.turns, { from: "you", text: text.slice(0, 180) }].slice(-4);
        if (peer.sleepNotified) return;
        peer.sleepNotified = true;
        return send(status + "暂留最近四句，醒来后你再发消息时一起看。");
      }
      peer.sleepNotified = false;
      if (!answer?.text) return send("【状态】这次没有收到回复，未自动重试。");
      if (recall?.propose && answer.candidate) memory.remember(text, answer.candidate, id, at);
      if (await this.#send(peer, answer, msg.messageId) && !answer.local && text !== "我的近况" && this.#live(peer) && !signal.aborted) {
        peer.turns = [...peer.turns, { from: "you", text: text.slice(0, 180) },
          { from: peer.role, text: answer.text.slice(0, 180) }].slice(-4);
      }
    } finally { if (peer.active === controller) peer.active = null; }
  }

  #canPost(role) {
    const peer = this.#peers.get(role);
    return !!peer && this.#live(peer) && !peer.active &&
      (this.book.get("unanswered:" + peer.identity) ?? 0) < 2 &&
      this.book.used("posts:" + role, this.now() - DAY) === 0;
  }

  canShare(role) {
    return this.#canPost(role) && this.book.get("share:" + this.#peers.get(role).identity) === true;
  }

  greeting(clue) {
    return this.#canPost("fish") ? this.owner?.greeting(clue) : null;
  }

  async greet(lead, clue) {
    const latest = this.greeting(clue);
    if (!latest || latest.revision !== lead.revision || latest.id !== lead.id) return false;
    return this.#post("fish", latest.id, latest.text, latest);
  }

  async share(role, eventId, text) {
    if (!this.canShare(role)) return false;
    return this.#post(role, eventId, text);
  }

  async #post(role, eventId, text, lead) {
    const peer = this.#peers.get(role);
    if (!this.book.claim(digest("post", role, eventId), "posts:" + role, this.now(), 1)) return false;
    if (lead) peer.memory.markAsked(lead);
    const revision = peer.memory?.state.revision;
    const key = "unanswered:" + peer.identity;
    this.book.set(key, (this.book.get(key) ?? 0) + 1);
    const sent = await this.#send(peer, { text });
    if (sent && this.#live(peer) && revision === peer.memory?.state.revision) {
      peer.turns = [...peer.turns, { from: role, text: text.slice(0, 180) }].slice(-4);
    }
    return sent;
  }
}
