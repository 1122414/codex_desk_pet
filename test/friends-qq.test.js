import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync, unlinkSync, chmodSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Book, DAY } from "../src/server/friends/book.js";
import { account, bind } from "../src/server/friends/private-files.js";
import { QQChannel, imageFor } from "../src/server/friends/qq.js";
import { onboard } from "../src/server/friends/onboard.js";

const fish = { appId: "100000", appSecret: "fake-local-only", owner: "owner_test" };
const buddy = { ...fish, appId: "200000", owner: "owner_other" };
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "friends-qq-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Tencent QR handshake pins scanner identity, authenticates the credential and rejects expiry", async () => {
  for (const mode of ["complete", "corrupt", "expired", "missing-owner"]) {
    let key, pending = true;
    const call = async (route, body) => {
      if (route === "create_bind_task") {
        key = Buffer.from(body.key, "base64");
        return { task_id: "one+time=" };
      }
      assert.equal(route, "poll_bind_result");
      assert.equal(body.task_id, "one+time=");
      if (pending) { pending = false; return { status: 1 }; }
      if (mode === "expired") return { status: 3 };
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const b = Buffer.concat([iv, cipher.update(fish.appSecret), cipher.final(), cipher.getAuthTag()]);
      if (mode === "corrupt") b[2] ^= 1;
      return { status: 2, bot_appid: Number(fish.appId), bot_encrypt_secret: b.toString("base64"),
        user_openid: mode === "missing-owner" ? "" : fish.owner };
    };
    const operation = onboard((url) => {
      assert.equal(new URL(url).hostname, "q.qq.com");
      assert.equal(new URL(url).searchParams.get("task_id"), "one+time=");
      assert.ok(!url.includes(key.toString("base64")));
    }, { call, pause: async () => {} });
    if (mode === "complete") assert.deepEqual(await operation, fish);
    else await assert.rejects(operation);
  }
});

test("QQ binding is private, exclusive and refuses weak permissions", (t) => {
  const dir = temporary(t);
  bind(dir, "fish", fish);
  assert.throws(() => bind(dir, "buddy", fish));
  assert.throws(() => bind(dir, "fish", buddy));
  assert.deepEqual(readdirSync(dir), ["fish.qq"]);
  const file = join(dir, "fish.qq");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(account(dir, "fish"), fish);
  chmodSync(file, 0o644);
  assert.throws(() => account(dir, "fish"));
});

function fixture(t, reply, dir = temporary(t)) {
  if (!account(dir, "fish")) bind(dir, "fish", fish);
  if (!account(dir, "buddy")) bind(dir, "buddy", buddy);
  const book = new Book(dir);
  const bots = new Map(), sent = [];
  let now = 1_812_345_678_000;
  const qq = new QQChannel({ dir, book, reply, now: () => now, bot: ({ appId }) => {
    const h = {};
    bots.set(appId, h);
    return {
      on: (event, fn) => { h[event] = fn; },
      start: async () => { h.ready(); }, stop: () => { h.stopped = true; },
      sendText: async (target, text) => {
        sent.push({ appId, target, text });
        if (h.ambiguous) throw Error("lost acknowledgement");
      },
      sendImage: async (target, { buffer }, { content }) => { sent.push({ appId, target, buffer, content }); },
    };
  } });
  qq.refresh();
  function msg(id, text, who = fish, extra = {}) {
    return bots.get(who.appId).message({}, { messageId: id, content: text, kind: "c2c", senderId: who.owner,
      timestamp: new Date(now).toISOString(), replyTarget: { scope: "c2c", targetId: who.owner, msgId: id }, ...extra });
  }
  let closed = false;
  function close() { if (!closed) { closed = true; qq.close(); book.close(); } }
  t.after(close);
  return { msg, dir, bots, sent, qq, close, advance: (ms) => { now += ms; } };
}

