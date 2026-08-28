import test from "node:test";
import assert from "node:assert/strict";
import { DeskStore } from "../src/server/desk-store.js";

test("desk store reduces Codex notifications into a device snapshot", () => {
  const store = new DeskStore();
  store.replaceThreads([{
    id: "thread-1",
    name: "Build the bridge",
    updatedAt: 100,
    status: { type: "idle" },
    turns: [],
  }]);
  store.handleNotification("thread/status/changed", {
    threadId: "thread-1",
    status: { type: "active", activeFlags: [] },
  });
  store.handleNotification("thread/tokenUsage/updated", {
    threadId: "thread-1",
    tokenUsage: { total: { totalTokens: 50_001 } },
  });
  const snapshot = store.snapshot();
  assert.equal(snapshot.task.title, "Build the bridge");
  assert.equal(snapshot.presentation.animation, "running");
  assert.equal(snapshot.tokens.level.level, 2);
});

test("approval snapshots omit internal JSON-RPC correlation ids", () => {
  const store = new DeskStore();
  store.setPreviewAnimation("jumping");
  store.addApproval({
    id: "public-approval",
    rpcId: 42,
    rpcMethod: "item/commandExecution/requestApproval",
    threadId: "thread-approval",
    title: "Approve",
    kind: "command",
    command: "npm test",
  });
  const snapshot = store.snapshot();
  assert.equal(snapshot.presentation.animation, "waiting");
  assert.equal(snapshot.presentation.previewing, false);
  assert.equal(snapshot.approval.id, "public-approval");
  assert.equal(Object.hasOwn(snapshot.approval, "rpcId"), false);
  store.resolveApproval("public-approval", "decline");
  assert.equal(store.snapshot().approval, null);
});

test("desk store clears all request state after a transport loss", () => {
  const store = new DeskStore();
  store.addApproval({
    id: "approval-a",
    rpcId: 1,
    threadId: "thread-a",
    title: "Approve",
    kind: "command",
  });
  store.setPendingUserInput({
    id: "input-a",
    rpcId: 2,
    threadId: "thread-a",
    questions: [],
  });

  const cleared = store.clearApprovals();
  assert.equal(cleared[0].decision, "connection-lost");
  assert.equal(store.clearPendingUserInput(), true);
  assert.equal(store.snapshot().approval, null);
  assert.equal(store.snapshot().userInput, null);
  assert.equal(store.snapshot().presentation.state, "ready");
});

test("Codex work events deduplicate hook and App Server sources and clear resolved input", () => {
  const now = 2_000_000_000_000;
  const store = new DeskStore();
  store.handleCodexHook({
    version: 1,
    event: "Stop",
    sessionId: "thread-work-1",
    turnId: "turn-work-1",
    title: "完成桌面改造",
    occurredAt: now,
  }, now);
  const hookEvent = store.snapshot(now).assistant.event;
  assert.equal(hookEvent.type, "codex.completed");

  store.handleNotification("turn/completed", {
    threadId: "thread-work-1",
    turn: {
      id: "turn-work-1",
      status: "completed",
      completedAt: now,
      items: [{ type: "reasoning", text: "不得下发" }],
    },
  });
  assert.equal(store.snapshot(now).assistant.event.id, hookEvent.id);
  assert.equal(JSON.stringify(store.snapshot(now).assistant.event).includes("不得下发"), false);

  const inputStore = new DeskStore();
  inputStore.setPendingUserInput({
    id: "input-1",
    rpcId: 9,
    threadId: "thread-input-1",
    title: "包含私密问题",
    questions: [{ prompt: "不要下发这段问题" }],
  });
  assert.equal(inputStore.snapshot(now).assistant.event.type, "codex.needs-input");
  assert.equal(
    JSON.stringify(inputStore.snapshot(now).assistant.event).includes("不要下发"),
    false,
  );
  assert.equal(inputStore.clearPendingUserInput(9), true);
  assert.equal(inputStore.snapshot(now).assistant.event, null);
});

