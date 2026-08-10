import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  REMINDER_COMMAND_RETENTION_MS,
  REMINDER_TERMINAL_RETENTION_MS,
  ReminderRepository,
  createDefaultReminderDocument,
} from "../src/server/reminder-repository.js";

test("reminder repository stores private bounded data and compacts terminal rows", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-reminder-repository-"));
  const filePath = path.join(root, "private", "reminders.json");
  const now = 1_800_000_000_000;
  const repository = new ReminderRepository(filePath, { now: () => now });
  assert.deepEqual(await repository.load(), createDefaultReminderDocument());

  const document = createDefaultReminderDocument();
  document.reminders = [
    {
      id: "reminder-active",
      text: "  拿   快递  ",
      dueAt: now + 60_000,
      createdAt: now,
      status: "pending",
      lastAnnouncedAt: null,
      snoozeCount: 0,
      updatedAt: now,
    },
    {
      id: "reminder-old",
      text: "旧提醒",
      dueAt: now - REMINDER_TERMINAL_RETENTION_MS - 2,
      createdAt: now - REMINDER_TERMINAL_RETENTION_MS - 3,
      status: "completed",
      lastAnnouncedAt: null,
      snoozeCount: 0,
      updatedAt: now - REMINDER_TERMINAL_RETENTION_MS - 1,
    },
  ];
  document.commands = [
    {
      id: "command-old",
      action: "create",
      reminderId: "reminder-old",
      handledAt: now - REMINDER_COMMAND_RETENTION_MS - 1,
    },
    {
      id: "command-kept",
      action: "create",
      reminderId: "reminder-active",
      handledAt: now,
    },
  ];
  const saved = await repository.save(document);

  assert.deepEqual(saved.reminders.map((reminder) => reminder.id), ["reminder-active"]);
  assert.equal(saved.reminders[0].text, "拿 快递");
  assert.deepEqual(saved.commands.map((command) => command.id), ["command-kept"]);
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), saved);
});

test("reminder repository rejects corrupt input without overwriting its source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-reminder-corrupt-"));
  const filePath = path.join(root, "reminders.json");
  const source = "{not-json";
  await writeFile(filePath, source);
  const repository = new ReminderRepository(filePath);

  await assert.rejects(() => repository.load(), SyntaxError);
  await assert.rejects(() => repository.save(createDefaultReminderDocument()), SyntaxError);
  assert.equal(await readFile(filePath, "utf8"), source);
});

test("reminder repository enforces Unicode length and unfinished reminder limits", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-reminder-limits-"));
  const repository = new ReminderRepository(path.join(root, "reminders.json"));
  const document = createDefaultReminderDocument();
  document.reminders = Array.from({ length: 201 }, (_, index) => ({
    id: `reminder-${index}`,
    text: "🙂".repeat(240),
    dueAt: 2_000,
    createdAt: 1_000,
    status: "pending",
    lastAnnouncedAt: null,
    snoozeCount: 0,
    updatedAt: 1_000,
  }));
  await assert.rejects(() => repository.save(document), /200/);
  document.reminders = [{ ...document.reminders[0], text: "🙂".repeat(241) }];
  await assert.rejects(() => repository.save(document), /Unicode/);
});
