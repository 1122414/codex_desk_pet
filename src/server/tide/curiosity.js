import { localDay } from "./journal.js";

export const TOPICS = {
  animation: { label: "动画", match: /动画|动漫|分镜|渲染|建模|建模师|blender|animate|animation|geometry nodes|motion design|rigging|cgi|after effects|3d/i, question: "要是只能让画面里一样东西动起来，你会挑哪一样？" },
  space: { label: "星空", match: /太空|宇宙|星空|天文|星系|月球|卫星|火星|航天|火箭|nasa|astronom|orbit|galaxy|space|solar|moon|planet/i, question: "你更想站在地球上看星星，还是从很远的地方回头看地球？" },
  sound: { label: "音乐", match: /音乐|钢琴|吉他|歌单|唱片|编曲|作曲|听歌|配乐|声效|网易云|music|audio|spotify|sound|guitar|piano|logic pro/i, question: "你会先记住一首歌的旋律，还是它把你带回去的那个瞬间？" },
  nature: { label: "自然", match: /海洋|大海|鲸鱼|动物|植物|自然|地球|森林|天气|摄影|风景|海边|地理|earth|ocean|whale|photo|forest|clouds?|climate|nature|wildlife/i, question: "我想把海面反光的样子画下来。你最想留住哪种风景？" },
  play: { label: "游戏", match: /游戏|独立开发|主机|电玩|像素风|game|unity|godot|steam|unreal/i, question: "你玩过的游戏里，有没有一个很小的设计，让你到现在还记得？" },
  design: { label: "画与设计", match: /设计|插画|画画|色彩|绘画|配色|手绘|素描|像素画|figma|illustrator|photoshop|sketch|design|draw|painting|texture|sculpt|shading|artwork/i, question: "我会先被颜色吸引。你做东西的时候，通常从哪一笔开始？" },
  writing: { label: "阅读与写作", match: /小说|读书|诗歌|写作|故事|笔记|阅读|文献|文章|obsidian|写字|typora|zotero|pages|book|writing|story|arxiv|markdown/i, question: "你写下来的东西里，有没有一小段是想留给以后的自己看的？" },
  code: { label: "编程", match: /编程|代码|写程序|机器人|嵌入式|开发板|开源|算法|单片机|电子制作|codex|cursor|xcode|github|visual studio|vscode|terminal|iterm|warp|终端|python|typescript|javascript|programming|coding|developer|arduino|esp32|robot|rust\b|code\b/i, question: "你在做的东西里，哪一小块最想让我也弄懂？" },
};

export const topicOf = (text) => Object.keys(TOPICS).find((id) => TOPICS[id].match.test(text)) ?? null;

const MINUTE = 60_000;
const DAY = MINUTE * 1440;
function observations(page) {
  if (page?.status !== "ready") return [];
  return [...page.apps.map(({ name, seconds }) => ({ kind: "app", key: name, topic: topicOf(name), seconds })),
    ...page.sites.map(({ host, title, seconds }) => ({ kind: "site", key: host, topic: topicOf(title) || topicOf(host), seconds }))];
}

// A day's total is not evidence of what is on screen now. Compare two fresh
// aggregate snapshots. Don't assign a sleep or disconnect gap to an app.
export function observe(page, previous) {
  const rows = observations(page);
  const dt = page?.updatedAt - previous?.updatedAt;
  const compare = previous?.status === "ready" && page?.status === "ready" && dt > 0 && dt < 4 * MINUTE &&
    localDay(page.updatedAt) === localDay(previous.updatedAt);
  const before = compare ? observations(previous) : [];
  const topics = {};
  let recent = null;
  for (const row of rows) {
    const old = before.find((v) => v.key === row.key && v.kind === row.kind);
    const change = row.seconds - (old?.seconds ?? 0);
    const delta = compare && change >= 10 && change <= dt / 1000 + 30 ? change : 0;
    if (!row.topic) continue;
    if (delta && (!recent || delta > recent.delta || (row.kind === "site" && delta === recent.delta))) {
      recent = { topic: row.topic, delta };
    }
    if (row.seconds < 60 && !delta) continue;
    const duration = Math.min(row.seconds, 7200);
    const weight = Math.log2(1 + duration / 120) + (row.kind === "site" ? 0.8 : 0);
    topics[row.topic] = Math.max(topics[row.topic] ?? 0, weight);
  }
  return { topics, recent };
}

export function learnFromDay(memory, page, now) {
  if (page.status !== "ready") return;
  const day = localDay(now);
  const { topics } = observe(page);
  const names = Object.keys(topics).filter((id) => topics[id] >= 1.5)
    .sort((a, b) => topics[b] - topics[a]).slice(0, 3);
  memory.days = memory.days.filter((entry) => entry.day !== day && entry.at > now - 14 * DAY);
  if (names.length) memory.days.push({ day, at: page.updatedAt, topics: names });
}