test("Codex work events clear when a blocked task resumes", () => {
  const now = Date.now();
  const store = new DeskStore();
  store.replaceThreads([{
    id: "thread-resumed",
    name: "继续升级设备",
    updatedAt: now,
    status: { type: "idle" },
    goal: { status: "active", updatedAt: now },
    turns: [],
  }]);
  store.handleNotification("thread/goal/updated", {
    threadId: "thread-resumed",
    goal: { status: "blocked", updatedAt: now + 1_000 },
  });
  assert.equal(store.snapshot(now).assistant.event.type, "codex.blocked");

  store.handleNotification("thread/status/changed", {
    threadId: "thread-resumed",
    status: { type: "active", activeFlags: [] },
  });
  assert.equal(store.snapshot(now).assistant.event, null);
});

test("initial thread sync establishes a baseline without replaying historical failures", () => {
  const now = Date.now();
  const store = new DeskStore();
  store.replaceThreads([{
    id: "thread-historical-failure",
    name: "旧任务",
    updatedAt: now - 86_400_000,
    status: { type: "idle" },
    goal: { status: "blocked", updatedAt: now - 86_400_000 },
    turns: [],
  }]);
  assert.equal(store.snapshot(now).assistant.event, null);
});

test("desktop assistant capability remains true while any contributing service is available", () => {
  const store = new DeskStore();
  store.setRuntimeCapabilities(
    { deskAssistant: true },
    { source: "focus-service" },
  );
  store.setRuntimeCapabilities(
    { deskAssistant: true },
    { source: "reminder-scheduler" },
  );
  store.setRuntimeCapabilities(
    { deskAssistant: false },
    { source: "focus-service" },
  );
  assert.equal(store.snapshot().capabilities.deskAssistant, true);
  store.setRuntimeCapabilities(
    { deskAssistant: false },
    { source: "reminder-scheduler" },
  );
  assert.equal(store.snapshot().capabilities.deskAssistant, false);
});

test("desk store exposes bounded weather and local quote states without leaking mutable arrays", () => {
  const store = new DeskStore();
  store.setAssistant({
    weather: {
      enabled: true,
      status: "ready",
      locationLabel: "上海".repeat(40),
      temperatureC: 26,
      weatherCode: 2,
      condition: "多云",
      minimumC: 21,
      maximumC: 29,
      precipitationProbability: 35,
      airQualityIndex: 42,
      airQuality: "良",
      hourly: Array.from({ length: 8 }, (_, index) => ({
        time: `${String(index).padStart(2, "0")}:00`,
        temperatureC: 22 + index,
        weatherCode: index,
      })),
      updatedAt: 2_000,
    },
    quote: {
      enabled: true,
      status: "ready",
      text: "句".repeat(160),
      attribution: "署名".repeat(50),
      tone: "清雅",
      updatedAt: 2_000,
    },
  });

  const first = store.snapshot();
  assert.equal(first.assistant.weather.locationLabel.length, 64);
  assert.equal(first.assistant.weather.hourly.length, 4);
  assert.equal(first.assistant.quote.text.length, 120);
  assert.equal(first.assistant.quote.attribution.length, 80);
  first.assistant.weather.hourly[0].temperatureC = -99;
  first.assistant.quote.text = "已修改";
  const second = store.snapshot();
  assert.equal(second.assistant.weather.hourly[0].temperatureC, 22);
  assert.equal(second.assistant.quote.text, "句".repeat(120));
});

test("desk store exposes a bounded multi-task snapshot with plan progress and clock", () => {
  const store = new DeskStore();
  store.replaceThreads(Array.from({ length: 15 }, (_, index) => ({
    id: `thread-${index}`,
    name: `任务 ${index}`,
    updatedAt: 1_000 - index,
    status: { type: index < 2 ? "active" : "idle", activeFlags: [] },
    turns: [],
  })));
  store.handleNotification("turn/plan/updated", {
    threadId: "thread-0",
    turnId: "turn-0",
    plan: [
      { step: "准备", status: "completed" },
      { step: "实现", status: "inProgress" },
      { step: "验证", status: "pending" },
    ],
  });
  const now = 1_800_000_000_000;
  const snapshot = store.snapshot(now);

  assert.equal(snapshot.tasks.length, 12);
  assert.equal(snapshot.taskCounts.total, 15);
  assert.equal(snapshot.taskCounts.active, 2);
  assert.deepEqual(snapshot.tasks[0].progress, {
    known: true,
    completed: 1,
    total: 3,
    percent: 33,
  });
  assert.equal(snapshot.clock.unixMs, now);
  assert.ok(Number.isInteger(snapshot.clock.utcOffsetMinutes));
});

