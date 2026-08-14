import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { createReadStream } from "node:fs";
import {
  access,
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { DESKTOP_FRAME } from "../shared/device-protocol.js";

const execFileAsync = promisify(execFile);
const helperSource = fileURLToPath(new URL("./macos-screen-capture-helper.m", import.meta.url));
const helperBundleName = "CodexDeskScreenCapture.app";
const helperExecutableName = "CodexDeskScreenCapture";
const helperBundleIdentifier = "com.codex-desk.bridge.screen-capture";
const pointerLaunchdLabel = "com.codex-desk.pointer";

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function runCompiler(source, target) {
  await new Promise((resolve, reject) => {
    const compiler = spawn(
      "/usr/bin/xcrun",
      [
        "clang",
        "-fobjc-arc",
        "-fblocks",
        "-O",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-mmacosx-version-min=13.0",
        "-framework", "AppKit",
        "-framework", "CoreImage",
        "-framework", "CoreMedia",
        "-framework", "CoreVideo",
        "-framework", "ImageIO",
        "-framework", "ScreenCaptureKit",
        "-framework", "Foundation",
        source,
        "-o", target,
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          ...process.env,
          CLANG_MODULE_CACHE_PATH: path.join(path.dirname(target), "module-cache"),
        },
      },
    );
    let errorOutput = "";
    compiler.stderr.setEncoding("utf8");
    compiler.stderr.on("data", (chunk) => {
      errorOutput += chunk;
    });
    compiler.once("error", reject);
    compiler.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(
        `macOS 屏幕捕获辅助程序编译失败 (${signal ?? code})：${errorOutput.trim()}`,
      ));
    });
  });
}

function helperInfoPlist(token) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>CFBundleDevelopmentRegion</key>",
    "  <string>zh_CN</string>",
    "  <key>CFBundleExecutable</key>",
    `  <string>${helperExecutableName}</string>`,
    "  <key>CFBundleIdentifier</key>",
    `  <string>${helperBundleIdentifier}</string>`,
    "  <key>CFBundleInfoDictionaryVersion</key>",
    "  <string>6.0</string>",
    "  <key>CFBundleName</key>",
    "  <string>Codex Desk 副屏</string>",
    "  <key>CFBundlePackageType</key>",
    "  <string>APPL</string>",
    "  <key>CFBundleShortVersionString</key>",
    "  <string>1.0</string>",
    "  <key>CFBundleVersion</key>",
    `  <string>${token}</string>`,
    "  <key>LSUIElement</key>",
    "  <true/>",
    "  <key>NSScreenCaptureUsageDescription</key>",
    "  <string>Codex Desk 需要捕获用户明确选择的虚拟显示器，并将画面发送到已配对的 Tab5。</string>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

async function runCodesign(bundle) {
  await new Promise((resolve, reject) => {
    const signer = spawn(
      "/usr/bin/codesign",
      ["--force", "--sign", "-", "--identifier", helperBundleIdentifier, bundle],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let errorOutput = "";
    signer.stderr.setEncoding("utf8");
    signer.stderr.on("data", (chunk) => {
      errorOutput += chunk;
    });
    signer.once("error", reject);
    signer.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(
        `macOS 屏幕捕获辅助程序签名失败 (${signal ?? code})：${errorOutput.trim()}`,
      ));
    });
  });
}

