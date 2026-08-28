import { spawnSync } from "node:child_process";
import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcClient } from "../src/server/json-rpc-client.js";
import { inspectCodexHookInstallation } from "../src/server/codex-hook-installer.js";
import {
  createFirmwareWritePlan,
  sha256,
  verifyFirmwareRelease,
} from "../src/server/firmware-release.js";
import { LocalSpeechRecognizer } from "../src/server/local-speech-recognizer.js";
import {
  DEVICE_BOARD_ID,
  DEVICE_FIRMWARE_VERSION,
  DEVICE_PROTOCOL_VERSION,
} from "../src/shared/device-protocol.js";
import { resolvePlatformioCommand } from "./platformio-command.mjs";
import { DEFAULT_WHISPER_MODEL_PATH } from "../src/server/local-whisper-transcriber.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requiredMethods = [
  "thread/list",
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
];
const PREVIOUS_FACTORY_VERSION = "0.3.0";
const NVS_START = 0x009000;
const NVS_END = 0x00e000;
const codexMode = process.env.CODEX_DESK_MODE ?? "direct";
const codexEnabled = codexMode !== "disabled";

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${String(result.stderr || result.stdout).trim()}`);
  }
  return String(result.stdout || result.stderr).trim();
}

async function readTree(directory) {
  const contents = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) contents.push(...await readTree(target));
    else if (entry.isFile() && entry.name.endsWith(".json")) {
      contents.push(await readFile(target, "utf8"));
    }
  }
  return contents;
}

async function verifyArchivedFactoryRelease(directory, expectedVersion) {
  const rootDirectory = path.resolve(directory);
  const manifest = JSON.parse(await readFile(path.join(rootDirectory, "manifest.json"), "utf8"));
  if (
    manifest?.product !== "codex-desk-buddy" ||
    manifest?.releaseVersion !== expectedVersion ||
    manifest?.firmwareVersion !== expectedVersion ||
    typeof manifest?.factoryImage?.file !== "string" ||
    !Number.isSafeInteger(manifest?.factoryImage?.bytes) ||
    typeof manifest?.factoryImage?.sha256 !== "string"
  ) {
    throw new Error("旧版工厂镜像清单无效");
  }
  const target = path.resolve(rootDirectory, manifest.factoryImage.file);
  if (path.dirname(target) !== rootDirectory) throw new Error("旧版工厂镜像路径越界");
  const data = await readFile(target);
  if (data.length !== manifest.factoryImage.bytes || sha256(data) !== manifest.factoryImage.sha256) {
    throw new Error("旧版工厂镜像哈希不匹配");
  }
  return {
    version: expectedVersion,
    file: manifest.factoryImage.file,
    bytes: data.length,
    sha256: manifest.factoryImage.sha256,
  };
}

const report = {
  ok: false,
  target: {
    boardId: DEVICE_BOARD_ID,
    firmwareVersion: DEVICE_FIRMWARE_VERSION,
    protocolVersion: DEVICE_PROTOCOL_VERSION,
  },
  node: {
    version: process.version,
    compatible: Number(process.versions.node.split(".")[0]) >= 22,
  },
  ai: {
    provider: "deepseek",
    configured: Boolean(process.env.DEEPSEEK_API_KEY?.trim()),
    model: process.env.DEEPSEEK_MODEL ?? "deepseek-v4-flash",
  },
  codex: {
    enabled: codexEnabled,
    version: null,
    appServerConnected: false,
    appServerUserAgent: null,
    threadListReadable: false,
    schemaMethods: {},
    nativePetEvents: false,
    maturity: "experimental",
    error: null,
  },
  hooks: {
    configPath: null,
    targetScript: null,
    scriptPresent: false,
    configured: false,
    configuredEvents: [],
    error: null,
  },
  localVoice: {
    ready: false,
    command: null,
    modelPath: null,
    modelBytes: null,
    modelSha256: null,
    gpu: false,
    error: null,
  },
  platformio: {
    version: null,
    available: false,
    error: null,
  },
  localWhisper: {
    command: process.env.CODEX_DESK_WHISPER_COMMAND ?? "whisper-cli",
    modelPath: process.env.CODEX_DESK_WHISPER_MODEL ?? DEFAULT_WHISPER_MODEL_PATH,
    executable: false,
    modelReady: false,
    error: null,
  },
  firmwareRelease: {
    directory: `dist/firmware/v${DEVICE_FIRMWARE_VERSION}`,
    verified: false,
    factoryImage: null,
    error: null,
  },
  recovery: {
    previousReleaseDirectory: `dist/firmware/v${PREVIOUS_FACTORY_VERSION}`,
    archivedFactoryVerified: false,
    archivedFactoryImage: null,
    normalUpgradePreservesNvs: false,
    error: null,
  },
};

const codexHome = path.resolve(
  process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"),
);
const hookInstallation = await inspectCodexHookInstallation(codexHome);
report.hooks = {
  configPath: hookInstallation.configPath,
  targetScript: hookInstallation.targetScript,
  scriptPresent: hookInstallation.scriptPresent,
  configured: hookInstallation.configured,
  configuredEvents: hookInstallation.configuredEvents,
  error: hookInstallation.error ?? null,
};

try {
  const localVoice = await new LocalSpeechRecognizer().status();
  report.localVoice = {
    ready: localVoice.ready,
    command: localVoice.command ?? null,
    modelPath: localVoice.modelPath ?? null,
    modelBytes: localVoice.modelBytes ?? null,
    modelSha256: localVoice.modelSha256 ?? null,
    gpu: localVoice.gpu ?? false,
    error: localVoice.error ?? null,
  };
} catch (error) {
  report.localVoice.error = error.message;
}

let schemaDirectory = null;
let client = null;
if (codexEnabled) {
  try {
    report.codex.version = run("codex", ["--version"]);
    schemaDirectory = await mkdtemp(path.join(os.tmpdir(), "codex-desk-schema-"));
    run("codex", [
      "app-server",
      "generate-json-schema",
      "--experimental",
      "--out",
      schemaDirectory,
    ]);
    const schemaText = (await readTree(schemaDirectory)).join("\n");
    report.codex.schemaMethods = Object.fromEntries(
      requiredMethods.map((method) => [method, schemaText.includes(method)]),
    );
    const documentedPetMethod = schemaText.match(
      /"(?:pet|pets)\/[A-Za-z0-9._/-]+"/g,
    );
    report.codex.nativePetEvents = Boolean(documentedPetMethod?.length);

    client = new JsonRpcClient();
    const initialized = await client.start();
    const threads = await client.request("thread/list", {
      limit: 1,
      sortKey: "recency_at",
      sortDirection: "desc",
      archived: false,
      useStateDbOnly: true,
    });
    report.codex.appServerConnected = true;
    report.codex.appServerUserAgent = initialized.userAgent ?? null;
    report.codex.threadListReadable = Array.isArray(threads.data);
  } catch (error) {
    report.codex.error = error.message;
  } finally {
    await client?.stop();
    if (schemaDirectory) await rm(schemaDirectory, { recursive: true, force: true });
  }
}

try {
  const pio = resolvePlatformioCommand();
  report.platformio.version = run(pio, ["--version"]);
  report.platformio.available = true;
} catch (error) {
  report.platformio.error = error.message;
}

try {
  run(report.localWhisper.command, ["--version"]);
  report.localWhisper.executable = true;
  await access(report.localWhisper.modelPath, constants.R_OK);
  report.localWhisper.modelReady = true;
} catch (error) {
  report.localWhisper.error = error.message;
}

try {
  const directory = path.join(root, report.firmwareRelease.directory);
  const manifest = await verifyFirmwareRelease(directory);
  report.firmwareRelease.verified = true;
  report.firmwareRelease.factoryImage = {
    file: manifest.factoryImage.file,
    bytes: manifest.factoryImage.bytes,
    sha256: manifest.factoryImage.sha256,
  };
  const updatePlan = createFirmwareWritePlan(manifest);
  report.recovery.normalUpgradePreservesNvs = updatePlan.every((entry) => {
    const component = manifest.components.find((candidate) => candidate.name === entry.name);
    return component && (
      component.offset + component.bytes <= NVS_START || component.offset >= NVS_END
    );
  });
} catch (error) {
  report.firmwareRelease.error = error.message;
}

try {
  report.recovery.archivedFactoryImage = await verifyArchivedFactoryRelease(
    path.join(root, report.recovery.previousReleaseDirectory),
    PREVIOUS_FACTORY_VERSION,
  );
  report.recovery.archivedFactoryVerified = true;
} catch (error) {
  report.recovery.error = error.message;
}

report.ok = Boolean(
  report.node.compatible &&
  report.ai.configured &&
  (!codexEnabled || (
    report.codex.version &&
    report.codex.appServerConnected &&
    report.codex.threadListReadable &&
    requiredMethods.every((method) => report.codex.schemaMethods[method])
  )) &&
  report.localVoice.ready &&
  report.platformio.available &&
  report.localWhisper.executable &&
  report.localWhisper.modelReady &&
  report.firmwareRelease.verified &&
  report.recovery.archivedFactoryVerified &&
  report.recovery.normalUpgradePreservesNvs
);

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.ok) process.exitCode = 1;
