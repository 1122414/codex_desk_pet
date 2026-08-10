const DEFAULT_COMPLETION_WINDOW_MS = 4_000;
const DEFAULT_HOOK_ACTIVITY_WINDOW_MS = 30 * 60_000;
const DEFAULT_RECENT_UNLOADED_WINDOW_MS = 90_000;
const DEFAULT_FAILED_EVENT_WINDOW_MS = 5 * 60_000;

export const DEVICE_STATES = Object.freeze({
  READY: "ready",
  RUNNING: "running",
  NEEDS_INPUT: "needs-input",
  REVIEWING: "reviewing",
  COMPLETED: "completed",
  BLOCKED: "blocked",
});

export const CODEX_WORK_STATES = Object.freeze({
  IDLE: "idle",
  RUNNING: "running",
  NEEDS_INPUT: "needs-input",
  COMPLETED: "completed",
  FAILED: "failed",
});

export function toEpochMs(value) {
  if (!Number.isFinite(value)) return 0;
  return value < 10_000_000_000 ? value * 1_000 : value;
}

export function getThreadRecency(thread) {
  return Math.max(
    toEpochMs(thread.recencyAt),
    toEpochMs(thread.updatedAt),
    toEpochMs(thread.createdAt),
    toEpochMs(thread.lastEventAt),
  );
}

export function getLastTurn(thread) {
  if (thread.lastTurn) return thread.lastTurn;
  if (!Array.isArray(thread.turns) || thread.turns.length === 0) return null;
  return thread.turns[thread.turns.length - 1];
}

export function mapThreadToPresentation(thread, options = {}) {
  const now = options.now ?? Date.now();
  const completionWindowMs = options.completionWindowMs ?? DEFAULT_COMPLETION_WINDOW_MS;
  const hookActivityWindowMs = options.hookActivityWindowMs ?? DEFAULT_HOOK_ACTIVITY_WINDOW_MS;
  const recentUnloadedWindowMs =
    options.recentUnloadedWindowMs ?? DEFAULT_RECENT_UNLOADED_WINDOW_MS;
  const status = thread?.status ?? { type: "notLoaded" };
  const flags = new Set(status.activeFlags ?? []);
  const lastTurn = getLastTurn(thread ?? {});
  const hookAge = Math.max(0, now - toEpochMs(thread?.hookUpdatedAt));
  const freshHook = Boolean(
    thread?.hookState &&
    Number.isFinite(hookAge) &&
    hookAge <= hookActivityWindowMs,
  );
  const goalStatus = thread?.goal?.status;
  const serverUpdatedAt = toEpochMs(thread?.updatedAt);
  const threadActivityAt = Math.max(
    serverUpdatedAt,
    toEpochMs(thread?.lastEventAt),
    toEpochMs(thread?.hookUpdatedAt),
  );
  const goalUpdatedAt = toEpochMs(thread?.goal?.updatedAt);
  const freshActivityAfterGoal = (
    threadActivityAt > goalUpdatedAt &&
    now - threadActivityAt <= hookActivityWindowMs
  );
  const recentlyUpdatedWhileUnloaded = (
    status.type === "notLoaded" &&
    serverUpdatedAt > 0 &&
    now - serverUpdatedAt <= recentUnloadedWindowMs
  );

  if (
    status.type === "systemError" ||
    lastTurn?.status === "failed"
  ) {
    return { state: DEVICE_STATES.BLOCKED, animation: "failed" };
  }

  if (
    thread?.pendingApproval ||
    thread?.pendingUserInput ||
    flags.has("waitingOnApproval") ||
    flags.has("waitingOnUserInput") ||
    (freshHook && thread.hookState === DEVICE_STATES.NEEDS_INPUT)
  ) {
    return { state: DEVICE_STATES.NEEDS_INPUT, animation: "waiting" };
  }

  if (thread?.reviewing) {
    return { state: DEVICE_STATES.REVIEWING, animation: "review" };
  }

  if (
    goalStatus === "active" ||
    status.type === "active" ||
    lastTurn?.status === "inProgress" ||
    recentlyUpdatedWhileUnloaded ||
    (freshHook && thread.hookState === DEVICE_STATES.RUNNING) ||
    (
      ["blocked", "complete", "usageLimited", "budgetLimited"].includes(goalStatus) &&
      freshActivityAfterGoal
    )
  ) {
    return { state: DEVICE_STATES.RUNNING, animation: "running" };
  }

  if (["blocked", "usageLimited", "budgetLimited"].includes(goalStatus)) {
    return { state: DEVICE_STATES.BLOCKED, animation: "failed" };
  }

  const hookCompleted = freshHook && thread.hookState === DEVICE_STATES.COMPLETED;
  const goalCompleted = goalStatus === "complete";
  const completedAt = Math.max(
    toEpochMs(lastTurn?.completedAt),
    goalCompleted ? toEpochMs(thread?.goal?.updatedAt) : 0,
    hookCompleted
      ? toEpochMs(thread.hookCompletedAt)
      : 0,
  );
  const elapsed = completedAt ? Math.max(0, now - completedAt) : Infinity;
  if ((lastTurn?.status === "completed" || hookCompleted || goalCompleted) && elapsed <= completionWindowMs) {
    return {
      state: DEVICE_STATES.COMPLETED,
      animation: elapsed <= Math.min(1_500, completionWindowMs) ? "jumping" : "waving",
    };
  }

  return { state: DEVICE_STATES.READY, animation: "idle" };
}

