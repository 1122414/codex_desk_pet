import { randomUUID } from "node:crypto";
import { digest } from "../friends/book.js";
import { blankJournal, readJournal } from "./journal.js";
import { attention, explainMessage, learnFromDay, localReply, observe, question, rankInterests, sharedInterest, topicOf, TOPICS } from "./curiosity.js";
import { PROGRAMS, quietReason, SOURCES, updatePolicy } from "./policy.js";
import { emptyState, TideRepository, trimState } from "./repository.js";
import { composeChat, composeQuestion, hasLocalModel } from "./model.js";
import { discover, shareText, videoLink } from "./videos.js";
import { hasBrowser, visitVideo } from "./browser.js";
import { makeKeepsake, notify } from "./mac.js";

const MIN = 60_000;
const DAY = MIN * 1440;
const keyOf = (v) => v.source + ":" + v.id;
const log = (state, at, text) => state.audit.push({ at, text });

function append(state, at, role, text, { topic = null, video = null, proactive = false, context, origin } = {}) {
  state.messages.push({ id: randomUUID(), at, role, text, topic, video: video ? keyOf(video) : null, proactive, vote: "",
    ...(role === "fish" ? { origin: video ? "video" : context ? "summary" : origin || "chatRule" } : {}),
    ...(context ? { context } : {}) });
  if (role === "me") state.readAt = at;
  if (proactive) state.sent.push(at);
  if (proactive && video) state.shares.push(at);
  return state.messages.at(-1);
}

// Only new messages explicitly sent via WorkBuddy can be part of its context.
// Local commands, desktop summaries, old offline conversations and QQ stay out.
function privateHistory(messages, now) {
  return messages.filter(m => m.at <= now && now - m.at < DAY &&
    (m.role === "fish" ? m.origin === "workbuddy" : ["workbuddy", "waiting"].includes(m.delivery))).slice(-4);
}

function canShare(state, video, now) {
  if (!state.policy.browser || !state.policy.sources.includes(video.source) ||
      state.shares.filter((at) => at > now - DAY).length >= state.policy.shareLimit) return false;
  if (video.at <= now - 6 * 60 * MIN || state.messages.some((m) => m.video === keyOf(video))) return false;
  const vote = state.messages.findLast((m) => m.topic === video.topic && m.vote && m.at > now - 21 * DAY);
  return vote?.vote !== "less";
}

function canVisit(state, now, manual) {
  const p = state.policy;
  if (!p.browser || !p.sources.length || p.paused) return false;
  const recent = state.attempts.filter((a) => a.at > now - DAY);
  if (recent.length >= 8 || recent.at(-1)?.at > now - MIN) return false;
  return manual || (recent.filter((a) => !a.manual).length < 4 && !(recent.at(-1)?.at > now - 180 * MIN));
}

function validId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{8,100}$/.test(id);
}

export class InboxError extends Error {}

export class TideService {
  #state = null;
  #journal = blankJournal("off");
  #recent = null;
  #busyUntil = 0;
  #busySince = 0;
  #capabilities = { model: false, browser: false };
  #tail = Promise.resolve();
  #running = null;
  #retiring = new Set();
  #timer = null;
  #stopped = true;
  #startedAt = 0;
  #failure = false;

  constructor({
    store, repository = new TideRepository(), now = Date.now, journal = readJournal, requireBoard = false,
    find = (request) => discover(request, { visit: visitVideo }),
    chat = composeChat, ask = composeQuestion, keep = makeKeepsake, ping = notify,
    capabilities = async () => ({ model: await hasLocalModel(), browser: await hasBrowser() }),
  }) {
    Object.assign(this, { store, repository, now, journal, find, chat, ask, keep, ping, capabilities, requireBoard });
    this.revision = randomUUID();
  }

  async start({ schedule = true } = {}) {
    if (!this.#stopped) return;
    this.#state = await this.repository.load();
    this.portrait = await this.repository.portrait?.().catch(() => null);
    this.#startedAt = this.now();
    trimState(this.#state, this.#startedAt);
    this.#capabilities = await this.capabilities();
    this.#stopped = false;
    await this.#sample();
    if (schedule) {
      this.#timer = setInterval(() => {
        this.tick().catch(() => { /* Storage failure shuts off all work in #edit. */ });
      }, MIN);
      this.#timer.unref();
    }
  }