export async function buildMacScreenCaptureHelper({
  source = helperSource,
  cacheRoot = path.join(os.homedir(), ".codex-desk", "bin"),
  compile = runCompiler,
  signBundle = runCodesign,
} = {}) {
  const contents = await readFile(source);
  const token = createHash("sha256")
    .update(contents)
    .update(process.arch)
    .digest("hex")
    .slice(0, 16);
  const bundle = path.join(cacheRoot, helperBundleName);
  const binary = path.join(bundle, "Contents", "MacOS", helperExecutableName);
  const marker = path.join(bundle, "Contents", "Resources", "source-hash");
  try {
    if (await exists(binary) && (await readFile(marker, "utf8")).trim() === token) {
      return binary;
    }
  } catch {
    // Rebuild incomplete or stale helper bundles.
  }
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
  const stagingBundle = path.join(cacheRoot, `.${helperBundleName}.${process.pid}.${token}.tmp`);
  const backupBundle = path.join(cacheRoot, `.${helperBundleName}.previous`);
  const stagingContents = path.join(stagingBundle, "Contents");
  const stagingBinary = path.join(stagingContents, "MacOS", helperExecutableName);
  await rm(stagingBundle, { recursive: true, force: true });
  try {
    await mkdir(path.dirname(stagingBinary), { recursive: true, mode: 0o700 });
    await mkdir(path.join(stagingContents, "Resources"), { recursive: true, mode: 0o700 });
    await compile(source, stagingBinary);
    await chmod(stagingBinary, 0o700);
    await writeFile(path.join(stagingContents, "Info.plist"), helperInfoPlist(token), { mode: 0o600 });
    await writeFile(path.join(stagingContents, "Resources", "source-hash"), `${token}\n`, { mode: 0o600 });
    await signBundle(stagingBundle);
    await rm(backupBundle, { recursive: true, force: true });
    try {
      await rename(bundle, backupBundle);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      await rename(stagingBundle, bundle);
    } catch (error) {
      await rename(backupBundle, bundle).catch(() => {});
      throw error;
    }
    await rm(backupBundle, { recursive: true, force: true });
  } catch (error) {
    await rm(stagingBundle, { recursive: true, force: true });
    throw error;
  }
  return binary;
}

function boundedText(value, fallback, maximum = 120) {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim();
  if (!normalized || /[\u0000-\u001f\u007f]/.test(normalized)) return fallback;
  return Array.from(normalized).slice(0, maximum).join("");
}

class LaunchdPointerChild extends EventEmitter {
  #closed = false;
  #stopping = false;
  #watchTimer = null;

  constructor({
    label,
    pid,
    stdout,
    stderr,
    directory,
    runLaunchctl,
    removeDirectory,
    isProcessAlive,
  }) {
    super();
    this.label = label;
    this.pid = pid;
    this.stdout = stdout;
    this.stderr = stderr;
    this.directory = directory;
    this.runLaunchctl = runLaunchctl;
    this.removeDirectory = removeDirectory;
    this.isProcessAlive = isProcessAlive;
    this.onStreamError = (error) => {
      setImmediate(() => {
        if (this.#closed) return;
        this.emit("error", error);
        void this.#remove(1, null);
      });
    };
    stdout.once("error", this.onStreamError);
    stderr.once("error", this.onStreamError);
    this.#watchTimer = setInterval(() => {
      if (this.#closed || this.#stopping) return;
      if (!this.isProcessAlive(this.pid)) void this.#remove(1, null);
    }, 500);
    this.#watchTimer.unref?.();
  }

  kill(signal = "SIGTERM") {
    if (this.#closed || this.#stopping) return false;
    this.#stopping = true;
    void this.#remove(null, signal);
    return true;
  }

  async #remove(code, signal) {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#watchTimer);
    await this.runLaunchctl(["remove", this.label]).catch(() => {});
    this.stdout.off("error", this.onStreamError);
    this.stderr.off("error", this.onStreamError);
    this.stdout.destroy();
    this.stderr.destroy();
    await this.removeDirectory(this.directory).catch(() => {});
    this.emit("exit", code, signal);
  }
}