test("desk store marks git workspaces as projects and other threads as conversations", () => {
  const store = new DeskStore();
  store.replaceThreads([
    {
      id: "project",
      name: "项目任务",
      cwd: "/workspace/codex-desk",
      gitInfo: { branch: "main" },
      updatedAt: 200,
      status: { type: "idle" },
    },
    {
      id: "conversation",
      name: "纯对话",
      updatedAt: 100,
      status: { type: "idle" },
    },
  ]);

  const snapshot = store.snapshot(300_000);
  assert.deepEqual(
    snapshot.tasks.map(({ id, kind, workspace }) => ({ id, kind, workspace })),
    [
      { id: "project", kind: "project", workspace: "codex-desk" },
      { id: "conversation", kind: "conversation", workspace: "" },
    ],
  );
  assert.equal(snapshot.capabilities.threadConversation, false);
});

test("desk store exposes bounded assistant state, prioritized events, and runtime capabilities", () => {
  const store = new DeskStore({
    assistant: {
      calendarEnabled: true,
      eventSpeechEnabled: false,
      voiceReminderEnabled: true,
      focusPresets: [{
        id: "standard",
        label: "专注 25 分钟",
        focusMinutes: 25,
        restMinutes: 5,
      }],
      scenes: [{ id: "work", label: "开始工作", icon: "work", actions: [{ type: "open_app" }] }],
    },
    capabilities: {
      approvalDecisions: ["accept", "decline"],
      petSelection: true,
      voice: true,
      vision: true,
      sound: true,
      companionChat: true,
      companionCommands: true,
      threadConversation: false,
      deskAssistant: false,
      transports: ["usb", "unknown", "usb"],
    },
  });

  let snapshot = store.snapshot(1_000);
  assert.equal(snapshot.assistant.calendar.enabled, true);
  assert.equal(snapshot.assistant.calendar.status, "unavailable");
  assert.equal(snapshot.assistant.eventSpeechEnabled, false);
  assert.deepEqual(snapshot.assistant.scenes, [{ id: "work", label: "开始工作", icon: "work" }]);
  assert.equal(snapshot.capabilities.voice, true);
  assert.equal(snapshot.capabilities.vision, true);
  assert.equal(snapshot.capabilities.companionChat, true);
  assert.equal(snapshot.capabilities.companionCommands, false);
  assert.deepEqual(snapshot.capabilities.approvalDecisions, []);
  assert.deepEqual(snapshot.capabilities.transports, ["usb"]);
  assert.equal(snapshot.capabilities.threadConversation, false);

  store.setConnection({ status: "connected" });
  snapshot = store.snapshot(1_000);
  assert.equal(snapshot.capabilities.voice, true);
  assert.equal(snapshot.capabilities.vision, true);
  assert.equal(snapshot.capabilities.companionCommands, true);
  assert.deepEqual(snapshot.capabilities.approvalDecisions, ["accept", "decline"]);

  store.setAssistant({
    focus: {
      status: "paused",
      presetId: "standard",
      remainingMs: 90_000,
      pausedPhase: "focusing",
      completedRounds: 2,
    },
    reminders: {
      pendingCount: 999,
      next: { id: "reminder-1", text: "记".repeat(500), dueAt: 2_000 },
    },
  });
  assert.equal(store.snapshot().assistant.reminders.pendingCount, 200);
  assert.equal(store.snapshot().assistant.reminders.next.text.length, 240);
  assert.equal(store.snapshot().assistant.focus.pausedPhase, "focusing");

  assert.equal(store.addAssistantEvent({
    id: "codex:done:1",
    type: "codex.completed",
    title: "Codex 完成",
    occurredAt: 100,
    actions: ["dismiss", "unsafe"],
  }), true);
  assert.equal(store.addAssistantEvent({
    id: "codex:done:1",
    type: "codex.completed",
    title: "同一事件不得刷新重排",
    occurredAt: 200,
  }), false);
  assert.equal(store.addAssistantEvent({
    id: "reminder:due:1",
    type: "reminder.due",
    subjectId: "reminder-1",
    title: "拿快递",
    occurredAt: 90,
    actions: ["complete", "snooze-10", "dismiss"],
  }), true);
  assert.equal(store.snapshot().assistant.event.id, "reminder:due:1");
  assert.equal(store.snapshot().assistant.event.subjectId, "reminder-1");
  assert.equal(store.addAssistantEvent({
    id: "reminder:due:1",
    type: "reminder.due",
    subjectId: "reminder-1",
    title: "拿快递",
    occurredAt: 90,
    actions: ["complete", "snooze-10", "dismiss"],
  }), false);
  assert.equal(store.dismissAssistantEvent("reminder:due:1"), true);
  assert.equal(store.snapshot().assistant.event.id, "codex:done:1");
  assert.equal(store.addAssistantEvent({
    id: "reminder:due:1",
    type: "reminder.due",
    title: "拿快递",
  }), false);
});

