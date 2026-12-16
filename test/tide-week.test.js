import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { blankJournal } from "../src/server/tide/journal.js";
import { emptyState } from "../src/server/tide/repository.js";
import { TideService } from "../src/server/tide/service.js";

// Hold time, work intervals, attention and provider availability constant.
// Answering or voting would add a second, independent interest signal.
async function week(app, policy = {}) {
  const minute = 60_000;
  const base = +new Date(2026, 11, 16, 9, 0);
  let now = base, total = 0, visits = 0;
  const messages = [];
  const service = new TideService({
    store: { snapshot: () => ({}) }, repository: { load: async () => emptyState(), save: async () => {} },
    now: () => now, capabilities: async () => ({ model: false, browser: true }),
    journal: async (p) => !p.apps ? blankJournal("off") :
      { status: "ready", updatedAt: now, apps: [{ name: app, seconds: total }], sites: [] },
    find: async ({ interests }) => ({ source: "nasa", id: "V" + (++visits), title: "Fixture", author: "Fixture",
      topic: interests[0].id, seconds: 4, cover: "", tint: "blue" }),
  });
  const command = (action, props) => service.command({ action, commandId: randomUUID(), ...props });
  await service.start({ schedule: false });
  try {
    await command("policy", { version: 0,
      patch: { proactive: true, apps: Boolean(app), browser: true, sources: ["nasa"], ...policy } });
    for (let day = 0; day < 7; day++) {
      total = 0;
      for (let i = 1; i <= 720; i++) {
        now = base + (day * 1440 + i) * minute;
        if (i % 120 < 65) total += 53;
        await service.tick();
        const view = service.view();
        if (!view.unread) continue;
        const message = view.messages.at(-1);
        messages.push(message);
        await command("read", { messageId: message.id });
      }
    }
    const questions = messages.filter((m) => !m.video);
    return { messages, questions, visits, videos: messages.filter((m) => m.video) };
  } finally {
    await service.close();
  }
}

test("a week of discoveries stays mostly private and the desk changes the first question", async () => {
  for (const [app, topic] of [["Xcode", "code"], ["Blender", "animation"]]) {
    const { messages, questions, videos, visits } = await week(app);
    assert.equal(visits, 28);
    assert.equal(messages[0].video, null);
    assert.equal(questions.length, 4);
    assert.equal(new Set(questions.map((q) => q.text)).size, questions.length);
    assert.ok(questions.every((q) => q.topic === topic));
    assert.equal(videos.length, 7);
    assert.ok(videos.every((v, i) => !i || v.at - videos[i - 1].at >= 86400000));
  }
  const alone = await week("");
  assert.equal(alone.questions.length, 0);
  assert.equal(alone.visits, 28);
  assert.equal(alone.videos.length, 7);
  const privateVideos = await week("Xcode", { shareLimit: 0 });
  assert.equal(privateVideos.videos.length, 0);
  assert.equal(privateVideos.visits, 28);
  assert.equal(privateVideos.questions.length, 4);
});
