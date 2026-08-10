import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FOCUS_COMMAND_RETENTION_MS,
  FOCUS_HISTORY_RETENTION_MS,
  FocusRepository,
  createDefaultFocusDocument,
  createIdleFocusState,
} from "../src/server/focus-repository.js";

test("focus repository stores private state atomically and keeps rolling history", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-focus-repository-"));
  const filePath = path.join(root, "private", "focus.json");
  const now = 1_800_000_000_000;
  const repository = new FocusRepository(filePath, { now: () => now });
  assert.deepEqual(await repository.load(), createDefaultFocusDocument());

  const document = createDefaultFocusDocument();
  document.state = createIdleFocusState({ completedRounds: 3, reason: "rest-completed", updatedAt: now });
  document.history = [
    {
      id: "history-old",
      presetId: "standard",
      focusMinutes: 25,
      completedAt: now - FOCUS_HISTORY_RETENTION_MS - 1,
    },
    {
      id: "history-kept",
      presetId: "deep",
      focusMinutes: 50,
      completedAt: now - FOCUS_HISTORY_RETENTION_MS,
    },
  ];
  document.commands = [
    { id: "command-old", action: "start", handledAt: now - FOCUS_COMMAND_RETENTION_MS - 1 },
    { id: "command-kept", action: "stop", handledAt: now },
  ];
  const saved = await repository.save(document);

  assert.deepEqual(saved.history.map((entry) => entry.id), ["history-kept"]);
  assert.deepEqual(saved.commands.map((entry) => entry.id), ["command-kept"]);
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), saved);
});

test("focus repository rejects corrupt data without overwriting its source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-focus-corrupt-"));
  const filePath = path.join(root, "focus.json");
  const source = "{not-json";
  await writeFile(filePath, source);
  const repository = new FocusRepository(filePath);

  await assert.rejects(() => repository.load(), SyntaxError);
  await assert.rejects(() => repository.save(createDefaultFocusDocument()), SyntaxError);
  assert.equal(await readFile(filePath, "utf8"), source);
});

test("focus repository fails closed on structurally invalid persisted state", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-focus-invalid-"));
  const filePath = path.join(root, "focus.json");
  const invalid = {
    version: 1,
    state: {
      ...createIdleFocusState(),
      status: "paused",
      presetId: "standard",
      focusMinutes: 25,
      restMinutes: 5,
      startedAt: 100,
      remainingMs: 0,
      pausedPhase: "focusing",
    },
    history: [],
    commands: [],
  };
  await writeFile(filePath, JSON.stringify(invalid));

  await assert.rejects(() => new FocusRepository(filePath).load(), /暂停/);
  assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), invalid);
});