  async close() {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#running?.controller.abort();
    await this.idle();
  }

  async idle() {
    await Promise.all([...this.#retiring, this.#running?.done]);
    await this.#tail;
  }

  #changed() { this.revision = randomUUID(); }

  #quiet() {
    if (this.#failure || this.#stopped) return "failed";
    return quietReason(this.#state.policy, this.now(), this.store.snapshot());
  }

  friendsAllowed() {
    return !this.#quiet() && this.#state.snoozeUntil <= this.now();
  }

  idleForIdea() {
    const now = this.now();
    return this.friendsAllowed() && !this.#running && !this.#retiring.size && now >= this.#busyUntil &&
      !(this.#state.messages.at(-1)?.at > now - 12 * MIN) && !(this.#state.sent.at(-1) > now - 12 * MIN);
  }

  get presence() {
    return this.friendship?.body.presence ?? (this.requireBoard ? { state: "unknown" } : null);
  }

  async refreshLife(fresh = false) {
    return this.friendship ? this.friendship.refreshLife(fresh) : this.presence;
  }

  rest() {
    // A direct message may still need a receipt. Never let a late visit or nudge surface after waking.
    if (this.#running?.kind !== "chat") this.#interrupt();
    this.#recent = null;
    this.#journal = blankJournal("off");
  }

  deskClue() {
    const { policy } = this.#state;
    if ((!policy.apps && !policy.sites) || !this.#recent || this.#journal.status !== "ready") return;
    const { topic, at } = this.#recent;
    if (at > this.now() || at < this.#startedAt || this.now() - at >= 8 * MIN) return;
    return { topic, at };
  }

  contactAllowed(topic) {
    const s = this.#state;
    return this.friendsAllowed() && s.policy.proactive && this.now() >= this.#busyUntil &&
      s.messages.findLast(m => m.topic === topic && m.vote && m.at > this.now() - 21 * DAY)?.vote !== "less" &&
      !s.messages.some(m => m.proactive && !m.video && m.topic === topic && m.at > this.now() - 2 * DAY);
  }

  // Only the existing public topic vocabulary may leave the local activity summary.
  todayTopics() {
    if (this.#failure || this.#stopped || this.#state.policy.paused || this.#journal.status !== "ready" ||
        this.now() - this.#journal.updatedAt > 8 * MIN) return [];
    return this.#interests().filter(item => item.score > 0 && item.signals.includes("今天的活动"))
      .slice(0, 2).map(item => item.id);
  }

  // A private moment can happen even while the user has turned off notifications.
  // Reaching out to the user requires a place in the same calendar as other nudges.
  async reserveContact(signal) {
    return this.#edit((s, now) => {
      if (this.#reason(true) !== "ready" || now < this.#busyUntil) return false;
      s.sent.push(now);
    }, signal);
  }

  #interests(friendTopic = null) {
    const recent = this.#recent?.until > this.now() ? this.#recent.topic : null;
    return rankInterests(this.#state, this.#journal, recent, this.now(), friendTopic);
  }

  #reason(separateInbox = false) {
    const now = this.now();
    const silent = this.#quiet() ?? attention(this.#state, now, separateInbox);
    if (silent) return silent;
    // A long stretch in an editor permits one silent note. Explicit focus,
    // calls and snoozes always win, even when they've lasted several hours.
    if (now < this.#busyUntil && (now - this.#busySince < 15 * MIN ||
        this.#state.sent.some((at) => at >= this.#busySince))) return "working";
    return "ready";
  }

  #share(video) {
    return shareText(video, sharedInterest(this.#state, video, this.#journal, this.now()));
  }

  view() {
    const s = this.#state;
    if (!s) throw new InboxError("信箱尚未载入");
    const now = this.now();
    const presence = this.presence;
    const recent = privateHistory(s.messages, now);
    return {
      revision: this.revision, policy: s.policy, policyVersion: s.policyVersion, capabilities: this.#capabilities,
      status: this.#reason(), presence, direct: presence ? (this.friendship?.directEnabled ? "workbuddy" : "off") : null,
      doing: this.#running?.kind ?? null,
      journal: this.#journal, recent: this.#recent?.until > now ? this.#recent.topic : null,
      interests: this.#interests().filter((v) => v.signals.length).map(({ score, ...item }) => item),
      unread: s.messages.filter((m) => m.role === "fish" && m.at > s.readAt).length,
      messages: s.messages.map((m) => m.role === "fish" ? { ...m, explanation: explainMessage(m) } :
        m.delivery === "waiting" && !recent.includes(m) ? { ...m, delivery: "asleep" } : m),
      audit: s.audit, finds: s.finds.map((v) => ({ ...v, key: keyOf(v), url: videoLink(v.source, v.id) })),
      snoozeUntil: s.snoozeUntil, allowedVisit: (!presence || presence.state === "awake") &&
        this.#capabilities.browser && canVisit(s, now, true),
      attempts: s.attempts.filter((a) => a.at > now - DAY).length,
    };
  }

  // Only short read-modify-write transactions share the queue. Revocation must
  // never wait for the browser, the model or an app process to finish.
  #edit(mutator, signal) {
    const job = this.#tail.then(async () => {
      signal?.throwIfAborted();
      if (this.#failure || this.#stopped) throw new InboxError("存档不可用，陪伴已停止");
      const next = structuredClone(this.#state);
      const now = this.now();
      trimState(next, now);
      if (mutator(next, now) === false) return false;
      trimState(next, now);
      try {
        await this.repository.save(next);
      } catch {
        this.#failure = true;
        this.#journal = blankJournal("off");
        this.#running?.controller.abort();
        this.#changed();
        throw new InboxError("保存失败，已停止后台活动");
      }
      this.#state = next;
      this.#changed();
      return true;
    });
    this.#tail = job.catch(() => {});
    return job;
  }

  async #sample() {
    const { policy, policyVersion } = this.#state;
    const now = this.now();
    const page = await this.journal(policy, now);
    if (this.#stopped || this.#failure || policyVersion !== this.#state.policyVersion) return;
    const { recent } = observe(page, this.#journal);
    if (recent) {
      this.#recent = { topic: recent.topic, at: page.updatedAt, until: now + 10 * MIN };
      if (["code", "writing", "design", "animation"].includes(recent.topic) && recent.delta >= 35) {
        if (now >= this.#busyUntil) this.#busySince = now;
        this.#busyUntil = now + 2 * MIN;
      }
    }
    if (page.status !== "ready") this.#recent = null;
    this.#journal = page;
    this.#changed();
    if (page.status !== "ready") return;
    const memory = { days: this.#state.days };
    learnFromDay(memory, page, now);
    const shape = (days) => JSON.stringify(days.map((entry) => [entry.day, entry.topics]));
    if (shape(memory.days) !== shape(this.#state.days)) {
      await this.#edit((s) => {
        if (s.policyVersion !== policyVersion) return false;
        s.days = memory.days;
      });
    }
  }

  #launch(kind, work) {
    if (this.#running || this.#stopped || this.#failure || this.#state.policy.paused) return false;
    this.friendship?.pauseIdeas?.();
    const controller = new AbortController();
    const task = { controller, kind };
    this.#running = task;
    this.#changed();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(65_000)]);
    task.done = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return work(signal);
    }).catch(async () => {
      if (controller.signal.aborted || this.#failure || this.#stopped) return;
      await this.#edit((s, now) => log(s, now, kind === "chat" ? "这次回复没有完成" : "这次探索中断，未自动重试"));
    }).catch(() => {}).finally(() => {
      if (this.#running === task) this.#running = null;
      this.#changed();
    });
    return true;
  }

  #interrupt() {
    const task = this.#running;
    if (!task) return;
    this.#running = null;
    task.controller.abort();
    this.#retiring.add(task.done);
    task.done.finally(() => this.#retiring.delete(task.done));
  }

  async tick() {
    if (this.#stopped || this.#failure || this.#state.policy.paused) return;
    const presence = await this.refreshLife();
    if (presence && presence.state !== "awake") return;
    await this.#sample();
    await this.#tail;
    if (this.#running || this.#quiet() || this.#state.snoozeUntil > this.now()) return;
    const s = this.#state;
    const now = this.now();
    const canSpeak = this.#reason() === "ready";
    const qq = this.#reason(true) === "ready" && this.friendship?.greeting?.();
    const lead = canSpeak && question(s, this.#interests().filter(i =>
      i.id !== qq?.topic && !this.friendship?.recentlyAsked?.(i.id)), now, this.#journal);
    const unsent = (canSpeak || (now >= this.#busyUntil && this.#reason(true) === "ready")) && s.finds.findLast((v) =>
      canShare(s, v, now) && (canSpeak || this.friendship?.acceptsVideo(v)));
    if (qq && this.contactAllowed(qq.topic)) {
      this.#launch("thinking", (signal) => this.friendship.greet(qq, signal));
    } else if (lead) {
      this.#launch("thinking", (signal) => this.#ask(lead, signal));
    } else if (unsent) {
      this.#launch("sharing", (signal) => this.#deliver(this.#share(unsent), { topic: unsent.topic, video: unsent }, signal));
    } else if (this.#capabilities.browser && now - this.#startedAt >= 3 * MIN && canVisit(s, now, false)) {
      this.#launch("exploring", (signal) => this.#visit(false, signal));
    }
    await this.#running?.done;
  }

  async #ask(lead, signal) {
    let { text, topic } = lead;
    let generated = false;
    if (this.#state.policy.model && this.#capabilities.model) {
      const line = await this.ask(topic, signal, undefined, lead.follow, lead.subject, lead.angle).catch(() => "");
      if (line && (!topicOf(line) || topicOf(line) === topic) &&
          !this.#state.messages.some((m) => m.text.endsWith(line))) {
        text = lead.prefix + line;
        generated = true;
      }
    }
    signal.throwIfAborted();
    const origin = (lead.follow ? "follow" : "desk") + (generated ? "Model" : "Rule");
    await this.#deliver(text, { topic, origin }, signal);
  }

  async #deliver(text, details, signal) {
    const presence = await this.refreshLife(true);
    if (presence && presence.state !== "awake") return;
    const sent = await this.#edit((s, now) => {
      const separateInbox = details.video && this.friendship?.acceptsVideo(details.video);
      // A silent local note while the user is working cannot consume a QQ-only delivery.
      if (separateInbox && now < this.#busyUntil && this.#reason() !== "ready") return false;
      if (this.#reason(separateInbox) !== "ready" || s.messages.some((m) => m.text === text && !details.video)) return false;
      if (details.video && !canShare(s, details.video, now)) return false;
      if (s.messages.findLast((m) => m.topic === details.topic && m.vote && m.at > now - 21 * DAY)?.vote === "less") return false;
      append(s, now, "fish", text, { ...details, proactive: true });
      log(s, now, details.video ? "和你分享了一个发现" : "对" + TOPICS[details.topic].label + "有了个问题");
    }, signal);
    if (sent && details.video && this.friendship && !this.#quiet() && this.now() >= this.#busyUntil) {
      if (await this.friendship.video(details.video).catch(() => false)) return;
    }
    if (sent && !signal.aborted && this.#state.policy.notifications && !this.#quiet() && this.now() >= this.#busyUntil) {
      try { await this.ping(signal); } catch {
        await this.#edit((s, now) => log(s, now, "系统通知未送达，消息已留在信箱"), signal);
      }
    }
  }

  async #visit(manual, signal) {
    const presence = await this.refreshLife(true);
    if (presence && presence.state !== "awake") return;
    const events = [];
    const started = await this.#edit((s, now) => {
      if (!canVisit(s, now, manual) || (!manual && this.#quiet())) return false;
      s.attempts.push({ at: now, manual });
      log(s, now, manual ? "按你的邀请去逛逛" : "开始一次后台探索");
    }, signal);
    if (!started) return;
    const s = this.#state;
    const interests = this.#interests(this.friendship?.topic());
    const found = await this.find({
      signal, policy: { ...s.policy, model: s.policy.model && this.#capabilities.model },
      interests, history: s.finds, cycle: s.finds.length,
      onAttempt: (source, status) => {
        const label = { empty: "没有合适的新内容", unavailable: "公开列表不可用", listed: "查看了标题", played: "播放了静音片段" }[status];
        if (label && Object.hasOwn(SOURCES, source)) events.push(SOURCES[source] + " · " + label);
      },
    });
    signal.throwIfAborted();
    const after = await this.refreshLife(true);
    if (after && after.state !== "awake") return;
    const video = found ? { ...found, at: this.now() } : null;
    await this.#edit((next, now) => {
      for (const event of events) log(next, now, event);
      if (video) next.finds.push(video);
      if (manual) append(next, now, "fish", video ? this.#share(video) : "这回没找到新片子。可以在权限与活动里看我去了哪里。",
        { topic: video?.topic, video });
    }, signal);
    if (!video || manual || this.#quiet()) return;
    const program = video.cover && s.policy.programs.includes("preview") ? "preview" :
      s.policy.programs.includes("text") ? "text" : null;
    if (program && this.now() >= this.#busyUntil && !this.#state.programs.some((at) => at > this.now() - DAY)) {
      await this.#edit((next, now) => next.programs.push(now), signal);
      if (!this.#quiet()) {
        const outcome = await this.keep({ program, policy: s.policy, video, directory: this.repository.directory, signal })
          .catch(() => "failed");
        const result = { busy: "你正在用，跳过", opened: "已请求后台打开她的收藏", full: "收藏目录已满", noImage: "无图可存" };
        await this.#edit((next, now) => log(next, now, PROGRAMS[program] + " · " + (result[outcome] ?? "操作未完成")), signal);
      }
    }
    await this.#deliver(this.#share(video), { topic: video.topic, video }, signal);
  }

  async #privateReply(item, commandId, engine, signal) {
    const { text } = item;
    const s = this.#state;
    const rule = localReply(text, this.#journal, s, this.now(), true);
    const local = rule.fixed || rule.snoozeUntil || rule.video;
    const status = rule.status || (["近况", "我的近况"].includes(text) ? text : null);
    const enabled = this.friendship?.directEnabled && engine === "workbuddy";
    const history = privateHistory(s.messages.slice(0, -1), this.now());
    let result;
    if (!this.friendship || local || (!enabled && !status)) {
      const presence = await this.refreshLife(true);
      if (presence.state !== "awake") result = { held: presence.state };
      else if (local) result = rule;
    } else {
      result = await this.friendship.respond({
        channel: "tide", role: "fish", text: status || text, id: digest("tide", commandId), signal,
        turns: history.map(m => ({ from: m.role === "me" ? "you" : "fish", text: m.text.slice(0, 180) })),
      }).catch(() => null);
    }
    await this.#edit((next, now) => {
      const mine = next.messages.at(-1);
      if (mine?.id !== item.id) return false;
      if (rule.snoozeUntil) next.snoozeUntil = rule.snoozeUntil;
      if (result?.held === "asleep" && !local && !status && enabled) {
        mine.delivery = "waiting";
      } else if (rule.snoozeUntil && result?.held) {
        mine.delivery = "quiet";
      } else if (result?.held) {
        mine.delivery = result.held;
      } else if (!result?.text || (result.origin === "workbuddy" && !this.friendship.directEnabled)) {
        mine.delivery = enabled ? "unanswered" : "off";
      } else {
        if (result.origin === "workbuddy") {
          mine.delivery = "workbuddy";
          for (const m of next.messages) {
            if (m.delivery === "waiting" && history.some(h => h.id === m.id)) m.delivery = "workbuddy";
          }
        } else delete mine.delivery;
        append(next, now, "fish", result.text, { ...rule, origin: result.origin ?? "chatRule" });
      }
    }, signal);
  }

  async #reply(item, commandId, engine, signal) {
    if (this.presence) return this.#privateReply(item, commandId, engine, signal);
    const { text } = item;
    const s = this.#state;
    const reply = localReply(text, this.#journal, s, this.now());
    const fixed = reply.fixed || reply.snoozeUntil || reply.video;
    let answer = "";
    if (!fixed && s.policy.model && this.#capabilities.model) {
      answer = await this.chat(text, s.messages.slice(0, -1), this.#interests(), s.finds.at(-1), signal).catch(() => "");
    }
    await this.#edit((next, now) => {
      if (reply.snoozeUntil) next.snoozeUntil = reply.snoozeUntil;
      if (!answer && !fixed && s.policy.model) log(next, now, "这次使用了本地简短回应");
      append(next, now, "fish", answer || reply.text, { ...reply, origin: answer ? "chatModel" : "chatRule" });
    }, signal);
  }

  async command({ action, commandId, version, patch, text, messageId, vote, engine }) {
    if (!validId(commandId)) throw new InboxError("私信操作编号无效");
    if (this.#state.commands.includes(commandId)) return;
    if (action === "explore") {
      const presence = await this.refreshLife(true);
      if (presence?.state === "asleep") throw new InboxError("大肥鱼正在" + presence.activity + "，等她醒来再邀请吧");
      if (presence?.state === "unknown") throw new InboxError("暂时连不上桌上的小屋，未开始探索");
    }
    let item;
    const accepted = await this.#edit((s, now) => {
      if (s.commands.includes(commandId)) return false;
      if (action === "policy" || action === "forget") {
        if (version !== s.policyVersion) throw new InboxError("设置已变化，请刷新后重试");
        const next = action === "forget" ? { ...s.policy, paused: true } : updatePolicy(s.policy, patch);
        this.#interrupt();
        this.#journal = blankJournal("off");
        this.#recent = null;
        this.#busyUntil = 0;
        if (action === "forget") {
          const blank = emptyState();
          // Forget conversations without resetting the rolling action budgets.
          for (const k of ["days", "messages", "finds", "audit", "readAt", "snoozeUntil"]) s[k] = blank[k];
        } else {
          const changed = Object.keys(patch).filter((key) => JSON.stringify(s.policy[key]) !== JSON.stringify(next[key]));
          if (changed.some((key) => ["apps", "sites", "titles", "hiddenApps", "hiddenSites"].includes(key))) s.days = [];
          log(s, now, next.paused ? "已暂停陪伴" : "已更新你的权限设置");
        }
        ++s.policyVersion;
        s.policy = next;
      } else if (action === "read") {
        const item = s.messages.find((m) => m.id === messageId);
        if (!item || item.at <= s.readAt) return false;
        s.readAt = item.at;
      } else if (action === "feedback") {
        if (!["", "like", "less"].includes(vote)) throw new InboxError("反馈无效");
        const item = s.messages.find((m) => m.id === messageId && m.role === "fish" && m.topic);
        if (!item) throw new InboxError("找不到对应消息");
        item.vote = vote;
      } else if (action === "snooze") {
        s.snoozeUntil = s.snoozeUntil > now ? 0 : now + 60 * MIN;
        if (this.#running?.kind !== "chat") this.#interrupt();
      } else if (action === "chat" || action === "explore") {
        if (s.policy.paused) throw new InboxError("陪伴已暂停");
        if (this.#running && (action !== "chat" || this.#running.kind === "chat")) throw new InboxError("她还在忙，请稍等片刻");
        if (action === "chat") {
          if (this.presence && !["workbuddy", "off"].includes(engine)) {
            throw new InboxError("信箱已更新。请先复制草稿，再按 ⌘R 刷新后发送。");
          }
          if (typeof text !== "string" || !text.trim() || text.length > 900 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
            throw new InboxError("请输入 1 到 900 个字");
          }
          this.#interrupt();
          item = append(s, now, "me", text.trim(), { topic: topicOf(text) });
          // A crash or cancellation must never turn an uncertain attempt into a retry.
          if (this.presence) item.delivery = "unanswered";
        } else if (!this.#capabilities.browser || !canVisit(s, now, true)) {
          throw new InboxError("需允许后台浏览、选择来源，并在探索间隔和次数限制内使用");
        }
      } else throw new InboxError("未知私信操作");
      s.commands.push(commandId);
    });
    if (!accepted) return;
    this.friendship?.pauseIdeas?.();
    if (action === "chat") this.#launch("chat", (signal) => this.#reply(item, commandId, engine, signal));
    if (action === "explore") this.#launch("exploring", (signal) => this.#visit(true, signal));
    if (action === "policy") await this.#sample();
  }
}
