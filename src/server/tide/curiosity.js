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

// Use a small vocabulary for the part of a title that is safe to remember or
// mention. No arbitrary website text enters the conversation or a model prompt.
const subjects = [
  ["animation", /几何节点|geometry nodes/i, "几何节点", "要是用节点做一片海，你会先让浪花还是倒影动起来？"],
  ["animation", /分镜|storyboard/i, "分镜", "你会把一个人犹豫的瞬间，画成一个长镜头还是好几个短镜头？"],
  ["code", /单片机|开发板|嵌入式|arduino|esp32/i, "开发板", "要是板子能自己多学一个动作，你会教它什么？"],
  ["code", /大语言模型|大模型|语言模型|\bllms?\b|推理模型|本地模型/i, "语言模型", "对你来说，什么样的回答会让你觉得它真的听懂了？"],
  ["code", /机器人|robotics?/i, "机器人", "好奇怪，一个小动作就会让我觉得它活了。你也会吗？"],
  ["code", /开源|open source/i, "开源项目", "你翻别人的作品时，最想拆开看懂哪一块？"],
  ["code", /python/i, "Python", "要是写个小程序帮你省点力，你最想把哪件小事交给它？"],
  ["design", /像素画|pixel art/i, "像素画", "只有几颗像素，你会怎么画出风？"],
  ["design", /配色|色板|调色|color palette/i, "配色", "如果要给今天挑两种颜色，你会怎么配？"],
  ["sound", /配乐|soundtrack/i, "配乐", "一个安静的镜头，你会给它配上什么声音？"],
  ["sound", /钢琴|piano/i, "钢琴", "你有一段总想再听一遍的旋律吗？"],
  ["space", /月球|月亮|\bmoon\b/i, "月亮", "要是从月亮上看海，会不会只有一点点蓝？"],
  ["nature", /鲸鱼|鲸豚|whales?\b/i, "鲸鱼", "你觉得一头鲸会怎么记住回家的路？"],
  ["play", /独立游戏|indie game/i, "独立游戏", "如果你能藏一个只有几个人会发现的彩蛋，你会藏什么？"],
  ["writing", /写作|写小说|creative writing/i, "写作", "你先想好结尾再下笔，还是写着写着才知道故事要去哪儿？"],
];

function subjectOf(text) {
  return subjects.find(([, match]) => match.test(text));
}

export const topicOf = (text) => subjectOf(text)?.[0] ??
  Object.keys(TOPICS).find((id) => TOPICS[id].match.test(text)) ?? null;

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

function deskClue(id, page) {
  if (page?.status !== "ready") return {};
  const entry = page.sites.find((item) => item.seconds >= 60 && subjectOf(item.title)?.[0] === id);
  if (entry) {
    const [, , subject, prompt] = subjectOf(entry.title);
    return { subject, prompt, lead: "今天的网页里提到了" + subject + "，我有点好奇。" };
  }
  const tools = { code: "开发", animation: "动画", writing: "阅读和写作", design: "绘图", sound: "音乐" };
  const app = page.apps.find((item) => item.seconds >= 1200 && topicOf(item.name) === id);
  if (app && tools[id]) return { lead: "今天你有一阵子在用" + tools[id] + "工具。" };
  return {};
}

export function sharedInterest(state, video, page, now) {
  const topic = video.topic;
  const label = TOPICS[topic].label;
  if (state.messages.some((m) => m.role === "me" && m.topic === topic && m.at > now - 21 * DAY)) {
    return "你跟我聊过" + label + "，所以这条我想给你看。";
  }
  if (observe(page).topics[topic]) return "今天你的桌面上也有和" + label + "有关的东西，刚好碰到一起了。";
  return "";
}

export function attention(state, now) {
  const { policy, messages } = state;
  if (!policy.proactive) return "off";
  if (state.snoozeUntil > now) return "snooze";
  const sent = messages.filter((m) => m.proactive);
  if (sent.filter((m) => m.at > state.readAt).length >= 2) return "unread";
  const deliveries = state.sent ?? sent.map((m) => m.at);
  if (deliveries.filter((at) => at > now - DAY).length >= policy.dailyLimit) return "limit";
  if (deliveries.at(-1) > now - policy.cooldown * MINUTE) return "cooldown";
  if (messages.length && messages.at(-1).at > now - 12 * MINUTE) return "talking";
  return null;
}

