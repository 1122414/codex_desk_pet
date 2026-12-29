// Optional joint acceptance. No physical serial access, QQ gateway, provider,
// real account files or user databases. The real peer socket is private to /tmp.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { Friendship } from "../src/server/friends/service.js";
import { bind } from "../src/server/friends/private-files.js";
import { Lobuddy } from "../src/server/friends/lobuddy.js";
import { lifePayload, lifeReceipt } from "../src/shared/life-actions.js";

const start = 1797296400, day = 86400;
const wish = { title: "乘着纸船去看极光", need: 2, aim: 2 };

export async function runJourney(executable) {
  const root = resolve(process.env.LOBUDDY_RUNTIME_ROOT ?? "../Lobuddy", "packages/service/dist");
  const load = name => import(pathToFileURL(join(root, name + ".js")).href);
  const { openDeskLink } = await load("companion/desk-link");
  const { Store } = await load("storage/database");
  const { LearningRepository } = await load("storage/learning");
  const { KnowledgeService } = await load("knowledge/service");
  const { runtimeSettings } = await load("config/settings");

  async function branch(outcome) {
    const folder = mkdtempSync("/tmp/desk-journey-");
    const dir = join(folder, "friends"), data = join(folder, "data"), workspace = join(folder, "workspace");
    const linkDir = join(data, "desk-link");
    const proc = spawn(executable, ["--journey"], { stdio: ["pipe","pipe","inherit"] });
    const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
    const exit = new Promise(resolve => proc.once("exit", resolve));
    const board = async input => {
      proc.stdin.write(JSON.stringify(input) + "\n");
      const line = await lines.next();
      assert.ok(!line.done, "native room must return a receipt");
      return JSON.parse(line.value);
    };
    let status, friends, link, store, connected = true, online = true, social = true;
    const now = () => status.epoch * 1000;
    const advance = async input => { status = await board(input); };
    let direct = 0, ideas = 0, remembered = false;
    const writes = [], sent = [], events = {};
    const bot = () => ({
      on(name, fn) { events[name] = fn; }, start: async () => events.ready(), stop() {},
      sendText: async (_, text) => sent.push(text),
    });
    const dm = async (content, messageId = randomUUID()) => {
      await events.message({}, {
        content, messageId, senderId:"fixture_owner", kind:"c2c", timestamp:new Date(now()).toISOString(),
        replyTarget:{ scope:"c2c", targetId:"fixture_owner", msgId:messageId },
      });
      return sent.at(-1);
    };
    const hub = {
      listDevices: () => connected ? [{ deviceId:"fixture-board", connected:true, transports:["usb"], compatibility:{compatible:true} }] : [],
      standaloneAgentCommand: async () => status,
      lifeAction: async (device, op, args) => {
        assert.equal(device, "fixture-board");
        const payload = lifePayload(op,args);
        assert.ok(payload);
        const result = await board({ ...payload, command:"life." + op, commandId:randomUUID() });
        await advance({});
        if (op !== "query") writes.push(op);
        if (op === "reserve" && outcome === "lost") throw Error("receipt dropped");
        return lifeReceipt(op,payload,result);
      },
    };
    const startMac = async create => {
      store = new Store(join(data,"lobuddy.db"),{create});
      const knowledge = new KnowledgeService(store, () => runtimeSettings({ data, workspace, logs:join(folder,"logs") }));
      const repo = new LearningRepository(store);
      link = await openDeskLink(data, {
        knowledge, clock:now, state: () => ({connected:online, busy:false, social}),
        headroom:async () => 76,
        reserveBackground:(admit,keep) => repo.reserveOnce(status.epoch,
          {enabled:true,daily_calls:10,daily_input_tokens:60000,daily_output_tokens:8000},
          {calls:1,input_tokens:8192,output_tokens:1024},admit,keep),
        analyze:async (prompt,signal,isDirect,isIdea) => {
          assert.ok(!signal.aborted && online);
          if (isIdea) {
            assert.ok(!prompt.includes("机器人") && !prompt.includes("码头"));
            ++ideas;
            return JSON.stringify(wish);
          }
          assert.ok(isDirect);
          const input = JSON.parse(prompt.split("\n").at(-1));
          ++direct;
          if (input.message === "我想做个机器人") return JSON.stringify({
            text:"想先让它做什么？", candidate:{subject:"机器人",evidence:input.message,salience:"recent"},
          });
          if (input.message === "还记得那个机器人吗") {
            remembered = input.回忆?.includes("我想做个机器人") && input.previous.length === 0;
          }
          return JSON.stringify({text:"听到了" + direct});
        },
      });
      assert.ok(link);
      friends = new Friendship({ dir, now, hub, bot, peer:new Lobuddy(linkDir),
        tide:{rest(){}, friendsAllowed:()=>true, idleForIdea:()=>true} });
      friends.qq.refresh();
    };
    const stopMac = async () => {
      await friends?.close(); friends = null;
      await link?.close(); link = null;
      store?.close(); store = null;
    };
    try {
      mkdirSync(workspace);
      mkdirSync(linkDir,{recursive:true,mode:0o700});
      writeFileSync(join(linkDir,"permit"),JSON.stringify({key:randomBytes(32).toString("hex"),mode:"social"}),{mode:0o600});
      bind(dir,"fish",{appId:"123456",appSecret:"isolated-journey",owner:"fixture_owner"});
      await advance({tick:1});
      await startMac(true);
      for (const command of ["开启记忆","开启独处构思","开启留牌"]) assert.match(await dm(command),/已开启/);
      await dm("我想做个机器人");
      for (let i = 0; i < 5; i++) await dm("别的话题" + i);
      assert.equal(direct,6);
      await advance({jump:800});
      await friends.check();
      await advance({tick:60});
      await friends.check();
      assert.equal(ideas,1);
      assert.equal(status.lifeDream,wish.title);
      assert.equal(status.lifeNeed,2);
      await advance({tick:3600});
      await advance({tick:600,clear:true});
      assert.ok(status.lifeBoats && status.lifeArt && !status.joint);
      await advance({jump:start+14*3600-5-status.epoch});
      await advance({tick:2});
      const same = randomUUID();
      const reply = await dm("下次翻贝壳，最后一对留给我",same);
      assert.match(reply, outcome === "lost" ? /还没有核实/ : /最后一对留给你/);
      await dm("下次翻贝壳，最后一对留给我",same);
      assert.equal(status.lifeAgreement,1);
      const first = [status.lifeArt,status.lifeBoats,status.lifeChange,status.lifeCommitted,status.source];
      await advance({tick:10});
      assert.equal(status.lifeActivity,"睡觉");
      await stopMac();
      await advance({boot:true});
      await startMac(false);
      assert.match(await dm("近况"),/正在睡觉/);
      await advance({jump:start+day-status.epoch});
      await advance({tick:8});
      await friends.check();
      await dm("还记得那个机器人吗");
      assert.ok(remembered);
      await advance({tick:7200,park:true});
      assert.equal(status.lifeAgreement,3);
      assert.equal(status.lifePairs,3);
      assert.match(await dm("留牌进度"),/相框/);
      if (outcome === "return") await advance({look:2});
      if (outcome === "away") await advance({look:1});
      if (outcome === "cancel") assert.match(await dm("不用等我了"),/已经取消/);
      if (outcome === "lost") {
        connected = false;
        assert.match(await dm("取消留牌"),/取消请求/);
        connected = true;
        await friends.check();
      }
      online = social = connected = false;
      await advance({tick:3600});
      if (outcome === "away") assert.equal(status.lifeAgreement,3);
      await advance({jump:status.deadline-status.epoch});
      await advance({tick:3600});
      const expected = outcome === "return" ? 4 : outcome === "away" ? 6 : 5;
      assert.equal(status.lifeAgreement,expected);
      assert.equal(Boolean(status.joint),outcome === "return");
      assert.equal(status.lifeActivity,"睡觉");
      assert.ok(status.lifeArt > first[0] && status.lifeBoats > first[1] && status.source);
      const second = [status.lifeArt,status.lifeBoats,status.source,status.lifeDream,status.lifeStep,status.joint];
      await stopMac();
      await advance({boot:true});
      assert.deepEqual([status.lifeArt,status.lifeBoats,status.source,status.lifeDream,status.lifeStep,status.joint],second);
      assert.equal(status.lifeAgreement,expected);
      await advance({jump:start+2*day-status.epoch});
      await advance({tick:3600});
      assert.ok(status.lifeArt > second[0] && status.lifeBoats > second[1] && status.tried);
      assert.equal(status.lifeDream,wish.title);
      assert.equal(status.lifeReconsidered,false);
      assert.equal(status.lifeStoreError,0);
      assert.equal(direct,7);
      assert.equal(ideas,1);
      assert.deepEqual(writes,["idea","reserve",...(expected === 5 ? ["release"] : [])]);
      console.log(outcome, { days:status.lifeDays, agreement:status.lifeAgreement, joint:Boolean(status.joint),
        paintings:status.lifeArt, boats:status.lifeBoats, remembered, direct, ideas });
      return first;
    } finally {
      proc.stdin.end();
      await stopMac();
      const code = await exit;
      rmSync(folder,{recursive:true,force:true});
      assert.equal(code,0);
    }
  }
  const first = await branch("return");
  for (const outcome of ["away","cancel","lost"]) assert.deepEqual(await branch(outcome),first);
}
