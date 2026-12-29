import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function event(id, type, occurredAt, extra = {}) {
  return {
    version: 1,
    id,
    type,
    occurredAt,
    deviceId: "tab5-cli",
    conversationId: "care-cli-thread",
    summary: type,
    data: null,
    ...extra,
  };
}

function runRecorder(arguments_, { stopAfterSamples = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "scripts/run-hardware-care-acceptance.mjs",
      ...arguments_,
    ], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      // The recorder emits this marker after its atomic checkpoint rename.
      if (stopAfterSamples !== null && stdout.includes(`样本=${stopAfterSamples} `)) {
        stopAfterSamples = null;
        child.kill("SIGINT");
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("hardware acceptance CLI checkpoints and completes against a controlled Bridge", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-hardware-cli-"));
  const outputPath = path.join(root, "acceptance.json");
  const eventsPath = path.join(root, "care-events.jsonl");
  const occurredAt = Date.now() + 1_000;
  const events = [
    event("scheduled", "observation.requested", occurredAt, {
      summary: "scheduled",
      data: { reason: "scheduled", transport: "wifi" },
    }),
    event("observed", "observation.completed", occurredAt + 10),
    event("disconnected", "device.disconnected", occurredAt + 20, {
      data: { transport: "wifi" },
    }),
    event("connected", "device.connected", occurredAt + 30, {
      data: { transport: "wifi" },
    }),
  ];
  for (let round = 0; round < 5; round += 1) {
    events.push(
      event(`user-${round}`, "conversation.user_reply", occurredAt + 40 + round * 2),
      event(`assistant-${round}`, "conversation.assistant_reply", occurredAt + 41 + round * 2),
    );
  }
  [
    "set_tab5_brightness",
    "set_tab5_volume",
    "set_macos_volume",
    "open_media_preset",
    "capture_now",
    "schedule_follow_up",
  ].forEach((name, index) => {
    events.push(
      event(`requested-${index}`, "action.requested", occurredAt + 100 + index * 20, {
        summary: name,
        data: { name, arguments: {} },
      }),
      event(`completed-${index}`, "action.completed", occurredAt + 110 + index * 20, {
        summary: `${name} 完成`,
        data: { action: name, ok: true },
      }),
    );
  });
  await writeFile(
    eventsPath,
    `${events.map((item) => JSON.stringify(item)).join("\n")}\n`,
  );

  let observationRequests = 0;
  let snapshotReads = 0;
  let currentPhase = 0;
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/api/session") {
      response.setHeader(
        "Set-Cookie",
        "codex_desk_session=hardware-test; HttpOnly; SameSite=Strict; Path=/",
      );
      response.end(JSON.stringify({ csrfToken: "hardware-csrf" }));
      return;
    }
    if (request.url === "/api/care/observe" && request.method === "POST") {
      if (
        request.headers.cookie !== "codex_desk_session=hardware-test" ||
        request.headers.origin !== `http://127.0.0.1:${server.address().port}` ||
        request.headers["x-codex-desk-csrf"] !== "hardware-csrf"
      ) {
        response.statusCode = 403;
        response.end(JSON.stringify({ error: "invalid csrf" }));
        return;
      }
      observationRequests += 1;
      response.statusCode = 202;
      response.end(JSON.stringify({ ok: true, reason: "manual" }));
      return;
    }
    if (request.url === "/api/snapshot") {
      currentPhase = Math.min(snapshotReads, 4);
      snapshotReads += 1;
      const focusStates = ["focusing", "paused", "paused", "focusing", "idle"];
      const focusReasons = ["started", "paused", "paused", "resumed", "stopped"];
      const codexEvents = [
        "codex.needs-input",
        "codex.completed",
        "codex.blocked",
        "codex.blocked",
        "codex.blocked",
      ];
      response.end(JSON.stringify({
        care: { status: "idle", conversationId: "care-cli-thread" },
        voice: { status: "idle" },
        vision: { status: "idle" },
        capabilities: { deskAssistant: true },
        assistant: {
          focus: {
            status: focusStates[currentPhase],
            presetId: currentPhase === 4 ? null : "standard",
            completedRounds: 0,
            reason: focusReasons[currentPhase],
          },
          calendar: {
            status: currentPhase < 2 ? "ready" : "denied",
            nextEvent: currentPhase < 2 ? { startsAt: Date.now() + 60_000 } : null,
          },
          event: { type: codexEvents[currentPhase], occurredAt: Date.now() },
        },
        telemetry: {
          deviceId: "tab5-cli",
          batteryPercent: 80,
          charging: true,
          wifiRssi: -55,
          temperatureC: 41.5,
          transport: "wifi",
        },
      }));
      return;
    }
    if (request.url === "/api/reminders") {
      const reminder = {
        id: "reminder-cli",
        status: currentPhase === 1 ? "fired" : "pending",
        dueAt: Date.now() + 60_000,
        snoozeCount: currentPhase >= 2 ? 1 : 0,
      };
      response.end(JSON.stringify({
        reminders: currentPhase >= 4 ? [] : [reminder],
      }));
      return;
    }
    if (request.url === "/api/scenes") {
      response.end(JSON.stringify({
        scenes: [],
        executions: currentPhase >= 2 ? [{
          id: "scene-cli",
          sceneId: "start-work",
          status: "succeeded",
          startedAt: occurredAt,
          finishedAt: occurredAt + 100,
          steps: [
            { type: "open_app" },
            { type: "set_macos_volume" },
            { type: "start_focus" },
          ],
        }] : [],
      }));
      return;
    }
    const device = {
      deviceId: "tab5-cli",
      connected: true,
      transports: ["wifi"],
      primaryTransport: "wifi",
      protocolVersion: 5,
      deviceInfo: {
        boardId: "m5stack-tab5-k145",
        firmwareVersion: "0.5.0",
      },
      compatibility: { compatible: true },
    };
    if (request.url === "/api/devices") {
      response.end(JSON.stringify({ devices: [device] }));
      return;
    }
    if (request.url === "/api/diagnostics") {
      response.end(JSON.stringify({
        bridgeVersion: "0.5.0",
        target: {
          boardId: "m5stack-tab5-k145",
          protocolVersion: 5,
          minimumFirmwareVersion: "0.3.0",
        },
        codex: { connected: true },
        runtime: {
          uptimeSeconds: [1_000, 1_030, 10, 40, 70][currentPhase],
          memory: {
            rssBytes: 80 * 1024 * 1024,
            heapUsedBytes: 20 * 1024 * 1024,
          },
        },
        devices: [device],
      }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const address = server.address();
  const firstRun = await runRecorder([
    "--base-url",
    `http://127.0.0.1:${address.port}`,
    "--duration-hours",
    "0.0015",
    "--sample-seconds",
    "1",
    "--device-id",
    "tab5-cli",
    "--care-events",
    eventsPath,
    "--output",
    outputPath,
    "--trigger-observation",
  ], { stopAfterSamples: 2 });
  assert.equal(firstRun.code, 1, firstRun.stderr || firstRun.stdout);
  assert.match(firstRun.stdout, /收到停止信号/);
  const checkpoint = JSON.parse(await readFile(outputPath, "utf8"));
  assert.equal(checkpoint.report.passed, false);
  assert.ok(checkpoint.samples.length >= 2);
  assert.equal(checkpoint.trigger.ok, true);
  assert.equal(observationRequests, 1);

  const result = await runRecorder([
    "--base-url",
    `http://127.0.0.1:${address.port}`,
    "--device-id",
    "tab5-cli",
    "--care-events",
    eventsPath,
    "--resume",
    outputPath,
  ]);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const record = JSON.parse(await readFile(outputPath, "utf8"));
  assert.equal(record.report.passed, true);
  assert.ok(record.samples.length >= 5);
  assert.equal(record.report.checks.fiveRoundConversation.ok, true);
  assert.equal(record.report.checks.memoryStable.ok, true);
});