test("QQ accepts only fresh owner messages and separates two C2C histories, including after restart", async (t) => {
  const log = [];
  const reply = async (input) => { log.push(input); return { text: "好" }; };
  const f = fixture(t, reply);
  for (const extra of [{ kind: "group" }, { senderId: "unknown" }, { senderId: fish.appId },
    { replyTarget: { scope: "c2c", targetId: buddy.owner } }, { timestamp: "2020-01-01" }]) {
    await f.msg("a", "hello", fish, extra);
  }
  assert.equal(f.sent.length, 0);
  await Promise.all(Array.from({ length: 50 }, () => f.msg("a", "只和小鱼说")));
  await f.msg("a", "只和浊蒂说", buddy);
  await f.msg("c", "还记得吗");
  assert.equal(log.length, 3);
  assert.deepEqual(log[1].turns, []);
  assert.equal(log[2].turns[0].text, "只和小鱼说");
  assert.equal(f.sent[1].target.targetId, buddy.owner);
  assert.equal(f.sent[1].target.msgId, "a");
  f.close();
  const newer = fixture(t, reply, f.dir);
  await newer.msg("a", "重投");
  assert.equal(log.length, 3);
});

test("QQ stickers only come from the seven packaged PNGs and require zero inference", async (t) => {
  const f = fixture(t, async () => assert.fail());
  for (const name of ["鲸鱼", "小船", "委屈", "偷看", "比心", "晚安", "大笑"]) {
    await f.msg(name, "表情 " + name);
    const { buffer } = f.sent.at(-1);
    assert.equal(buffer.readUInt32BE(), 0x89504e47);
    assert.equal(buffer.readUInt32BE(16), 256);
  }
  assert.equal(imageFor("../../secret"), null);
  await f.msg("8", "表情 https://localhost/");
  assert.equal(f.sent.at(-1).buffer, undefined);
});

test("proactive delivery needs opt-in, consumes a rolling slot and never impersonates a reply", async (t) => {
  const f = fixture(t);
  assert.equal(await f.qq.share("fish", "a", "小船"), false);
  await f.msg("1", "开启分享");
  assert.equal(await f.qq.share("fish", "a", "小船"), true);
  assert.deepEqual(f.sent.at(-1).target, { scope: "c2c", targetId: fish.owner });
  assert.equal(await f.qq.share("buddy", "b", "小船"), false);
  assert.equal(await f.qq.share("fish", "b", "小船"), false);
  f.advance(DAY);
  await f.msg("2", "关闭分享");
  assert.equal(await f.qq.share("fish", "b", "小船"), false);
});

test("two unanswered shares pause just that QQ account across restarts until the owner replies", async (t) => {
  const f = fixture(t);
  await f.msg("opt-in", "开启分享");
  await f.msg("opt-in", "开启分享", buddy);
  assert.equal(await f.qq.share("fish", "a", "纸船"), true);
  f.advance(DAY);
  assert.equal(await f.qq.share("fish", "b", "星光"), true);
  f.close();
  const g = fixture(t, undefined, f.dir);
  g.advance(2 * DAY);
  assert.equal(g.qq.canShare("fish"), false);
  assert.equal(g.qq.canShare("buddy"), true);
  await g.msg("foreign", "打招呼", fish, { senderId: "unknown" });
  assert.equal(await g.qq.share("fish", "c", "海边"), false);
  await g.msg("reply", "帮助");
  assert.equal(await g.qq.share("fish", "c", "海边"), true);
  chmodSync(join(f.dir, "fish.qq"), 0o644);
  assert.equal(g.qq.canShare("fish"), false);
  assert.equal(g.qq.canShare("buddy"), true);
});

