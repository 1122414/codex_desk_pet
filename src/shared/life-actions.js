const uint = (n, max = 0xffffffff) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const title = value => typeof value === "string" && /^[\u4e00-\u9fff]{2,16}$/u.test(value);
const exact = (object, keys) => object && typeof object === "object" && !Array.isArray(object) &&
  Object.keys(object).length === keys.length && keys.every(k => Object.hasOwn(object, k));

// Extend status only when the board explicitly speaks this version. Never forward
// an unfiltered agent status (which can include a completely unrelated voice reply).
export function lifeFields(data) {
  if (data?.lifeApi !== 1) return {};
  const out = { lifeApi: 1 };
  for (const field of ["lifeCanSave", "lifeOpenIdea", "lifeQuiet", "lifeReconsidered"]) {
    if (typeof data[field] === "boolean") out[field] = data[field];
  }
  for (const field of ["lifeRevision", "lifeOutcome", "lifeSource", "lifeChange", "lifeChangedAt", "lifeUptimeMs",
    "lifeStoreError", "lifeCommitted"]) if (uint(data[field])) out[field] = data[field];
  for (const [field, max] of Object.entries({ lifeAgreement: 6, lifeReason: 4, lifeGoal: 3, lifeStep: 8,
    lifeAttempts: 8, lifeMaterial: 4, lifeSkies: 0x444, lifeOrigin: 4, lifeNeed: 3 })) {
    if (uint(data[field], max)) out[field] = data[field];
  }
  if (title(data.lifeDream)) out.lifeDream = data.lifeDream;
  return out;
}

export function validIdea(idea) {
  return exact(idea, ["title", "need", "aim"]) && title(idea.title) && uint(idea.need, 3) && uint(idea.aim, 3) &&
    (idea.need || idea.aim) > 0;
}

export function lifePayload(op, args) {
  const fields = op === "idea" ? ["title", "need", "aim", "expected", "at"] :
    op === "query" ? ["event"] : ["event", "expected", "at"];
  if (!["idea", "reserve", "release", "query"].includes(op) || !exact(args, fields)) return null;
  const { event, expected, at, title, need, aim } = args;
  if (op !== "query" && (!uint(expected) || !uint(at) || at < 1_700_000_001)) return null;
  if (op === "idea") {
    if (!expected || !validIdea({ title, need, aim })) return null;
  } else if (typeof event !== "string" || !/^[a-f0-9]{32}$/.test(event)) return null;
  return { version: 1, ...args };
}

export function lifeReceipt(op, request, result) {
  if (result?.version !== 1 || typeof result.saved !== "boolean" || !uint(result.generation) || !result.generation) return null;
  const { saved, generation, revision, matched, event, state, until } = result;
  if (op === "idea") return { saved, generation };
  if (!uint(revision) || typeof matched !== "boolean" || (op === "query" && saved)) return null;
  if (!matched) return saved ? null : { saved, generation, revision, matched };
  if (!revision || event !== request.event || !uint(state, 6) || !state || !uint(until) || until < 1_700_000_001) return null;
  if (saved && (op === "reserve" ? revision !== request.expected + 1 || state !== 1 || until <= request.at :
    revision !== request.expected || state !== 5)) return null;
  return { saved, generation, revision, matched, event, state, until };
}

const goals = ["还没选好下一件想做的事", "让三艘船带上不同的天色", "把画里的星光折进纸船", "给下一艘船换一句诗"];
const steps = ["先去看看海", "在翻旧画找材料", "想再画一张试试", "想去书里找一句新诗", "挑好了下一艘船的纸",
  "等白天再试试颜色", "这一步已经做到了", "先放一放，等有合适的材料再说", "试过几回，想换个主意"];

export function projectText(status) {
  const { lifeGoal: goal, lifeStep: step, lifeOutcome: outcome, lifeDream: dream } = lifeFields(status);
  if (!goals[goal] || !steps[step] || (goal === 0) !== (step === 0)) return "";
  const progress = step === 6 && outcome && outcome <= status.lifeBoats ? "第 " + outcome + " 艘纸船做到了" : steps[step];
  const wish = !dream ? "" : "还想" + dream + (status.lifeNeed && !status.lifeReconsidered ?
    "，现在还做不到，先把它收好。" : "。");
  return (goal ? "我想" : "我") + goals[goal] + "。" + progress + "。" + wish;
}
