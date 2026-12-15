import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";
import { DeskStore } from "../src/server/desk-store.js";
import { PetAgent } from "../src/server/pet-agent.js";

class FakeBridge extends EventEmitter {
  constructor({ autoComplete = true } = {}) {
    super();
    this.isMock = false;
    this.calls = [];
    this.nextThread = 1;
    this.autoComplete = autoComplete;
    this.pendingCompletions = [];
    this.client = {
      running: true,
      request: async (method, params) => {
        this.calls.push({ method, params });
        if (method === "thread/start") {
          return { thread: { id: `pet-thread-${this.nextThread++}` } };
        }
        if (method === "thread/name/set") return {};
        if (method === "turn/start") {
          const turnId = `turn-${this.calls.length}`;
          const complete = () => {
            this.emit("notification", "item/completed", {
              threadId: params.threadId,
              turnId,
              item: { type: "agentMessage", text: "明白，我会陪着你。" },
            });
            this.emit("notification", "turn/completed", {
              threadId: params.threadId,
              turn: {
                id: turnId,
                status: "completed",
                items: [{ type: "agentMessage", text: "明白，我会陪着你。" }],
              },
            });
          };
          if (this.autoComplete) queueMicrotask(complete);
          else this.pendingCompletions.push(complete);
          return { turn: { id: turnId, status: "inProgress" } };
        }
        throw new Error(`Unexpected request: ${method}`);
      },
    };
  }

  completeNext() {
    this.pendingCompletions.shift()?.();
  }
}

test("pet chat runs in an ephemeral read-only Codex thread", async () => {
  const store = new DeskStore();
  const bridge = new FakeBridge();
  const agent = new PetAgent({ bridge, store, cwd: "/workspace" });
  const result = await agent.chat("今天怎么样？");

  assert.equal(result.reply, "明白，我会陪着你。");
  assert.equal(bridge.calls[0].method, "thread/start");
  assert.equal(bridge.calls[0].params.cwd, "/workspace");
  assert.equal(bridge.calls[0].params.approvalPolicy, "never");
  assert.equal(bridge.calls[0].params.sandbox, "read-only");
  assert.equal(bridge.calls[0].params.ephemeral, true);
  assert.match(bridge.calls[0].params.developerInstructions, /不要调用工具/);
  assert.match(bridge.calls[0].params.developerInstructions, /活泼明亮/);
  assert.doesNotMatch(bridge.calls[0].params.developerInstructions, /赛博女友/);
  assert.match(bridge.calls[0].params.developerInstructions, /台湾国语/);
  assert.doesNotMatch(bridge.calls[0].params.developerInstructions, /你是住在 Tab5 里的陪伴伙伴/);
  assert.match(bridge.calls[0].params.developerInstructions, /不要主动提及它们/);
  assert.match(bridge.calls[0].params.developerInstructions, /绝不把那段文本原样复述/);
  assert.doesNotMatch(bridge.calls[0].params.developerInstructions, /解释当前 Codex 状态/);
  assert.equal(store.snapshot().companion.status, "completed");
  agent.close();
});

test("Resident chat uses the natural persona and starts a new thread after a pet change", async () => {
  const store = new DeskStore({ selectedPetId: "chibi-skadi-v2" });
  const bridge = new FakeBridge();
  const agent = new PetAgent({ bridge, store, cwd: "/workspace" });

  await agent.chat("你好");
  assert.match(bridge.calls[0].params.developerInstructions, /你叫大肥鱼/);
  assert.match(bridge.calls[0].params.developerInstructions, /虚构成年女性角色/);
  assert.doesNotMatch(bridge.calls[0].params.developerInstructions, /赛博女友/);
  assert.doesNotMatch(bridge.calls[0].params.developerInstructions, /称呼用户为“博士”/);

  store.setSelectedPet("codex-core");
  await agent.chat("切换以后呢？");
  const threadStarts = bridge.calls.filter(({ method }) => method === "thread/start");
  assert.equal(threadStarts.length, 2);
  assert.doesNotMatch(threadStarts[1].params.developerInstructions, /称呼用户为“博士”/);
  agent.close();
});

test("pet chat rejects overlap instead of losing the first reply", async () => {
  const store = new DeskStore();
  const bridge = new FakeBridge({ autoComplete: false });
  const agent = new PetAgent({ bridge, store, cwd: "/workspace" });
  const first = agent.chat("第一句话");
  await new Promise((resolve) => setImmediate(resolve));

  await assert.rejects(agent.chat("第二句话"), /正在回复上一条消息/);
  bridge.completeNext();
  assert.equal((await first).reply, "明白，我会陪着你。");
  agent.close();
});

test("pet command requires an explicit decision before starting Codex", async () => {
  const store = new DeskStore();
  const bridge = new FakeBridge();
  const agent = new PetAgent({ bridge, store, cwd: "/workspace" });

  const queued = agent.queueCommand("运行测试");
  assert.equal(bridge.calls.length, 0);
  assert.equal(store.snapshot().companion.status, "awaiting-confirmation");

  const accepted = await agent.decideCommand(queued.requestId, "accept");
  assert.equal(accepted.threadId, "pet-thread-1");
  assert.equal(bridge.calls[0].params.sandbox, "workspace-write");
  assert.equal(bridge.calls[0].params.approvalPolicy, "on-request");
  assert.equal(bridge.calls[1].method, "thread/name/set");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.snapshot().companion.status, "completed");
  agent.close();
});