test("after the gateway's retry window only transient outages reconnect and a withdrawn role stays down", async t => {
  const dir = temporary(t);
  bind(dir, "fish", fish);
  bind(dir, "buddy", buddy);
  const book = new Book(dir);
  let now = 1_812_345_678_000;
  const starts = [];
  const qq = new QQChannel({ dir, book, now: () => now, reply: () => assert.fail(),
    bot: ({ appId }) => ({ on() {}, stop() {}, async start() {
      starts.push(appId);
      throw Object.assign(Error(), { code: appId === fish.appId ? "GATEWAY_RETRY_EXHAUSTED" : "GATEWAY_FATAL_CLOSE" });
    } }) });
  t.after(() => { qq.close(); book.close(); });
  qq.refresh();
  await Promise.resolve();
  now += 59_999;
  qq.refresh();
  assert.deepEqual(starts, [fish.appId, buddy.appId]);
  now++;
  for (let i = 0; i < 20; i++) qq.refresh();
  await Promise.resolve();
  now += 299_999;
  qq.refresh();
  unlinkSync(join(dir, "fish.qq"));
  now += DAY;
  qq.refresh();
  assert.deepEqual(starts, [fish.appId, buddy.appId, fish.appId]);
});

test("unlink during a pending reply drops the result and stops the gateway", async (t) => {
  const task = Promise.withResolvers();
  const f = fixture(t, () => task.promise);
  const pending = f.msg("q", "在吗");
  unlinkSync(join(f.dir, "fish.qq"));
  task.resolve({ text: "在呀" });
  await pending;
  f.qq.refresh();
  assert.equal(f.bots.get(fish.appId).stopped, true);
  assert.deepEqual(f.sent, []);
});

test("questions about QQ switches, deletion or a pending game are not commands", async t => {
  const f = fixture(t, async input => ({ text: "听到了", candidate: {
    subject: "钢琴", evidence: input.text, salience: "recent",
  } }));
  const actions = [];
  f.qq.agreements = { handle: async ({ op }) => { actions.push(op); return "已核对"; } };
  for (const label of ["记忆", "留牌", "问候", "独处构思", "桌面线索"]) {
    await f.msg(label, "开启" + label + "？");
    assert.match(f.sent.at(-1).text, /没有改动/);
  }
  assert.deepEqual(f.qq.owner.state.flags, {});
  await f.msg("on", "开启记忆！");
  await f.msg("topic", "我在练钢琴");
  await f.msg("reserve", "开启留牌");
  await f.msg("maybe", "关闭留牌?");
  assert.deepEqual(actions, []);
  assert.ok(f.qq.owner.enabled("reserve"));
  await f.msg("unsure", "忘掉钢琴吗？");
  await f.msg("all", "忘掉所有近况？");
  await f.msg("confirm", "钢琴不是我在学？");
  assert.equal(f.qq.owner.items.length, 1);
  await f.msg("forget", "忘掉刚才的事");
  assert.equal(f.qq.owner.items.length, 0);
  await f.msg("off", "关闭留牌。");
  assert.deepEqual(actions, ["release"]);
  assert.equal(f.qq.owner.enabled("reserve"), false);
});

for (const [kind, messages] of [
  ["someone else's activity", ["我姐姐在练钢琴", "最近我的室友在学钢琴", "妈妈告诉我她在学钢琴"]],
  ["an unpunctuated question", ["你觉得我该学钢琴还是吉他", "你还记得我想学钢琴", "我该不该开始学钢琴", "我该学钢琴还是吉他"]],
  ["a denial", ["我并没有开始学钢琴", "我从来没学过钢琴", "我还没学会钢琴"]],
]) {
  test("QQ cannot turn " + kind + " into a new personal milestone", async t => {
    const seen = [];
    const f = fixture(t, async input => {
      seen.push(input.recall);
      return { text: "听见了", candidate: { subject: "钢琴", evidence: input.text, salience: "milestone" } };
    });
    await f.msg("on", "开启记忆");
    await f.msg("plan", "我想学钢琴，但还没开始");
    assert.equal(seen[0].propose, true);
    const original = structuredClone(f.qq.owner.items);
    assert.equal(original[0].evidence, "我想学钢琴，但还没开始");
    assert.equal(original[0].level, "recent");
    f.advance(DAY);
    for (const message of messages) await f.msg(message, message);
    assert.deepEqual(seen.slice(1).map(r => r.propose), messages.map(() => false));
    assert.deepEqual(f.sent.slice(-messages.length).map(s => s.text), messages.map(() => "听见了"));
    assert.deepEqual(f.qq.owner.items, original);
    f.close();
    const reopened = fixture(t, async () => null, f.dir);
    reopened.advance(DAY);
    assert.deepEqual(reopened.qq.owner.items, original);
  });
}

