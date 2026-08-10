import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFirmwareWritePlan,
  verifyFirmwareRelease,
} from "../src/server/firmware-release.js";
import { DEVICE_FIRMWARE_VERSION } from "../src/shared/device-protocol.js";
import { resolvePlatformioCommand } from "./platformio-command.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arguments_ = process.argv.slice(2);
const ARCHIVED_RECOVERY_VERSIONS = new Set(["0.3.0"]);

function option(name) {
  const index = arguments_.indexOf(name);
  return index === -1 ? null : arguments_[index + 1];
}

const port = option("--port");
const baud = Number(option("--baud") ?? 57600);
const releaseRoot = path.resolve(
  option("--release") ??
  path.join(root, "dist", "firmware", `v${DEVICE_FIRMWARE_VERSION}`),
);
const erase = arguments_.includes("--erase");
if (
  !port ||
  port.startsWith("-") ||
  port.length > 256 ||
  ![57600, 115200, 230400, 460800, 921600].includes(baud) ||
  arguments_.some((value, index) =>
    ["--port", "--release", "--baud"].includes(value) && !arguments_[index + 1])
) {
  throw new Error(
    "用法：npm run flash:firmware -- --port /dev/cu.usbmodemXXXX " +
    `[--release dist/firmware/v${DEVICE_FIRMWARE_VERSION}] ` +
    "[--baud 57600|115200|230400|460800|921600] [--erase]",
  );
}

const rawManifest = await readFile(path.join(releaseRoot, "manifest.json"));
if (rawManifest.length > 256 * 1024) throw new Error("固件发布清单过大");
const declaredVersion = JSON.parse(rawManifest.toString("utf8"))?.firmwareVersion;
if (declaredVersion !== DEVICE_FIRMWARE_VERSION) {
  if (!erase) throw new Error("旧版固件只允许使用 --erase 进行完整恢复");
  if (!ARCHIVED_RECOVERY_VERSIONS.has(declaredVersion)) {
    throw new Error("固件版本不在允许的恢复基线中");
  }
}
const manifest = await verifyFirmwareRelease(releaseRoot, {
  expectedFirmwareVersion: declaredVersion,
});
const platformioRoot = process.env.PLATFORMIO_CORE_DIR ??
  path.join(os.homedir(), ".platformio");
const esptoolPackage = path.join(platformioRoot, "packages", "tool-esptoolpy");
const pio = resolvePlatformioCommand();

function runEsptool(args) {
  const result = spawnSync(pio, [
    "pkg",
    "exec",
    "--package",
    esptoolPackage,
    "--",
    "esptool.py",
    "--chip",
    "esp32p4",
    "--port",
    port,
    ...args,
  ], {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      PLATFORMIO_SETTING_ENABLE_TELEMETRY: "no",
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Tab5 烧录失败");
}

if (erase) runEsptool(["erase-flash"]);
const writePlan = createFirmwareWritePlan(manifest, {
  erase,
  expectedFirmwareVersion: declaredVersion,
});
runEsptool([
  "--baud",
  String(baud),
  "write-flash",
  "--no-compress",
  "--flash-mode",
  "qio",
  "--flash-freq",
  "80m",
  "--flash-size",
  "16MB",
  ...writePlan.flatMap((entry) => [
    `0x${entry.offset.toString(16)}`,
    path.join(releaseRoot, entry.file),
  ]),
]);
process.stdout.write(
  `Tab5 已${erase ? "完整恢复" : "普通升级"}到固件 ${manifest.firmwareVersion}；` +
  `${erase ? "配对凭据和 Wi-Fi 已清除" : "NVS 配对与 Wi-Fi 设置已保留"}。\n`,
);