export async function spawnMacPointerThroughLaunchd(binary, args, {
  label = pointerLaunchdLabel,
  uid = process.getuid?.(),
  makeTempDirectory = () => mkdtemp(path.join(os.tmpdir(), "codex-desk-pointer-")),
  makeFifos = (paths) => execFileAsync("/usr/bin/mkfifo", paths),
  openReadStream = (file) => createReadStream(file),
  runLaunchctl = (launchctlArgs) => execFileAsync(
    "/bin/launchctl",
    launchctlArgs,
    { encoding: "utf8", maxBuffer: 64 * 1024, timeout: 5_000 },
  ),
  removeDirectory = (directory) => rm(directory, { recursive: true, force: true }),
  isProcessAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
} = {}) {
  if (!Number.isInteger(uid) || uid < 0) {
    throw new Error("无法确定 Mac 鼠标辅助程序的用户会话");
  }
  const directory = await makeTempDirectory();
  const stdoutPath = path.join(directory, "stdout");
  const stderrPath = path.join(directory, "stderr");
  let stdout;
  let stderr;
  try {
    await makeFifos([stdoutPath, stderrPath]);
    stdout = openReadStream(stdoutPath);
    stderr = openReadStream(stderrPath);
    await runLaunchctl(["remove", label]).catch(() => {});
    await runLaunchctl([
      "submit",
      "-l", label,
      "-o", stdoutPath,
      "-e", stderrPath,
      "--",
      binary,
      ...args,
    ]);
    const result = await runLaunchctl(["print", `gui/${uid}/${label}`]);
    const pid = Number(/^\s*pid = ([1-9][0-9]*)\s*$/m.exec(result.stdout)?.[1]);
    if (!Number.isSafeInteger(pid)) {
      throw new Error("无法读取 Mac 鼠标辅助程序进程");
    }
    return new LaunchdPointerChild({
      label,
      pid,
      stdout,
      stderr,
      directory,
      runLaunchctl,
      removeDirectory,
      isProcessAlive,
    });
  } catch (error) {
    await runLaunchctl(["remove", label]).catch(() => {});
    stdout?.destroy();
    stderr?.destroy();
    await removeDirectory(directory).catch(() => {});
    throw error;
  }
}

export function parseMacDisplayList(output) {
  let message;
  try {
    message = JSON.parse(String(output ?? "").trim());
  } catch {
    throw new Error("Mac 屏幕捕获辅助程序返回了无效的显示器列表");
  }
  if (message?.type !== "displays" || !Array.isArray(message.displays) || message.displays.length > 32) {
    throw new Error("Mac 屏幕捕获辅助程序返回了无效的显示器列表");
  }
  return message.displays.map((display) => {
    const id = String(display?.id ?? "");
    const width = Number(display?.width);
    const height = Number(display?.height);
    const x = Number(display?.x);
    const y = Number(display?.y);
    if (
      !/^[1-9][0-9]{0,9}$/.test(id) || BigInt(id) > 0xffff_ffffn ||
      !Number.isInteger(width) || width < 1 || width > 16_384 ||
      !Number.isInteger(height) || height < 1 || height > 16_384 ||
      !Number.isFinite(x) || !Number.isFinite(y)
    ) {
      throw new Error("Mac 屏幕捕获辅助程序返回了无效的显示器信息");
    }
    return {
      id,
      name: boundedText(display.name, `显示器 ${id}`),
      width,
      height,
      x: Math.round(x),
      y: Math.round(y),
    };
  });
}

class MacScreenCaptureProcess extends EventEmitter {
  #buffer = Buffer.alloc(0);
  #nextFrameBytes = null;
  #ready = false;
  #stopping = false;
  #closed = false;
  #stderr = "";
  #earlyFrame = null;
  #resolveReady = null;
  #rejectReady = null;