test("a clipped prefix of a long QQ message cannot change what the owner bought", async t => {
  const rest = "今天刚刚收到快递，打开之后发现封面是深蓝色的，准备等到周末有空的时候再仔细看看里面的内容。今天的作业已经完成了。";
  const f = fixture(t, async () => ({ text: "听到了", candidate: {
    subject: "机器人", evidence: "我买了机器人", salience: "recent",
  } }));
  await f.msg("on", "开启记忆");
  await f.msg("clipped", "我买了机器人说明书。" + rest);
  assert.equal(f.sent.at(-1).text, "听到了");
  assert.deepEqual(f.qq.owner.items, []);
  await f.msg("whole", "我买了机器人。" + rest);
  assert.deepEqual(f.qq.owner.items.map(m => m.evidence), ["我买了机器人"]);
  assert.equal(f.qq.owner.items[0].closed, false);
});

test("only the owner's sentence about the proposed subject decides its progress", async t => {
  const f = fixture(t, async input => ({ text: "好", candidate: {
    subject: "机器人", evidence: input.text, salience: "recent",
  } }));
  await f.msg("on", "开启记忆");
  await f.msg("first", "我想做机器人。今天的作业完成了。");
  assert.equal(f.qq.owner.items[0].closed, false);
  assert.equal(f.qq.owner.items[0].evidence, "我想做机器人");
  await f.msg("second", "今天上了钢琴课。我终于让机器人走起来了！");
  assert.equal(f.qq.owner.items[0].evidence, "我终于让机器人走起来了");
  assert.equal(f.qq.owner.items[0].level, "deep");
});

test("an explicit denial of a prior statement cancels only its named QQ follow-up", async t => {
  const f = fixture(t, async input => ({ text: "明白", candidate: {
    subject: input.text.includes("机器人") ? "机器人" : "钢琴", evidence: input.text, salience: "recent",
  } }));
  await f.msg("on", "开启记忆");
  await f.msg("greet", "开启问候");
  await f.msg("robot", "我想做能弹钢琴的机器人");
  await f.msg("piano", "我在学钢琴");
  await f.msg("mismatch", "我从来没说过我已经学会钢琴");
  assert.match(f.sent.at(-1).text, /没有改动/);
  assert.equal(f.qq.owner.items.at(-1).evidence, "我在学钢琴");
  f.advance(DAY);
  const old = f.qq.greeting();
  assert.match(old.text, /钢琴/);
  await f.msg("correction", "我从来没说过我在学钢琴");
  assert.deepEqual(f.qq.owner.items.map(m => m.subject), ["机器人"]);
  assert.equal(f.qq.owner.items[0].evidence, "我想做能弹钢琴的机器人");
  assert.equal(await f.qq.greet(old), false);
  f.advance(DAY);
  assert.match(f.qq.greeting().text, /机器人/);
});

test("old statements, quoted grants and even a new scan of the same bot cannot transfer consent", async t => {
  const log = [];
  const reply = async input => {
    log.push(input);
    return {text:"在听",candidate:{subject:"机器人",evidence:input.text,salience:"milestone"}};
  };
  const f = fixture(t, reply);
  await f.msg("q", "开启记忆",fish,{ refMsgIdx: "old" });
  await f.msg("n", "我想做机器人");
  assert.equal(log.at(-1).recall, undefined);
  await f.msg("m", "开启记忆");
  await f.msg("delayed", "我刚买机器人",fish,{ timestamp:new Date(1812345677000).toISOString() });
  assert.equal(f.qq.owner.items.length,0);
  await f.msg("1", "我想做机器人");
  await f.msg("1", "我已经做好机器人");
  assert.equal(f.qq.owner.items[0].level,"recent");
  await f.msg("s", "开启分享");
  await f.msg("g", "开启问候");
  const old = f.qq.owner.identity;
  unlinkSync(join(f.dir,"fish.qq"));
  bind(f.dir,"fish",fish);
  f.qq.refresh();
  assert.notEqual(f.qq.owner.identity, old);
  assert.equal(f.qq.canShare("fish"), false);
  assert.deepEqual(f.qq.owner.items, []);
  assert.equal(f.qq.owner.enabled("greetings"), false);
  await f.msg("new", "机器人");
  assert.equal(log.at(-1).recall, undefined);
  assert.deepEqual(log.at(-1).turns, []);
});

