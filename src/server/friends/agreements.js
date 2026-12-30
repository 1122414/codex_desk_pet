import { DAY, digest } from "./book.js";
import { asleep } from "./board-life.js";

const slot = "qq:fish:last-pair";
const uncertain = "【状态】还没有核实小屋的存档。可以发「留牌进度」查原约定，我不会自动再留一次。";
const queued = "【状态】已记下取消请求。等小屋清醒并核对原局后再取消，现在还没确认。";
const absent = "【状态】这里没有能核对的留牌约定。";
const occupied = "【状态】小屋还有一局约定。先在小屋的相框里看一看吧。";
const pending = state => state >= 1 && state <= 3;
const active = record => record && (!record.state || pending(record.state));
const capabilities = s => s?.lifeApi === 1 && Number.isInteger(s.lifeRevision) && Number.isInteger(s.lifeAgreement) &&
  s.lifeCanSave === true && s.lifeCommitted > 0 && s.lifeStoreError === 0;

export function agreementIntent(input) {
  const text = input.replace(/[\s，,。！!？?]/gu, "");
  const question = /[？?]/.test(input);
  if (question && text === "留牌") return "help";
  if (/^(?:取消留牌|不用等我了?|别等我了?|不用留了?|不用给我留了?|最后一对你自己翻吧?|不留牌了)$/.test(text))
    return question ? "help" : "release";
  if (/^(?:留牌进度|留好了吗|留牌了吗|最后一对(?:还在吗|留好了吗|还有吗)|你给我留牌了吗)$/.test(text)) return "query";
  if (/^(?:请|帮我)?(?:下次|下一局)?(?:翻贝壳时?)?(?:把)?(?:最后一对(?:贝壳)?留给我|给我留(?:下)?最后一对(?:贝壳)?|留牌)(?:吧|好吗|可以吗)?$/.test(text))
    return "reserve";
  if (/留牌|最后(?:的)?一对|留.{0,8}贝壳|贝壳.{0,8}留/.test(text)) return "help";
}

function describe(record) {
  if (!record || record.state === -1) return absent;
  if (record.cancel && active(record)) return record.cancel === "sent" ?
    "【状态】已经发出取消请求，尚未确认，之后只核对原局。" : queued;
  if (!record.state) return uncertain;
  if (record.state === 4) return "你翻出了最后一对，这局已经一起收好啦。";
  if (record.state === 5) return "已经取消留牌了，剩下的我自己来就好。";
  if (record.state === 6) return "这次约定已经到期，剩下的牌我可以自己翻啦。";
  const end = new Date(record.until * 1000).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  return ["", "好，下一局要是开了，最后一对留给你。", "新的一局已经开始，最后一对会留给你。",
    "最后两张已经留好啦。点小屋里的贝壳相框就能接着翻。"][record.state] + "留到 " + end + "。";
}

// One owner, one physical board, one event. Persist intent first. Only the board
// can attest a saved revision; a missing acknowledgement is never a write retry.
export class Agreements {
  #working = false;

  constructor({ book, hub, body, owner, now }) {
    Object.assign(this, { book, hub, body, owner, now });
  }