  constructor(child, { maximumFrameBytes = DESKTOP_FRAME.maximumPayloadBytes } = {}) {
    super();
    this.child = child;
    this.maximumFrameBytes = maximumFrameBytes;
    this.onStdout = (chunk) => this.#accept(chunk);
    this.onStderr = (chunk) => {
      if (this.#stderr.length < 8_192) this.#stderr += chunk;
    };
    this.onChildError = (error) => this.#fail(error);
    this.onChildExit = (code, signal) => this.#finish(code, signal);
    child.stdout.on("data", this.onStdout);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", this.onStderr);
    child.once("error", this.onChildError);
    child.once("exit", this.onChildExit);
  }

  async waitUntilReady(timeoutMs = 30_000) {
    if (this.#ready) return;
    if (this.#closed) throw new Error(this.#stderr.trim() || "Mac 屏幕捕获辅助程序已退出");
    await new Promise((resolve, reject) => {
      const resolveReady = () => {
        clearTimeout(timer);
        resolve();
      };
      const rejectReady = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => {
        if (this.#rejectReady !== rejectReady) return;
        this.#resolveReady = null;
        this.#rejectReady = null;
        this.stop();
        reject(new Error("等待 macOS 屏幕捕获授权超时"));
      }, timeoutMs);
      this.#resolveReady = resolveReady;
      this.#rejectReady = rejectReady;
    });
  }

  stop() {
    if (this.#closed || this.#stopping) return;
    this.#stopping = true;
    this.child.kill("SIGTERM");
  }

  #accept(chunk) {
    if (this.#closed || !chunk?.length) return;
    this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)]);
    while (true) {
      if (this.#nextFrameBytes === null) {
        if (this.#buffer.length < 4) return;
        this.#nextFrameBytes = this.#buffer.readUInt32BE(0);
        this.#buffer = this.#buffer.subarray(4);
        if (this.#nextFrameBytes > this.maximumFrameBytes) {
          this.#fail(new Error("Mac 屏幕捕获帧超过大小上限"));
          return;
        }
      }
      if (this.#nextFrameBytes === 0) {
        this.#nextFrameBytes = null;
        if (!this.#ready) {
          this.#ready = true;
          const earlyFrame = this.#earlyFrame;
          this.#earlyFrame = null;
          const resolve = this.#resolveReady;
          this.#resolveReady = null;
          this.#rejectReady = null;
          resolve?.();
          this.emit("ready");
          if (earlyFrame) {
            setImmediate(() => {
              if (!this.#closed && !this.#stopping) this.emit("frame", earlyFrame);
            });
          }
        }
        continue;
      }
      if (this.#buffer.length < this.#nextFrameBytes) return;
      const frame = Buffer.from(this.#buffer.subarray(0, this.#nextFrameBytes));
      this.#buffer = this.#buffer.subarray(this.#nextFrameBytes);
      this.#nextFrameBytes = null;
      if (!this.#ready) {
        this.#earlyFrame = frame;
        continue;
      }
      this.emit("frame", frame);
    }
  }

  #fail(error) {
    if (this.#closed) return;
    const reject = this.#rejectReady;
    this.#resolveReady = null;
    this.#rejectReady = null;
    reject?.(error);
    this.emit("captureError", error);
    this.stop();
  }

  #finish(code, signal) {
    if (this.#closed) return;
    this.#closed = true;
    this.child.stdout.off("data", this.onStdout);
    this.child.stderr.off("data", this.onStderr);
    const detail = this.#stderr.trim().slice(0, 1_000);
    const unexpected = !this.#stopping && code !== 0;
    const error = unexpected
      ? new Error(detail || `Mac 屏幕捕获辅助程序异常退出 (${signal ?? code})`)
      : null;
    const reject = this.#rejectReady;
    this.#resolveReady = null;
    this.#rejectReady = null;
    if (!this.#ready) reject?.(error ?? new Error(detail || "Mac 屏幕捕获辅助程序已退出"));
    if (error) this.emit("captureError", error);
    this.emit("close", { code, signal, error });
  }
}

class MacPointerProcess extends EventEmitter {
  #buffer = "";
  #ready = false;
  #stopping = false;
  #closed = false;
  #stderr = "";
  #resolveReady = null;
  #rejectReady = null;

  constructor(child) {
    super();
    this.child = child;
    this.onStdout = (chunk) => this.#accept(chunk);
    this.onStderr = (chunk) => {
      if (this.#stderr.length < 8_192) this.#stderr += chunk;
    };
    this.onChildError = (error) => this.#fail(error);
    this.onChildExit = (code, signal) => this.#finish(code, signal);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", this.onStdout);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", this.onStderr);
    child.once("error", this.onChildError);
    child.once("exit", this.onChildExit);
  }

  async waitUntilReady(timeoutMs = 5_000) {
    if (this.#ready) return;
    if (this.#closed) throw new Error(this.#stderr.trim() || "Mac 鼠标辅助程序已退出");
    await new Promise((resolve, reject) => {
      const resolveReady = () => {
        clearTimeout(timer);
        resolve();
      };
      const rejectReady = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => {
        if (this.#rejectReady !== rejectReady) return;
        this.#resolveReady = null;
        this.#rejectReady = null;
        this.stop();
        reject(new Error("等待 Mac 鼠标接入超时"));
      }, timeoutMs);
      this.#resolveReady = resolveReady;
      this.#rejectReady = rejectReady;
    });
  }

  stop() {
    if (this.#closed || this.#stopping) return;
    this.#stopping = true;
    this.child.kill("SIGTERM");
  }

  #accept(chunk) {
    if (this.#closed || !chunk) return;
    this.#buffer += chunk;
    if (this.#buffer.length > 8_192) {
      this.#fail(new Error("Mac 鼠标辅助程序输出超过大小上限"));
      return;
    }
    while (true) {
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.#fail(new Error("Mac 鼠标辅助程序返回了无效数据"));
        return;
      }
      if (message?.type === "ready" && Object.keys(message).length === 1) {
        if (!this.#ready) {
          this.#ready = true;
          const resolve = this.#resolveReady;
          this.#resolveReady = null;
          this.#rejectReady = null;
          resolve?.();
          this.emit("ready");
        }
        continue;
      }
      if (
        message?.type !== "pointer" || !this.#ready ||
        Object.keys(message).some((key) => !["type", "x", "y", "buttons", "inside", "scroll"].includes(key)) ||
        ![5, 6].includes(Object.keys(message).length) ||
        !Number.isInteger(message.x) || message.x < 0 || message.x >= DESKTOP_FRAME.width ||
        !Number.isInteger(message.y) || message.y < 0 || message.y >= DESKTOP_FRAME.height ||
        !Number.isInteger(message.buttons) || message.buttons < 0 || message.buttons > 1 ||
        (message.scroll !== undefined && (
          !Number.isInteger(message.scroll) || message.scroll < -32 || message.scroll > 32
        )) ||
        typeof message.inside !== "boolean" ||
        (!message.inside && (message.buttons !== 0 || (message.scroll ?? 0) !== 0))
      ) {
        this.#fail(new Error("Mac 鼠标辅助程序返回了无效坐标"));
        return;
      }
      this.emit("pointer", {
        x: message.x,
        y: message.y,
        buttons: message.buttons,
        inside: message.inside,
        ...(message.scroll ? { scroll: message.scroll } : {}),
      });
    }
  }

  #fail(error) {
    if (this.#closed) return;
    const reject = this.#rejectReady;
    this.#resolveReady = null;
    this.#rejectReady = null;
    reject?.(error);
    this.emit("pointerError", error);
    this.stop();
  }

  #finish(code, signal) {
    if (this.#closed) return;
    this.#closed = true;
    this.child.stdout.off("data", this.onStdout);
    this.child.stderr.off("data", this.onStderr);
    const detail = this.#stderr.trim().slice(0, 1_000);
    const unexpected = !this.#stopping && code !== 0;
    const error = unexpected
      ? new Error(detail || `Mac 鼠标辅助程序异常退出 (${signal ?? code})`)
      : null;
    const reject = this.#rejectReady;
    this.#resolveReady = null;
    this.#rejectReady = null;
    if (!this.#ready) reject?.(error ?? new Error(detail || "Mac 鼠标辅助程序已退出"));
    if (error) this.emit("pointerError", error);
    this.emit("close", { code, signal, error });
  }
}

export class MacosScreenCapture {
  #captures = new Set();
  #pointers = new Set();

  constructor({
    enabled = process.platform === "darwin",
    buildHelper = buildMacScreenCaptureHelper,
    runList = (binary) => execFileAsync(binary, ["--list"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024,
      timeout: 30_000,
    }),
    spawnCapture = (binary, args) => spawn(binary, args, {
      stdio: ["ignore", "pipe", "pipe"],
    }),
    spawnPointer = process.platform === "darwin" ? spawnMacPointerThroughLaunchd : null,
  } = {}) {
    this.enabled = enabled;
    this.buildHelper = buildHelper;
    this.runList = runList;
    this.spawnCapture = spawnCapture;
    this.spawnPointer = spawnPointer ?? spawnCapture;
  }

  async listDisplays() {
    if (!this.enabled) throw new Error("副屏捕获仅支持 macOS");
    const binary = await this.buildHelper();
    try {
      const result = await this.runList(binary);
      return parseMacDisplayList(result?.stdout ?? result);
    } catch (error) {
      const detail = typeof error.stderr === "string" ? error.stderr.trim().slice(0, 500) : "";
      throw new Error(detail || `无法读取 Mac 显示器：${error.message}`);
    }
  }

  async startCapture({
    displayId,
    width = DESKTOP_FRAME.width,
    height = DESKTOP_FRAME.height,
    fps = 15,
    quality = 0.65,
  } = {}) {
    if (!this.enabled) throw new Error("副屏捕获仅支持 macOS");
    if (
      typeof displayId !== "string" || !/^[1-9][0-9]{0,9}$/.test(displayId) ||
      BigInt(displayId) > 0xffff_ffffn ||
      width !== DESKTOP_FRAME.width || height !== DESKTOP_FRAME.height ||
      !Number.isInteger(fps) || fps < 5 || fps > 30 ||
      !Number.isFinite(quality) || quality < 0.30 || quality > 0.85
    ) {
      throw new TypeError("副屏捕获参数无效");
    }
    const binary = await this.buildHelper();
    const child = this.spawnCapture(binary, [
      "--capture",
      displayId,
      String(width),
      String(height),
      String(fps),
      quality.toFixed(2),
    ]);
    const capture = new MacScreenCaptureProcess(child);
    this.#captures.add(capture);
    capture.once("close", () => this.#captures.delete(capture));
    try {
      await capture.waitUntilReady();
      return capture;
    } catch (error) {
      capture.stop();
      throw error;
    }
  }

  async startPointer({ displayId, fps = 45 } = {}) {
    if (!this.enabled) throw new Error("鼠标接入仅支持 macOS");
    if (
      typeof displayId !== "string" || !/^[1-9][0-9]{0,9}$/.test(displayId) ||
      BigInt(displayId) > 0xffff_ffffn ||
      !Number.isInteger(fps) || fps < 15 || fps > 60
    ) {
      throw new TypeError("鼠标接入参数无效");
    }
    const binary = await this.buildHelper();
    const child = await this.spawnPointer(binary, ["--pointer", displayId, String(fps)]);
    const pointer = new MacPointerProcess(child);
    this.#pointers.add(pointer);
    pointer.once("close", () => this.#pointers.delete(pointer));
    try {
      await pointer.waitUntilReady();
      return pointer;
    } catch (error) {
      pointer.stop();
      throw error;
    }
  }

  close() {
    for (const capture of this.#captures) capture.stop();
    this.#captures.clear();
    for (const pointer of this.#pointers) pointer.stop();
    this.#pointers.clear();
  }
}