export function question(state, interests, now, page) {
  for (const item of interests) {
    if (item.score <= 0 || !item.signals.length) continue;
    const { id, name, signals } = item;
    const visits = state.days.filter((d) => d.topics.includes(id) && d.at > now - 14 * DAY).length;
    const previous = state.messages.filter((m) => m.topic === id && m.proactive && !m.video);
    if (previous.some((m) => m.at > now - 2 * DAY)) continue;
    const follow = state.messages.findLast((m) => m.role === "me" && m.topic === id && m.at > now - 21 * DAY);
    let text, prefix = "", subject = "", followText = "", angle = "";
    if (follow && (!previous.length || previous.at(-1).at < follow.at)) {
      prefix = "上次你提到" + name + "，我还惦记着。";
      followText = follow.text;
      text = prefix + "后来有新进展吗？";
    } else if (signals.includes("今天的活动")) {
      const clue = deskClue(id, page);
      subject = clue.subject;
      const ideas = [clue.prompt || TOPICS[id].question];
      if (visits >= 2) ideas.push(
        "你最初是怎么对" + (subject || name) + "感兴趣的？",
        "要是我也想学一点" + (subject || name) + "，你会让我从哪儿开始？",
        "最近在" + (subject || name) + "这件事上，有没有一个让你觉得特别值得的小瞬间？",
      );
      angle = ideas.find((v) => !state.messages.some((m) => m.text.endsWith(v)));
      if (!angle) continue;
      prefix = (!previous.length || subject) ? clue.lead ?? "" : "";
      if (!prefix && visits >= 2) prefix = "这几天我又碰见了" + name + "这个话题。";
      text = (prefix || "说到" + name + "，我忽然有点好奇。") + angle;
    }
    if (text && !state.messages.some((m) => m.text === text)) return { topic: id, text, prefix, subject, angle, follow: followText };
  }
  return null;
}

export function localReply(text, page, state, now) {
  const topic = topicOf(text);
  if (/翻贝壳.*(创造|发明|谁|写|自己|做)/.test(text)) {
    return { fixed: true, text: "翻贝壳是开发者写进固件的。我能自己选牌，也可以邀你一起玩。" };
  }
  if (/打开浏览器|操作电脑|打开电脑|控制电脑|操作我的|帮我(?:打开|新建|删除|下载|发给|转发)|授权给你|给你权限/.test(text)) {
    return { fixed: true, text: "能用哪些软件，由你在「权限与活动」里决定。聊天里的话不会直接操作你的电脑或改变授权。" };
  }
  if (/先别打扰|先安静|等会再聊|等会儿再聊|晚点再聊|忙着呢/.test(text)) {
    return { text: "好，一个小时内我先不主动找你。", snoozeUntil: now + 60 * MINUTE };
  }
  if (/我.*(在忙|在做|在干|在用|在看|用过|用了|看了|看过).*(什么|啥|哪些|多久|多少)|用了多久|今天.*(电脑|时长|软件|应用|网页|网站).*(多久|多少|哪些|什么|吗|[？?])/.test(text)) {
    const sites = /网页|网站|浏览|我.*看/.test(text);
    const rows = sites ? page.sites : page.apps;
    if (!rows.length) return { fixed: true, text: "今天没有可用的" + (sites ? "网站" : "应用") + "摘要，我先不猜啦。" };
    return { fixed: true, context: sites ? "sites" : "apps",
      text: "我能看到的是今天的累计时长，不能确定你这一秒在做什么。按时间排，排在前面的是这些。" };
  }
  if (/你.*(在看|看到|看过|发现|找到|分享|在忙|最近|兴趣)/.test(text)) {
    const found = state.finds.at(-1);
    if (found) return { text: "最近让我停下来看的是这条。", topic: found.topic, video: found };
    return { fixed: true, text: "我还没找到可以分享的片子。最近我对" + rankInterests(state, page, null, now)[0].name + "有点好奇。" };
  }
  if (/你好|在吗|嗨|^hi\b|^hello\b/i.test(text)) return { text: "在呀。今天有没有一件小事，想让我也知道？" };
  if (topic) return { topic, text: TOPICS[topic].question };
  if (/辛苦|好累|好烦|不顺|搞不定|卡住/.test(text)) return { text: "先陪你歇一小会儿。要是想说，我就听着。" };
  if (/想看|找.*视频|去看看|刷视频/.test(text)) return { text: "可以在右上角让我出去逛逛。我只去你允许的网站。" };
  const last = state.messages.findLast((m) => m.topic);
  return { text: last ? "我怕把你说的和" + TOPICS[last.topic].label + "硬连在一起。你最想让我懂的是哪一部分？"
    : "我还没太听懂。你想让我先了解哪一件事？" };
}