export function rankInterests(state, page, recent, now) {
  const { topics } = observe(page);
  const index = Math.floor(now / DAY);
  const keys = Object.keys(TOPICS);
  return keys.map((id, position) => {
    const signals = [];
    let score = 0;
    const days = state.days.filter((d) => d.topics.includes(id) && d.at > now - 14 * DAY && d.day !== localDay(now)).length;
    if (topics[id]) {
      signals.push("今天的活动");
      score += topics[id];
    }
    if (recent === id) {
      signals.push("刚有变化");
      score += 3;
    }
    if (days) {
      signals.push("此前 " + days + " 天");
      score += Math.min(4, Math.sqrt(days) * 1.5);
    }
    const hints = state.messages.filter((m) => m.at > now - 21 * DAY && m.topic === id);
    const user = hints.filter((m) => m.role === "me").at(-1);
    const vote = hints.filter((m) => m.vote).at(-1);
    if (user) {
      score += user.at > now - DAY ? 7 : 2;
      signals.push("你聊过");
    }
    if (vote) {
      score += vote.vote === "like" ? 6 : -30;
      signals.push(vote.vote === "like" ? "你喜欢" : "你说少看");
    }
    const visited = state.finds.filter((v) => v.topic === id && v.at > now - 7 * DAY);
    if (visited.length) {
      score += Math.min(2, visited.length * 0.5);
      signals.push("她在探索");
      if (visited.at(-1).at > now - 3 * 60 * MINUTE) score -= 3;
    }
    // She can explore away from the user's desk, including on a completely quiet day.
    if (id === "design" || id === "nature" || id === "sound") score += 0.65;
    score += ((position + index) % keys.length) * 0.08;
    return { id, name: TOPICS[id].label, signals, score };
  }).sort((a, b) => b.score - a.score);
}

export function attention(state, now) {
  const { policy, messages } = state;
  if (!policy.proactive) return "off";
  if (state.snoozeUntil > now) return "snooze";
  const sent = messages.filter((m) => m.proactive);
  if (sent.filter((m) => m.at > state.readAt).length >= 2) return "unread";
  if (sent.filter((m) => m.at > now - DAY).length >= policy.dailyLimit) return "limit";
  if (sent.length && sent.at(-1).at > now - policy.cooldown * MINUTE) return "cooldown";
  if (messages.length && messages.at(-1).at > now - 12 * MINUTE) return "talking";
  return null;
}

export function question(state, interests, now) {
  for (const item of interests) {
    if (item.score <= 0 || !item.signals.length) continue;
    const { id, name, signals } = item;
    const visits = state.days.filter((d) => d.topics.includes(id)).length;
    const previous = state.messages.filter((m) => m.topic === id && m.proactive && !m.video);
    if (previous.some((m) => m.at > now - 2 * DAY)) continue;
    const follow = state.messages.findLast((m) => m.role === "me" && m.topic === id);
    let text;
    if (follow && (!previous.length || previous.at(-1).at < follow.at)) {
      text = "上次你提到" + name + "，我还惦记着。后来有新进展吗？";
    } else if (visits >= 2 && signals.includes("今天的活动")) {
      text = "这几天我又碰见了" + name + "这个话题。" + TOPICS[id].question;
    } else if (signals.includes("今天的活动")) {
      text = "今天的活动里有些和" + name + "有关的线索。" + TOPICS[id].question;
    }
    if (text && !state.messages.some((m) => m.text === text)) return { topic: id, text };
  }
  return null;
}

export function localReply(text, page, state, now) {
  const topic = topicOf(text);
  if (/先别打扰|先安静|等会再聊|等会儿再聊|晚点再聊|忙着呢/.test(text)) {
    return { text: "好，一个小时内我先不主动找你。", snoozeUntil: now + 60 * MINUTE };
  }
  if (/在忙什么|在用什么|用了多久|今天.*(电脑|时长|软件|应用)/.test(text)) {
    if (!page.apps.length) return { text: "我这边没有今天的应用时长，没法判断你在忙什么。" };
    const minutes = Math.floor(page.apps[0].seconds / 60);
    return { text: "今天用得最久的应用累计" + (minutes ? "约 " + minutes + " 分钟" : "不到一分钟") +
      "。具体名字在共同足迹里，我只知道累计时间。" };
  }
  if (/你.*(在看|看到|看过|发现|找到|分享|在忙|最近|兴趣)/.test(text)) {
    const found = state.finds.at(-1);
    if (found) return { text: "最近让我停下来看的是这条。", topic: found.topic, video: found };
    return { text: "我还没找到可以分享的片子。最近我对" + rankInterests(state, page, null, now)[0].name + "有点好奇。" };
  }
  if (/你好|在吗|嗨|^hi\b|^hello\b/i.test(text)) return { text: "在呀。今天有没有一件小事，想让我也知道？" };
  if (topic) return { topic, text: TOPICS[topic].question };
  if (/辛苦|好累|好烦|不顺|搞不定|卡住/.test(text)) return { text: "先陪你歇一小会儿。要是想说，我就听着。" };
  if (/想看|找.*视频|去看看|刷视频/.test(text)) return { text: "可以在右上角让我出去逛逛。我只去你允许的网站。" };
  const last = state.messages.findLast((m) => m.topic);
  return { text: last ? "我怕把你说的和" + TOPICS[last.topic].label + "硬连在一起。你最想让我懂的是哪一部分？"
    : "我还没太听懂。你想让我先了解哪一件事？" };
}