  #get(owner) {
    if (!owner || owner !== this.owner()) return null;
    const r = this.book.get(slot);
    if (!r || r.owner !== owner.identity || !/^[a-f0-9]{64}$/.test(r.board) || !/^[a-f0-9]{32}$/.test(r.event) ||
        !Number.isSafeInteger(r.revision) || r.revision < 1 || r.revision > 0xffffffff ||
        !Number.isSafeInteger(r.at) || r.at <= 0 || !Number.isInteger(r.state) || r.state < -1 || r.state > 6 ||
        !["", "queued", "sent"].includes(r.cancel)) return null;
    return r;
  }

  async handle({ op, id, owner, at, signal }) {
    if (op === "help") return "发「开启留牌」后，可以说「下次翻贝壳，最后一对留给我」。也可以发「留牌进度」或「取消留牌」。";
    let record = this.#get(owner);
    if (op === "release") {
      if (!active(record)) return describe(record);
      if (!record.cancel) {
        record.cancel = "queued";
        this.book.set(slot, record);
      }
    }
    if (op === "reserve" && (!owner.enabled("reserve") || at < owner.state.flags.reserve || at > this.now()))
      return "【设置】还没约好。请先发「开启留牌」，再发一次新的约定。";
    if (op !== "reserve" && !active(record)) return describe(record);
    if (this.#working) return record?.cancel ? describe(record) : uncertain;
    const sample = await this.body.read(true);
    if (signal.aborted || owner !== this.owner()) return;
    record = this.#get(owner);
    const status = sample?.status;
    const awake = sample && !asleep(status);
    if (!awake || !capabilities(status)) {
      if (record?.cancel && active(record)) return describe(record);
      if (!awake) return "【状态】" + (sample ? "大肥鱼正在休息" : "暂时连不上小屋") + "，这次没有确认约定。";
      return status.lifeApi !== 1 ? "【状态】现在的小屋还不能留牌。" : "【状态】暂时不能核实存档，这次没有确认约定。";
    }
    if (this.#working) return uncertain;
    if (active(record) && (op !== "reserve" || this.now() - record.at <= 2 * DAY)) {
      if (record.board !== digest(sample.device)) return "【状态】连上的不是原来的小屋，原约定没有改动。";
      return this.#inspect(owner, record, sample);
    }
    if (op !== "reserve") return absent;
    if (pending(status.lifeAgreement)) return occupied;
    if (!owner.enabled("reserve") || at < owner.state.flags.reserve || status.lifeRevision === 0xffffffff) return uncertain;
    const event = digest("last-pair", owner.identity, sample.device, id).slice(0, 32);
    record = { owner: owner.identity, board: digest(sample.device), event, revision: status.lifeRevision + 1,
      at: this.now(), state: 0, cancel: "" };
    this.book.set(slot, record);
    this.#working = true;
    try {
      const result = await this.hub.lifeAction(sample.device, "reserve",
        { event, expected: status.lifeRevision, at: Math.floor(record.at / 1000) }).catch(() => null);
      const latest = this.#get(owner);
      if (signal.aborted || latest?.event !== event || latest.cancel || !owner.enabled("reserve") ||
          this.body.presence.state !== "awake" || !result?.saved || !result.matched || result.event !== event || result.revision !== record.revision ||
          result.generation <= status.lifeCommitted || result.state !== 1 ||
          !(result.until * 1000 > this.now() && result.until * 1000 <= record.at + 2 * DAY)) return uncertain;
      return this.#save(record, result);
    } finally { this.#working = false; }
  }

  #save(record, result) {
    record.state = result.state;
    record.until = result.until;
    if (!pending(record.state)) record.cancel = "";
    this.book.set(slot, record);
    return describe(record);
  }

  async #inspect(owner, record, sample) {
    this.#working = true;
    const { event, revision } = record;
    try {
      const result = await this.hub.lifeAction(sample.device, "query", { event }).catch(() => null);
      const current = this.#get(owner);
      if (current?.event !== event || !result || this.body.presence.state !== "awake" || result.generation < sample.status.lifeCommitted) return uncertain;
      if (!result.matched || result.event !== event || result.revision !== revision) {
        if (result.matched === false && result.revision !== revision) return this.#save(current, { state: -1 });
        return uncertain;
      }
      if (!pending(result.state)) return this.#save(current, result);
      if (result.until * 1000 <= this.now() || result.until * 1000 > current.at + 2 * DAY ||
          this.now() < current.at || this.body.presence.state !== "awake") return uncertain;
      if (current.cancel !== "queued") return this.#save(current, result);
      current.cancel = "sent";
      this.#save(current, result);
      const reply = await this.hub.lifeAction(sample.device, "release", {
        event, expected: revision, at: Math.floor(this.now() / 1000),
      }).catch(() => null);
      if (this.#get(owner)?.event !== event || !reply?.saved || !reply.matched || reply.event !== event ||
          reply.state !== 5 || reply.revision !== revision || reply.generation <= result.generation) return describe(current);
      return this.#save(current, reply);
    } finally { this.#working = false; }
  }

  async reconcile(sample) {
    const owner = this.owner();
    const record = this.#get(owner);
    if (this.#working || !active(record) || (record.state && !record.cancel) ||
        !sample || asleep(sample.status) || !capabilities(sample.status) ||
        this.now() < record.at || this.now() - record.at > 2 * DAY || digest(sample.device) !== record.board) return;
    await this.#inspect(owner, record, sample);
  }
}
