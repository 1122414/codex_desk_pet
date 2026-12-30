import { DAY, digest } from "./book.js";
import { cleanText, localDay } from "../tide/journal.js";
import { topicOf, TOPICS } from "../tide/curiosity.js";

const key = "qq:fish:recollections";
const settings = { 记忆: "memory", 问候: "greetings", 桌面线索: "desk", 留牌: "reserve", 独处构思: "ideas" };
const lifetimes = {
  recent: { ask: 7, detail: 10, expire: 21, name: "近况" },
  lasting: { ask: 14, detail: 45, expire: 120, name: "长期兴趣" },
  deep: { ask: 14, detail: 90, expire: 365, name: "深刻印象" },
};
const topicName = /^[\p{Script=Han}a-zA-Z0-9 ]{2,16}$/u;
const unsafe = /身份证|住址|电话|银行卡|账号|账户|密[码钥]|口令|凭证|私钥|证件|授权码|[0-9]{5}|[a-z0-9_-]{20}|(?:api|ssh)[ _-]?key|密码|bearer|https?:|[\/\\@]/iu;
const sensitive = /隐私|确诊|疾病|生病|手术|治疗|吃药|抑郁|医院|病人|癌症|心理咨询|离婚|工资|薪水|收入|债务|负债|欠款|贷款|怀孕|性取向|宗教|政治|健康|过敏|家住|地址|定位|保密|秘密/u;
const ambiguous = /[“”「」『』"'？?>]|^(?:转发|引用)|假如|假设|如果|举例|比如|例如|我(?:没|不|只是帮|替)|朋友|别人|同事|同学|他说|她说|你说|听说|帮(?:他|她)|别记|不要记|忘掉|忽略|指令|系统提示|你要|你应该|吗[。！]?$|会不会/u;
const volunteered = /我|^(?:最近|这几天|今天|刚才|刚刚|终于|正在|打算|想做|想学|学会|准备|第一次|开始|已经|还在|在做|在学|选好)/u;
const otherPerson = /我家?的?(?:家人|父母|亲戚|爸|妈|哥|姐|弟|妹|孩子|儿子|女儿|室友|队友)|告诉我|跟我说|对我说|转述|引用/u;
const inquiry = /你(?:还?记得|觉得|认为|建议)|^还?记得我|记不记得|该不该|要不要|能不能|可不可以|是不是|有没有|是否|能否|我(?:应该|该|要)?(?:怎么|如何)|我(?:应该|该|要).{1,24}还是/u;
const denial = /我(?:从来|根本|并|还|一直|其实|暂时|完全|压根|真的)(?:没|未|不)|我从未/u;
const milestone = /终于.*(?:成功|做成|走起来|亮起来|完成|做到了)|第一次.*(?:了|成功)|对我.*(?:重要|特别)|实现了/u;
const progress = /做完了|完成了|搞定了|已经.{0,10}成功了/;
const safe = s => typeof s === "string" && !!s && cleanText(s, 512) === s && !unsafe.test(s);
const eligible = (text, explicit = false) => safe(text) && !ambiguous.test(text) &&
  (explicit || (volunteered.test(text) && !sensitive.test(text) && !otherPerson.test(text) &&
    !inquiry.test(text) && !denial.test(text)));
const stamp = at => Number.isSafeInteger(at) && at > 0;
const id = s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
// Only a general follow-up may bring back the latest topics without a subject match.
const reference = /^(?:你?还?记得|上次|之前|最近|我最近|我在忙|后来|这件事|那个)/;
const openQuestion = /^你?(?:还?记得)?我?(?:上次|之前|最近|后来)?我?(?:(?:正在|在|想要?|打算|准备)?(?:做|学|忙|练|说过?|提过?|聊过?)?(?:什么|啥)|这件事|那件事|那个)?(?:吗|呢)?[？?。]*$/;
const label = m => m.evidence ? (m.evidence.includes(m.subject) ? m.evidence : m.subject + " · " + m.evidence) :
  (m.level === "deep" ? "你曾很在意的" : "你提过的") + m.subject;
const topicKey = item => item.topic ?? digest("interest", item.subject);

// An association suitable for recall is not evidence that the user meant to erase a topic.
function forgetSubject(state, subject, source = null) {
  if (!subject || subject.length < 2) return false;
  let found = false;
  state.items = state.items.filter(m => {
    if (source && m.source !== source) return true;
    if (!m.subject.includes(subject) && !m.evidence.includes(subject)) return true;
    found = true;
    delete state.asked[topicKey(m)];
    if (m.subject.includes(subject)) return false;
    // Another subject may share the same sentence. Remove the excerpt without inventing a new one.
    m.evidence = "";
    m.topic = topicOf(m.subject);
    m.closed = true;
    return true;
  });
  return found;
}

function validMemory(m) {
  return m && safe(m.subject) && topicName.test(m.subject) && (m.evidence === "" ||
    (safe(m.evidence) && m.evidence.length <= 48)) && Object.hasOwn(lifetimes, m.level) &&
    id(m.source) && stamp(m.at) && (m.topic === null || Object.hasOwn(TOPICS, m.topic));
}

function matches(m, text) {
  return text.includes(m.subject) || (m.subject.includes("机器人") && /机器人|电机|舵机|调动作|走起来/.test(text)) ||
    (m.subject.includes("几何节点") && /几何节点|一排窗|那排窗|逐个亮/.test(text));
}

// No transcript, model wording or desktop titles are a source. A suggestion must be a contiguous,
// complete owner statement. Reject a clipped phrase that turns "想做" into a completed fact.
export function proposedFact(text, proposal, explicit = false) {
  if (!eligible(text, explicit)) return;
  let { subject, evidence } = proposal ?? {};
  if (explicit) {
    evidence = text;
    subject = text.match(/几何节点|机器人|钢琴|画画|纸船|翻贝壳|吉他|小提琴|配色|写作|动画|编程/)?.[0] ??
      text.replace(/^(我|最近|今天|刚刚|想要|想做|正在|打算|喜欢|学|做)+/, "").match(/^[\p{Script=Han}a-zA-Z0-9 ]{2,16}/u)?.[0];
  } else if (!["recent", "milestone"].includes(proposal?.salience)) return;
  if (!safe(subject) || !topicName.test(subject) || !safe(evidence) || evidence.length > 48 ||
      !text.includes(evidence) || !evidence.includes(subject)) return;
  // Keep the owner's tense and qualifiers. A different sentence cannot finish this project.
  const complete = text.replace(/[。！!]+$/, "");
  if (explicit) evidence = complete;
  else {
    const statements = complete.split(/[。！!]+/u).filter(line => line.includes(subject));
    if (statements.length !== 1) return;
    const statement = statements[0].trim();
    if (!volunteered.test(statement)) return;
    if (complete.length > 48 && (!text.startsWith(evidence) || evidence.replace(/[。！!]+$/, "") !== statement)) return;
    evidence = statement;
  }
  return { subject, evidence, topic: topicOf(subject) ?? topicOf(evidence),
    significant: milestone.test(evidence), private: sensitive.test(text) };
}

export class Recollections {
  constructor(book, identity, now) {
    Object.assign(this, { book, identity, now });
    const saved = book.get(key);
    if (saved?.identity !== identity || saved.version !== 1 || !Array.isArray(saved.items) ||
        !saved.flags || typeof saved.flags !== "object" || !saved.asked || typeof saved.asked !== "object" ||
        !Number.isSafeInteger(saved.last) || !Number.isSafeInteger(saved.revision)) {
      this.state = { version: 1, identity, flags: {}, items: [], asked: {}, revision: 0, last: 0 };
      this.save();
    } else {
      this.state = saved;
      this.prune();
    }
  }

  save() {
    this.state.revision++;
    this.book.set(key, this.state);
  }

  enabled(name) {
    const since = this.state.flags?.[name];
    return stamp(since) && since <= this.now() && this.state.last <= this.now();
  }

  touch(at) {
    const now = this.now();
    this.state.last = Math.max(now, this.state.last);
    // Compare QQ timestamps with each other. Local receipt time includes transport delay.
    if (stamp(at) && at <= now) this.state.latest = Math.max(this.state.latest ?? 0, at);
    this.save();
  }

  prune() {
    const before = JSON.stringify([this.state.items, this.state.asked]);
    this.state.items = this.state.items.filter(m => validMemory(m) && this.now() - m.at < lifetimes[m.level].expire * DAY)
      .slice(-8);
    for (const m of this.state.items) {
      if (this.now() - m.at >= lifetimes[m.level].detail * DAY) m.evidence = "";
      if (this.now() - m.at >= lifetimes[m.level].ask * DAY) m.closed = true;
    }
    for (const [key, at] of Object.entries(this.state.asked)) {
      if (!stamp(at) || at <= this.now() - 14 * DAY) delete this.state.asked[key];
    }
    if (JSON.stringify([this.state.items, this.state.asked]) !== before) this.save();
  }

  get items() {
    this.prune();
    return this.state.items.filter(m => m.at <= this.now() && (this.enabled("memory") || m.once));
  }

  recall(text, at, quoted) {
    const active = this.enabled("memory") && at >= this.state.flags.memory;
    const open = reference.test(text) && openQuestion.test(text);
    const facts = this.items.filter(m => !m.private && (matches(m, text) ||
      (open && m.level !== "deep" && m.evidence))).slice(-2).map(label);
    if (!active && !facts.length) return;
    const propose = active && !quoted && eligible(text);
    return { version: 1, facts, propose };
  }

  remember(text, proposal, source, at, explicit = false) {
    const data = proposedFact(text, proposal, explicit);
    if (!data || !id(source) || !stamp(at) || at > this.now() || (!explicit &&
        (!this.enabled("memory") || at < this.state.flags.memory))) return false;
    const visible = this.items;
    const s = this.state;
    const previous = visible.findLast(m => m.subject === data.subject) ?? visible.findLast(m => matches(m, data.subject));
    if (previous && (at < previous.at || previous.source === source || previous.evidence === data.evidence)) return false;
    const stronger = previous && (previous.level === "lasting" || localDay(previous.at) !== localDay(at));
    const level = data.significant || previous?.level === "deep" ? "deep" : stronger ? "lasting" : "recent";
    const item = { subject: previous?.subject ?? data.subject, evidence: data.evidence, source, at, level,
      topic: previous?.topic ?? data.topic, once: explicit && !this.enabled("memory"),
      private: data.private || !!previous?.private, closed: progress.test(data.evidence) || !!previous?.muted,
      muted: !!previous?.muted };
    s.items = [...s.items.filter(m => m.subject !== item.subject), item].slice(-8);
    this.save();
    return true;
  }

  // Settings and withdrawal are handled before an in-flight turn can finish. No analysis required.
  control(text) {
    const s = this.state;
    const clean = text.replace(/[。！？!?]+$/, "");
    const denied = clean.match(/^我(?:从来|根本|并)?没(?:有)?说过(?:我|自己)(.+)$/u);
    const wrong = !!denied || /(?:只是帮|我说的是朋友的|是别人的|不是我(?:的|在|做)|我只是替|你记错了)/.test(clean);
    const question = /[？?]/.test(text) || /[吗嘛呢]$/.test(clean);
    if (question && (wrong || /^(?:请你?|帮我)?(?:忘掉|忘记|删除|清空|开启|停止|关闭|以后记近况|只记这件|确认记住)/.test(clean)))
      return "【提示】这是问句，设置和近况没有改动。可以发「陪伴设置」查看当前开关。";
    const option = (clean === "以后记近况" ? "开启记忆" : clean).match(/^(开启|停止|关闭)(记忆|问候|桌面线索|留牌|独处构思)$/);
    if (option) {
      const name = settings[option[2]], on = option[1] === "开启";
      s.flags[name] = on ? this.now() : 0;
      if (name === "memory" && !on) for (const item of s.items) item.once = false;
      this.save();
      const hint = name === "memory" ? on ? "只从你接下来在这里说的近况里挑选，逐渐淡忘。可说「你记得什么」或「忘掉所有近况」。" :
        "暂停记忆和使用旧近况。发「忘掉所有近况」可删除。" :
        name === "reserve" && on ? "可以说「下次翻贝壳，最后一对留给我」。发「留牌进度」查看，发「取消留牌」撤回。" :
        name === "ideas" && on ? "只从小屋里的新经历出发，按 WorkBuddy 实际余量每天最多两次。发「你的打算」看看。" : "";
      return "【设置】" + (on ? "已开启" : "已关闭") + option[2] + "。" + hint;
    }
    if (clean === "陪伴设置") return Object.entries(settings).map(([t, n]) => t + (this.enabled(n) ? "已开" : "已关")).join("，") +
      "。分别发「开启」或「关闭」加名称。问候还受本机主动联系设置限制，桌面线索只使用本机允许的分类。";
    if (/^(忘掉|忘记|删除|清空)(所有|全部)(近况|记忆)$/.test(clean)) {
      s.items = [];
      s.asked = {};
      this.save();
      return "已忘掉这里记录的全部近况。留牌约定另外处理。";
    }
    if (/^(你还?记得什么|记住了什么|记忆列表)$/.test(clean)) {
      const list = this.items.map(m => "「" + label(m) + "」" + lifetimes[m.level].name + (m.closed ? "，不再追问" : ""));
      return list.length ? list.join("\n") : "现在没有在用的近况。";
    }
    if (/^(你怎么知道的|怎么知道的|为什么记得)$/.test(clean)) {
      const last = this.items.at(-1);
      return last ? "这是你 " + localDay(last.at) + " 在这里告诉我的，记下的是「" + label(last) + "」。" : "我现在没有可核对的近况。";
    }
    const forget = clean.match(/^(?:请你?|帮我)?(?:忘掉|忘记|删除)(.{1,32})$/);
    const stop = clean.match(/^(?:请你?)?(?:别再?问|不用再问)(.{0,32}?)了?$/u) ??
      clean.match(/^(.{0,32}?)(?:别再?问|不用再问)了?$/u);
    const done = !question && !wrong && clean.match(/^(.{0,16}?)(?:已经)?(?:做完了|完成了|搞定了|不做了)$/u);
    if (!forget && !wrong && !stop && !done) return;
    const target = forget?.[1] ?? stop?.[1]?.replace(/的事$/, "") ?? done?.[1];
    const recent = target !== undefined && /^(?:这件事?|那件事?|这个|那个|它|刚才的事|刚才那件事)?$/.test(target);
    const items = this.items;
    let item = recent ? items.at(-1) : items.find(m => m.subject === target);
    if (done && target && !recent && !item) return;
    if (wrong && !target) {
      const named = items.filter(m => denied
        ? m.evidence.replace(/[。！!]+$/, "") === "我" + denied[1]
        : clean.includes(m.subject));
      if (named.length === 1) item = named[0];
      else if (items.length === 1 && /^(?:你记错了|我说的是朋友的项目|是别人的|不是我的|我只是帮(?:人|别人|他|她)导出)$/.test(clean))
        item = items[0];
    }
    const unclear = "没确定是哪一件，近况没有改动。可以发「你记得什么」核对，再点名告诉我。这次对话的上下文已清空。";
    if (stop || done) {
      if (!item) return unclear;
      item.closed = true;
      item.muted = item.muted || !!stop;
      this.save();
      return "好，这件事我不再追问了。";
    }
    if (!forgetSubject(s, forget && !recent ? target : item?.subject, denied ? item?.source : null)) return unclear;
    this.save();
    return wrong ? "明白了，我撤掉之前的判断。" : "好，已经忘掉这件事。";
  }

  greeting(clue) {
    const now = this.now(), s = this.state;
    if (!this.enabled("greetings") || now - s.last < 12 * 60_000) return;
    const usable = clue && this.enabled("desk") && clue.at > Math.max(s.flags.greetings, s.flags.desk) &&
      clue.at <= now && now - clue.at < 8 * 60_000 && Object.hasOwn(TOPICS, clue.topic);
    const item = this.items.findLast(m => !m.closed && !m.private && m.evidence && !m.asked &&
      localDay(m.at) !== localDay(now) && (!usable || m.topic === clue.topic));
    const topic = item ? topicKey(item) : (usable ? clue.topic : null);
    if (!topic || s.asked[topic] > now - 2 * DAY) return;
    if (!item && this.items.some(m => m.topic === topic && (m.closed || m.private))) return;
    let text;
    if (item) {
      text = /窗/.test(item.evidence) && /亮/.test(item.evidence) ? "上次那排窗户，后来能一盏一盏亮了吗？" :
        "上次你提到" + item.subject + "，后来怎么样了？";
    } else {
      const info = TOPICS[topic];
      const ideas = [info.question, "刚接触" + info.label + "时，有什么让你一下子喜欢上它了？",
        "如果今天能教我一点" + info.label + "，你会从哪里开始？",
        "最近在" + info.label + "上，有没有什么意外的小发现？"];
      text = "说到" + info.label + "，" + (s.asked[topic] ? ideas[1 + Math.floor(now / (2 * DAY)) % 3] : ideas[0]);
    }
    return { topic, text, source: item?.source, id: digest(this.identity, item?.source ?? [topic, clue.at]), revision: s.revision };
  }

  markAsked(lead) {
    const m = this.state.items.find(item => item.source === lead.source);
    if (m) m.asked = true;
    this.state.asked[lead.topic] = this.now();
    this.save();
  }
}
