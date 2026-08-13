import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { DESKTOP_FRAME } from "../shared/device-protocol.js";

function createStreamId() {
  let value = "0000000000000000";
  while (value === "0000000000000000") value = randomBytes(8).toString("hex");
  return value;
}

export class DesktopDisplayService extends EventEmitter {
  #active = null;
  #state = "idle";
  #error = null;
  #desired = null;
  #restarting = false;

  constructor({ hub, captureProvider, streamIdFactory = createStreamId, now = Date.now } = {}) {
    super();
    if (!hub || !captureProvider) {
      throw new TypeError("DesktopDisplayService requires a device hub and capture provider");
    }
    this.hub = hub;
    this.captureProvider = captureProvider;
    this.streamIdFactory = streamIdFactory;
    this.now = now;
    this.onStreamLost = (details) => {
      if (
        !this.#active ||
        details.deviceId !== this.#active.deviceId ||
        details.streamId !== this.#active.streamId
      ) return;
      void this.#fail(new Error(details.error || "副屏设备链路已断开"), { stopDevice: false });
    };
    this.onDeviceConnected = (details) => {
      if (!["usb", "wifi"].includes(details?.transport)) return;
      void this.#restartDesired(details?.deviceId);
    };
    this.hub.on("desktopStreamLost", this.onStreamLost);
    this.hub.on("deviceConnected", this.onDeviceConnected);
  }

  status() {
    return {
      available: this.captureProvider.enabled === true,
      state: this.#state,
      deviceId: this.#active?.deviceId ?? null,
      displayId: this.#active?.display.id ?? null,
      displayName: this.#active?.display.name ?? null,
      width: this.#active ? DESKTOP_FRAME.width : null,
      height: this.#active ? DESKTOP_FRAME.height : null,
      fps: this.#active?.fps ?? null,
      transport: this.#active?.transport ?? null,
      framesSent: this.#active?.framesSent ?? 0,
      framesDropped: this.#active?.framesDropped ?? 0,
      startedAt: this.#active?.startedAt ?? null,
      error: this.#error,
    };
  }

  async listDisplays() {
    return this.captureProvider.listDisplays();
  }

  async start({ deviceId, displayId, fps = 15 } = {}) {
    if (
      typeof deviceId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(deviceId) ||
      typeof displayId !== "string" || !/^[1-9][0-9]{0,9}$/.test(displayId) ||
      !Number.isInteger(fps) || fps < 5 || fps > 30
    ) {
      throw new TypeError("副屏启动参数无效");
    }
    if (!["idle", "failed"].includes(this.#state) || this.#active) {
      const error = new Error("副屏正在启动、运行或停止");
      error.code = "DISPLAY_STATE_CONFLICT";
      throw error;
    }
    if (!this.#restarting) this.#desired = null;
    this.#state = "starting";
    this.#error = null;
    const streamId = this.streamIdFactory();
    if (typeof streamId !== "string" || !/^[a-f0-9]{16}$/.test(streamId) || streamId === "0000000000000000") {
      this.#state = "failed";
      this.#error = "无法创建安全的副屏会话";
      throw new Error(this.#error);
    }
    let deviceStarted = false;
    try {
      const displays = await this.listDisplays();
      const display = displays.find((candidate) => candidate.id === displayId);
      if (!display) throw new TypeError("选择的 Mac 显示器不存在，请刷新后重试");
      const deviceStream = await this.hub.startDesktopStream(deviceId, {
        streamId,
        fps,
        width: DESKTOP_FRAME.width,
        height: DESKTOP_FRAME.height,
      });
      deviceStarted = true;
      const capture = await this.captureProvider.startCapture({
        displayId,
        width: DESKTOP_FRAME.width,
        height: DESKTOP_FRAME.height,
        fps,
        quality: 0.65,
      });
      const active = {
        capture,
        deviceId,
        display,
        fps,
        streamId,
        transport: deviceStream?.transport ?? null,
        framesSent: 0,
        framesDropped: 0,
        startedAt: this.now(),
      };
      active.onFrame = (jpeg) => this.#sendFrame(active, jpeg);
      active.onCaptureError = (error) => void this.#fail(error);
      active.onClose = () => {
        if (this.#active === active && this.#state === "running") {
          void this.#fail(new Error("Mac 屏幕捕获已停止"));
        }
      };
      capture.on("frame", active.onFrame);
      capture.on("captureError", active.onCaptureError);
      capture.once("close", active.onClose);
      this.#active = active;
      this.#desired = { deviceId, displayId, fps };
      this.#state = "running";
      this.emit("change", this.status());
      return this.status();
    } catch (error) {
      if (deviceStarted) {
        await this.hub.stopDesktopStream(deviceId, streamId).catch(() => {});
      }
      this.#state = "failed";
      this.#error = String(error.message || error).slice(0, 500);
      this.emit("change", this.status());
      throw error;
    }
  }

  async stop() {
    this.#desired = null;
    const active = this.#active;
    if (!active) {
      this.#state = "idle";
      this.#error = null;
      return { ...this.status(), stopped: false };
    }
    this.#state = "stopping";
    this.#detachCapture(active);
    active.capture.stop();
    this.#active = null;
    try {
      const result = await this.hub.stopDesktopStream(active.deviceId, active.streamId);
      this.#state = "idle";
      this.#error = null;
      this.emit("change", this.status());
      return { ...this.status(), stopped: result.stopped };
    } catch (error) {
      this.#state = "failed";
      this.#error = String(error.message || error).slice(0, 500);
      this.emit("change", this.status());
      throw error;
    }
  }

  async close() {
    await this.stop().catch(() => {});
    this.hub.off("desktopStreamLost", this.onStreamLost);
    this.hub.off("deviceConnected", this.onDeviceConnected);
    this.captureProvider.close();
  }

  #sendFrame(active, jpeg) {
    if (this.#active !== active || this.#state !== "running") return;
    try {
      const result = this.hub.sendDesktopFrame(active.deviceId, active.streamId, jpeg);
      if (result.sent) active.framesSent += 1;
      else active.framesDropped += 1;
    } catch (error) {
      void this.#fail(error);
    }
  }

  async #fail(error, { stopDevice = true } = {}) {
    const active = this.#active;
    if (!active || ["failed", "stopping"].includes(this.#state)) return;
    this.#state = "failed";
    this.#error = String(error?.message || error || "副屏已停止").slice(0, 500);
    this.#detachCapture(active);
    active.capture.stop();
    this.#active = null;
    if (stopDevice) {
      await this.hub.stopDesktopStream(active.deviceId, active.streamId).catch(() => {});
    }
    this.emit("change", this.status());
    this.emit("diagnostic", this.#error);
  }

  async #restartDesired(deviceId) {
    const desired = this.#desired;
    if (
      this.#restarting ||
      !desired ||
      desired.deviceId !== deviceId ||
      this.#active ||
      !["idle", "failed"].includes(this.#state)
    ) return;
    this.#restarting = true;
    try {
      await this.start(desired);
      this.emit("diagnostic", "USB 副屏已在设备重连后自动恢复");
    } catch (error) {
      this.emit(
        "diagnostic",
        `副屏自动恢复失败：${String(error?.message || error).slice(0, 300)}`,
      );
    } finally {
      this.#restarting = false;
    }
  }

  #detachCapture(active) {
    active.capture.off("frame", active.onFrame);
    active.capture.off("captureError", active.onCaptureError);
    active.capture.off("close", active.onClose);
  }
}
