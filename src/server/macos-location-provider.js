import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildMacBleHelper } from "./transports/macos-ble-device-manager.js";

const execFileAsync = promisify(execFile);

async function readLocationFromHelper(binary) {
  try {
    return await execFileAsync(binary, ["--location"], {
      encoding: "utf8",
      maxBuffer: 16 * 1024,
      timeout: 30_000,
    });
  } catch (error) {
    if (typeof error.stdout === "string" && error.stdout.trim()) {
      return { stdout: error.stdout, stderr: error.stderr ?? "" };
    }
    throw new Error(`Mac 定位辅助程序不可用：${error.message}`);
  }
}

function parseLocationOutput(output) {
  const lines = String(output ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1 || lines[0].length > 8_192) {
    throw new Error("Mac 定位辅助程序返回了无效响应");
  }
  let message;
  try {
    message = JSON.parse(lines[0]);
  } catch {
    throw new Error("Mac 定位辅助程序返回了无效响应");
  }
  if (message?.type === "location-error") {
    const detail = typeof message.message === "string" ? message.message.trim().slice(0, 240) : "定位失败";
    throw new Error(detail || "定位失败");
  }
  const latitude = Number(message?.latitude);
  const longitude = Number(message?.longitude);
  if (message?.type !== "location" || !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error("Mac 定位辅助程序返回了无效坐标");
  }
  const candidateLabel = typeof message.locationLabel === "string"
    ? message.locationLabel.trim()
    : "";
  const locationLabel = candidateLabel && !/[\u0000-\u001f\u007f]/.test(candidateLabel)
    ? candidateLabel.slice(0, 64)
    : "当前位置";
  return {
    locationLabel,
    latitude: Math.round(latitude * 100_000) / 100_000,
    longitude: Math.round(longitude * 100_000) / 100_000,
  };
}

export class MacosLocationProvider {
  constructor({
    enabled = process.platform === "darwin",
    buildHelper = buildMacBleHelper,
    readLocation = readLocationFromHelper,
  } = {}) {
    this.enabled = enabled;
    this.buildHelper = buildHelper;
    this.readLocation = readLocation;
  }

  async current() {
    if (!this.enabled) throw new Error("自动定位仅支持 macOS");
    const binary = await this.buildHelper();
    const result = await this.readLocation(binary);
    return parseLocationOutput(result?.stdout ?? result);
  }
}

export { parseLocationOutput };