test("desk store exposes bounded desktop summaries and keeps recent notification history", () => {
  const store = new DeskStore();
  store.setAssistant({
    media: {
      status: "playing",
      title: "正在播放",
      artist: "歌手",
      album: "专辑",
      durationMs: 200_000,
      positionMs: 50_000,
      playbackRate: 1,
      lyricsStatus: "synced",
      lyricLines: [{ startMs: 49_000, text: "当前歌词", active: true }],
      updatedAt: 1_000,
    },
    clipboard: {
      status: "ready",
      items: [{ id: "a".repeat(16), preview: "复制内容", kind: "text", capturedAt: 1_000 }],
      sensitiveHidden: false,
      updatedAt: 1_000,
    },
    macStatus: {
      status: "ready",
      cpuPercent: 20,
      memoryPercent: 40,
      diskPercent: 60,
      batteryPercent: 80,
      charging: true,
      ipAddress: "192.168.1.8",
      uptimeSeconds: 3600,
      updatedAt: 1_000,
    },
  });
  store.addAssistantEvent({
    id: "codex:done:desktop-summary",
    type: "codex.completed",
    title: "任务完成",
    detail: "可以查看结果",
    occurredAt: 2_000,
    actions: ["dismiss"],
  });
  store.dismissAssistantEvent("codex:done:desktop-summary");
  const snapshot = store.snapshot(3_000);
  assert.equal(snapshot.assistant.media.lyricLines[0].text, "当前歌词");
  assert.equal(snapshot.assistant.clipboard.items[0].preview, "复制内容");
  assert.equal(snapshot.assistant.macStatus.cpuPercent, 20);
  assert.deepEqual(snapshot.assistant.notifications, [{
    id: "codex:done:desktop-summary",
    type: "codex.completed",
    title: "任务完成",
    detail: "可以查看结果",
    occurredAt: 2_000,
  }]);
  assert.equal(snapshot.assistant.event, null);
});

test("desk store selects the seven-day Codex rate-limit window and today's usage", () => {
  const store = new DeskStore();
  const now = new Date(2026, 6, 27, 12).getTime();
  store.setRateLimits({
    rateLimitsByLimitId: {
      codex: {
        limitName: "Codex",
        primary: { usedPercent: 4, windowDurationMins: 300, resetsAt: 10 },
        secondary: { usedPercent: 37.4, windowDurationMins: 10_080, resetsAt: 20 },
      },
    },
  });
  store.setAccountUsage({
    summary: { lifetimeTokens: 8_765_432 },
    dailyUsageBuckets: [
      { startDate: "2026-07-27", tokens: 12_345 },
      { startDate: "2026-07-26", tokens: 99_999 },
    ],
  });
  store.setLocalTodayTokens({
    dateKey: "2026-07-27",
    tokens: 777,
    available: true,
  });
  const snapshot = store.snapshot(now);
  assert.deepEqual(snapshot.quota, {
    available: true,
    usedPercent: 37,
    resetsAt: 20,
    windowMinutes: 10_080,
    name: "Codex",
  });
  assert.equal(snapshot.accountTokens.lifetime, 8_765_432);
  assert.equal(snapshot.accountTokens.today, 12_345);
  assert.equal(snapshot.accountTokens.todayAvailable, true);
});

test("desk store uses live local token usage while the official day bucket is pending", () => {
  const store = new DeskStore();
  const now = new Date(2026, 6, 27, 12).getTime();
  store.setAccountUsage({
    summary: { lifetimeTokens: 100 },
    dailyUsageBuckets: [{ startDate: "2026-07-26", tokens: 50 }],
  });
  store.setLocalTodayTokens({
    dateKey: "2026-07-27",
    tokens: 4_321,
    available: true,
  });
  const revision = store.revision;
  store.setLocalTodayTokens({
    dateKey: "2026-07-27",
    tokens: 4_321,
    available: true,
  });

  const snapshot = store.snapshot(now);
  assert.equal(store.revision, revision);
  assert.equal(snapshot.accountTokens.today, 4_321);
  assert.equal(snapshot.accountTokens.todayAvailable, true);
});