function threadPriority(thread, now) {
  const presentation = mapThreadToPresentation(thread, { now });
  // Only a live request that the user must answer may interrupt the most
  // recently active thread. Persistent goal states such as blocked or active
  // can outlive a Codex session and must not pin the desk display forever.
  const priority = presentation.state === DEVICE_STATES.NEEDS_INPUT ? 1 : 0;
  return { priority, recency: getThreadRecency(thread) };
}

export function selectDisplayThread(threads, options = {}) {
  if (!Array.isArray(threads) || threads.length === 0) return null;
  const now = options.now ?? Date.now();

  return [...threads].sort((left, right) => {
    const a = threadPriority(left, now);
    const b = threadPriority(right, now);
    return b.priority - a.priority || b.recency - a.recency ||
      String(left.id).localeCompare(String(right.id));
  })[0];
}

export function sortDisplayThreads(threads) {
  if (!Array.isArray(threads)) return [];
  return [...threads].sort((left, right) => {
    return getThreadRecency(right) - getThreadRecency(left) ||
      String(left.id).localeCompare(String(right.id));
  });
}

export function extractTotalTokens(tokenUsage) {
  const total = tokenUsage?.total?.totalTokens ?? tokenUsage?.totalTokens ?? 0;
  return Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
}

export function computeLevel(totalTokens, tokensPerLevel = 50_000) {
  if (!Number.isFinite(tokensPerLevel) || tokensPerLevel <= 0) {
    throw new RangeError("tokensPerLevel must be greater than zero");
  }
  const safeTokens = Number.isFinite(totalTokens) && totalTokens > 0 ? Math.floor(totalTokens) : 0;
  const level = Math.floor(safeTokens / tokensPerLevel) + 1;
  const current = safeTokens % tokensPerLevel;
  return {
    level,
    current,
    target: tokensPerLevel,
    progress: current / tokensPerLevel,
  };
}

export function summarizeThread(thread) {
  if (!thread) return "暂无 Codex 任务";
  const text = thread.name || thread.preview || "未命名 Codex 任务";
  return String(text).replace(/\s+/g, " ").trim().slice(0, 120);
}

function shortHash(value) {
  let hash = 2166136261;
  for (const character of String(value)) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function codexWorkSubjectId(threadId) {
  return `codex-thread-${shortHash(threadId ?? "unknown")}`;
}

export function mapThreadToWorkState(thread, options = {}) {
  const presentation = mapThreadToPresentation(thread, options);
  if (presentation.state === DEVICE_STATES.NEEDS_INPUT) {
    return CODEX_WORK_STATES.NEEDS_INPUT;
  }
  if (presentation.state === DEVICE_STATES.BLOCKED) {
    return CODEX_WORK_STATES.FAILED;
  }
  if (presentation.state === DEVICE_STATES.COMPLETED) {
    return CODEX_WORK_STATES.COMPLETED;
  }
  if (
    presentation.state === DEVICE_STATES.RUNNING ||
    presentation.state === DEVICE_STATES.REVIEWING
  ) {
    return CODEX_WORK_STATES.RUNNING;
  }
  return CODEX_WORK_STATES.IDLE;
}

export function createCodexWorkEvent(thread, options = {}) {
  if (!thread?.id) return null;
  const now = options.now ?? Date.now();
  const failedEventWindowMs = options.failedEventWindowMs ?? DEFAULT_FAILED_EVENT_WINDOW_MS;
  const state = mapThreadToWorkState(thread, { ...options, now });
  if (
    state === CODEX_WORK_STATES.IDLE ||
    state === CODEX_WORK_STATES.RUNNING ||
    (state === CODEX_WORK_STATES.NEEDS_INPUT && !thread.pendingUserInput)
  ) {
    return null;
  }
  const lastTurn = getLastTurn(thread);
  const occurredAt = Math.max(
    toEpochMs(lastTurn?.completedAt),
    toEpochMs(thread.hookUpdatedAt),
    toEpochMs(thread.goal?.updatedAt),
    getThreadRecency(thread),
  ) || now;
  if (
    state === CODEX_WORK_STATES.FAILED &&
    Math.max(0, now - occurredAt) > failedEventWindowMs
  ) {
    return null;
  }
  const identity = lastTurn?.id ?? thread.hookTurnId ??
    thread.goal?.updatedAt ?? Math.floor(occurredAt / 5_000);
  const subjectId = codexWorkSubjectId(thread.id);
  const id = `codex:${state}:${shortHash(thread.id)}:${shortHash(identity)}`;
  const title = summarizeThread(thread).slice(0, 120);
  if (state === CODEX_WORK_STATES.NEEDS_INPUT) {
    return {
      id,
      type: "codex.needs-input",
      subjectId,
      title,
      detail: "Codex 需要更多信息，请在 Mac 端继续。",
      occurredAt,
      actions: ["open-mac", "dismiss"],
    };
  }
  if (state === CODEX_WORK_STATES.COMPLETED) {
    return {
      id,
      type: "codex.completed",
      subjectId,
      title,
      detail: "Codex 已完成，请在 Mac 端查看结果。",
      occurredAt,
      actions: ["dismiss", "open-mac"],
    };
  }
  return {
    id,
    type: "codex.blocked",
    subjectId,
    title,
    detail: "Codex 遇到问题，请在 Mac 端查看详情。",
    occurredAt,
    actions: ["open-mac", "dismiss"],
  };
}