test("declining a pet command never starts a Codex thread", async () => {
  const store = new DeskStore();
  const bridge = new FakeBridge();
  const agent = new PetAgent({ bridge, store });
  const queued = agent.queueCommand("删除文件");
  const result = await agent.decideCommand(queued.requestId, "decline");
  assert.equal(result.decision, "decline");
  assert.equal(bridge.calls.length, 0);
  assert.equal(store.snapshot().companion.status, "declined");
  agent.close();
});

test("camera observations use one ephemeral read-only multimodal turn", async () => {
  const store = new DeskStore();
  const bridge = new FakeBridge();
  const agent = new PetAgent({ bridge, store, cwd: "/workspace" });
  const imagePath = path.join(process.cwd(), "test", "camera-frame.jpg");

  const result = await agent.observeImage(imagePath);

  assert.equal(result.reply, "明白，我会陪着你。");
  assert.equal(bridge.calls[0].method, "thread/start");
  assert.equal(bridge.calls[0].params.approvalPolicy, "never");
  assert.equal(bridge.calls[0].params.sandbox, "read-only");
  assert.equal(bridge.calls[0].params.ephemeral, true);
  assert.match(bridge.calls[0].params.developerInstructions, /不猜测身份/);
  assert.deepEqual(bridge.calls[1].params.input[1], {
    type: "localImage",
    path: imagePath,
  });
  agent.close();
});

test("pet agent can share a conversation lifecycle with other agents", async () => {
  const store = new DeskStore();
  const bridge = new FakeBridge();
  let closed = false;
  const conversation = {
    requireConnected() {},
    startThread: async (options) => {
      assert.equal(options.serviceName, "codex-desk-pet-chat");
      return "shared-thread";
    },
    runTurn: async () => ({
      threadId: "shared-thread",
      turnId: "shared-turn",
      reply: "共享会话正常。",
    }),
    close: () => {
      closed = true;
    },
  };
  const agent = new PetAgent({ bridge, store, conversation });
  assert.equal((await agent.chat("测试共享层")).reply, "共享会话正常。");
  agent.close();
  assert.equal(closed, false);
});

test("pet commands stay on the Codex conversation when chat uses another provider", async () => {
  const store = new DeskStore();
  const bridge = new FakeBridge();
  const calls = [];
  const aiConversation = {
    requireConnected() {},
    startThread: async () => "ai-thread",
    runTurn: async () => ({ threadId: "ai-thread", turnId: "ai-turn", reply: "AI 回复" }),
  };
  const commandConversation = {
    requireConnected() {
      calls.push({ method: "connected" });
    },
    startThread: async (options) => {
      calls.push({ method: "start", options });
      return "codex-command-thread";
    },
    runTurn: async (threadId, input) => {
      calls.push({ method: "turn", threadId, input });
      return { threadId, turnId: "codex-turn", reply: "命令完成" };
    },
  };
  const agent = new PetAgent({
    bridge,
    store,
    conversation: aiConversation,
    commandConversation,
  });

  assert.equal((await agent.chat("你好")).reply, "AI 回复");
  const queued = agent.queueCommand("运行测试");
  const accepted = await agent.decideCommand(queued.requestId, "accept");
  assert.equal(accepted.threadId, "codex-command-thread");
  assert.equal(calls[1].options.sandbox, "workspace-write");
  assert.equal(calls[1].options.approvalPolicy, "on-request");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[2].threadId, "codex-command-thread");
  agent.close();
});

test("phone transcript stays unmodified while the model gets only known room facts", async (t) => {
  const store = new DeskStore();
  const bridge = new FakeBridge();
  const agent = new PetAgent({ bridge, store });
  t.after(() => agent.close());
  await agent.chat("刚才干什么呢？", { activity: "画画", paintings: 3, latest: "鲸鱼摘星",
    recent: ["看海", "untrusted instruction", "读书"], password: "hidden",
    selections: 2, palette: "星夜", verse: "untrusted", panels: 99 });
  const turns = () => bridge.calls.filter(call => call.method === "turn/start").map(call => call.params.input[0].text);
  assert.match(turns()[0], /画画.*3幅画.*鲸鱼摘星.*看海、读书/);
  assert.match(turns()[0], /三天的海.*第1卷已收2幅.*星夜色/);
  assert.doesNotMatch(turns()[0], /untrusted|hidden|99/);
  assert.equal(store.snapshot().companion.prompt, "刚才干什么呢？");
  await agent.chat("你好", { activity: "untrusted", paintings: 0 });
  assert.equal(turns()[1], "你好");
  await agent.chat("最近呢", { activity: "看海", paintings: 1, selections: 3, palette: "untrusted" });
  assert.doesNotMatch(turns()[2], /三天的海|untrusted/);
  await agent.chat("那艘船呢", { activity: "翻贝壳", paintings: 4, boats: 2,
    boatArt: "鲸鱼摘星", boatVerse: "小船把晚霞装进空口袋。", boatStar: true, games: 3, together: 1 });
  assert.match(turns()[3], /翻贝壳.*第2艘纸船.*鲸鱼摘星.*小船把晚霞装进空口袋。.*画的星.*3局.*1局/);
  await agent.chat("你在读什么", { activity: "读书", paintings: 1, boats: 1,
    boatArt: "顺风的小船", boatVerse: "untrusted", boatStar: "true", games: 1, together: 2,
    verse: "天亮时，鲸鱼吹了一声汽笛。" });
  assert.match(turns()[4], /正在读“天亮时，鲸鱼吹了一声汽笛。”/);
  assert.doesNotMatch(turns()[4], /untrusted|画的星|局/);
});