test("desk store does not count blocked goals as currently running or invent today's usage", () => {
  const store = new DeskStore();
  store.replaceThreads([
    {
      id: "running",
      name: "正在执行",
      updatedAt: 200,
      status: { type: "active", activeFlags: [] },
      turns: [],
    },
    {
      id: "blocked",
      name: "已经阻塞",
      updatedAt: 100,
      status: { type: "idle" },
      goal: { status: "blocked" },
      turns: [],
    },
  ]);
  store.setAccountUsage({
    summary: { lifetimeTokens: 100 },
    dailyUsageBuckets: [{ startDate: "2026-07-26", tokens: 50 }],
  });

  const snapshot = store.snapshot(new Date(2026, 6, 27, 12).getTime());
  assert.equal(snapshot.taskCounts.active, 1);
  assert.equal(snapshot.accountTokens.today, 0);
  assert.equal(snapshot.accountTokens.todayAvailable, false);
});

test("passive goal refresh preserves task recency and supplies current token total", () => {
  const store = new DeskStore();
  store.replaceThreads([
    {
      id: "newer",
      name: "最新任务",
      updatedAt: 200,
      status: { type: "idle" },
      turns: [],
    },
    {
      id: "older",
      name: "较早任务",
      updatedAt: 100,
      status: { type: "idle" },
      turns: [],
    },
  ]);
  store.patchThread(
    "older",
    { goal: { status: "complete", tokensUsed: 12_345 } },
    { touchActivity: false },
  );
  store.patchThread(
    "newer",
    { goal: { status: "active", tokensUsed: 54_321 } },
    { touchActivity: false },
  );

  const snapshot = store.snapshot(300_000);
  assert.deepEqual(snapshot.tasks.map(({ id }) => id), ["newer", "older"]);
  assert.equal(snapshot.tokens.total, 54_321);
  assert.equal(snapshot.tasks[0].tokens, 54_321);
});

test("passive token refresh does not reorder the task list", () => {
  const store = new DeskStore();
  store.replaceThreads([
    {
      id: "newer",
      name: "最新任务",
      updatedAt: 200,
      status: { type: "idle" },
      turns: [],
    },
    {
      id: "older",
      name: "较早任务",
      updatedAt: 100,
      status: { type: "idle" },
      turns: [],
    },
  ]);
  store.handleNotification("thread/tokenUsage/updated", {
    threadId: "older",
    tokenUsage: { total: { totalTokens: 99_999 } },
  });

  const snapshot = store.snapshot(300_000);
  assert.deepEqual(snapshot.tasks.map(({ id }) => id), ["newer", "older"]);
  assert.equal(snapshot.tasks[1].tokens, 99_999);
});

test("desk store exposes only a bounded care summary and validates state transitions", () => {
  const store = new DeskStore({ care: { enabled: false } });
  store.setCare({
    status: "listening",
    conversationId: "care-thread-1",
    summary: "状".repeat(1_000),
    error: "错".repeat(1_000),
    nextObservationAt: 123_456,
  });
  store.setCareMemory({
    profile: {
      summary: "正在讨论 Bug",
      recentConversation: {
        threadId: "care-thread-2",
        updatedAt: 120_000,
      },
      preferences: Array.from({ length: 100 }, (_, index) => `偏好 ${index}`),
    },
    recentEvent: {
      id: "event-1",
      type: "conversation.user_reply",
      occurredAt: 120_000,
      summary: "回".repeat(1_000),
      data: { privateTranscript: "不应进入快照" },
    },
  });

  const care = store.snapshot().care;
  assert.equal(care.enabled, false);
  assert.equal(care.status, "listening");
  assert.equal(care.conversationId, "care-thread-2");
  assert.equal(care.summary, "正在讨论 Bug");
  assert.equal(care.recentEvent.summary.length, 320);
  assert.equal(Object.hasOwn(care.recentEvent, "data"), false);
  assert.equal(JSON.stringify(care).includes("privateTranscript"), false);
  assert.throws(() => store.setCare({ status: "unknown" }), /Care status/);
});