test("natural decay stops asking first, fades details and finally removes an interest even across reopens", async t => {
  for (const [text,level,detail,expiry] of [["我想做机器人","recent",10,21],["我终于让机器人走起来了","deep",90,365]]) {
    const reply = async input => ({text:"在听",candidate:{subject:"机器人",evidence:input.text,salience:"recent"}});
    const f=fixture(t,reply);
    await f.msg("1","开启记忆");
    await f.msg("2","开启问候");
    await f.msg("3",text);
    f.advance(DAY);
    await f.msg("4",text);
    assert.equal(f.qq.owner.items[0].level,level);
    f.advance(DAY);
    assert.match(f.qq.greeting()?.text,/机器人/);
    f.advance((detail-2)*DAY);
    assert.equal(f.qq.greeting(),undefined);
    assert.equal(f.qq.owner.items[0].evidence,"");
    assert.doesNotMatch(JSON.stringify(f.qq.owner.items),/我想做|走起来/);
    f.close();
    const g=fixture(t,reply,f.dir);
    g.advance(expiry*DAY);
    assert.equal(g.qq.owner.items.length,0);
    g.advance(-DAY);
    assert.equal(g.qq.owner.items.length,0);
  }
});

test("revocation or a correction retires a prepared QQ question, and failed transport cannot replay", async t => {
  const f=fixture(t,async input=>({text:"听到了",candidate:{subject:"钢琴",evidence:input.text,salience:"recent"}}));
  await f.msg("1","开启记忆");
  await f.msg("2","开启问候");
  await f.msg("3","我在练钢琴");
  f.advance(DAY);
  const first=f.qq.greeting();
  await f.msg("4","关闭问候");
  assert.equal(await f.qq.greet(first),false);
  await f.msg("5","开启问候");
  f.advance(30*60_000);
  const next=f.qq.greeting();
  await f.msg("6","我只是帮别人导出");
  assert.equal(await f.qq.greet(next),false);
  assert.deepEqual(f.qq.owner.items,[]);
  await f.msg("7","我想学钢琴");
  f.advance(DAY);
  const third=f.qq.greeting();
  assert.ok(third);
  f.bots.get(fish.appId).ambiguous=true;
  await assert.rejects(f.qq.greet(third),/lost acknowledgement/);
  assert.equal(await f.qq.greet(third),false);
  f.advance(3*DAY);
  assert.equal(f.qq.greeting(),undefined);
});

test("a delayed opt-in or old owner statement cannot undo withdrawal or forgetting across restart", async t => {
  const reply = async input => ({ text: "听见啦", candidate: { subject: "钢琴", evidence: input.text, salience: "recent" } });
  const f = fixture(t, reply);
  const delayed = { timestamp: new Date(1_812_345_678_000).toISOString() };
  await f.msg("a", "开启记忆");
  await f.msg("b", "我在学钢琴");
  f.advance(3_000);
  await f.msg("c", "忘掉所有近况");
  await f.msg("d", "关闭独处构思");
  f.close();
  const g = fixture(t, reply, f.dir);
  g.advance(5_000);
  await g.msg("e", "开启独处构思", fish, delayed);
  assert.equal(g.qq.owner.enabled("ideas"), false);
  await g.msg("f", "只记这件：我刚买了钢琴", fish, delayed);
  await g.msg("g", "我在练钢琴", fish, delayed);
  assert.deepEqual(g.qq.owner.items, []);
  await g.msg("h", "开启独处构思");
  assert.equal(g.qq.owner.enabled("ideas"), true);
  await g.msg("i", "我在学钢琴");
  assert.equal(g.qq.owner.items.length, 1);
});
