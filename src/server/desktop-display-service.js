import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { DESKTOP_FRAME } from "../shared/device-protocol.js";

const MAX_RESTART_ATTEMPTS = 8;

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
  #restartTimer = null;
  #restartAttempts = 0;

  constructor({
    hub,
    captureProvider,
    streamIdFactory = createStreamId,
    now = Date.now,
    restartDelayMs = 1_500,
  } = {}) {
    super();
    if (!hub || !captureProvider || !Number.isInteger(restartDelayMs) || restartDelayMs < 1) {
      throw new TypeError("DesktopDisplayService requires a device hub and capture provider");
    }
    this.hub = hub;
    this.captureProvider = captureProvider;
    this.streamIdFactory = streamIdFactory;
    this.now = now;
    this.restartDelayMs = restartDelayMs;
    this.onPointerLost = (details) => {
      if (
        !this.#active ||
        details.deviceId !== this.#active.deviceId ||
        details.streamId !== this.#active.streamId
      ) return;
      this.#restartAttempts = 0;
      void this.#fail(
        new Error(details.error || "鼠标设备链路已断开"),
        { stopDevice: false },
      ).then(() => {
        const device = this.hub.listDevices?.()
          .find((candidate) => candidate.deviceId === details.deviceId);
        if (device?.connected) return this.#restartDesired(details.deviceId);
        return undefined;
      });
    };
    this.onDeviceConnected = (details) => {
      if (!["usb", "wifi", "ble"].includes(details?.transport)) return;
      this.#clearRestartTimer();
      this.#restartAttempts = 0;
      void this.#restartDesired(details?.deviceId);
    };
    this.hub.on("pointerInputLost", this.onPointerLost);
    this.hub.on("deviceConnected", this.onDeviceConnected);
  }

  status() {
    return {
      available: this.captureProvider.enabled === true,
      mode: "pointer",
      state: this.#state,
      deviceId: this.#active?.deviceId ?? null,
      displayId: this.#active?.display.id ?? null,
      displayName: this.#active?.display.name ?? null,
      width: this.#active ? DESKTOP_FRAME.width : null,
      height: this.#active ? DESKTOP_FRAME.height : null,
      fps: this.#active?.fps ?? null,
      transport: this.#active?.transport ?? null,
      eventsSent: this.#active?.eventsSent ?? 0,
      eventsDropped: this.#active?.eventsDropped ?? 0,
      framesSent: 0,
      framesDropped: 0,
      startedAt: this.#active?.startedAt ?? null,
      error: this.#error,
    };
  }

  async listDisplays() {
    return this.captureProvider.listDisplays();
  }

  async start({ deviceId, displayId, fps = 45 } = {}) {
    if (
      typeof deviceId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(deviceId) ||
      typeof displayId !== "string" || !/^[1-9][0-9]{0,9}$/.test(displayId) ||
      !Number.isInteger(fps) || fps < 15 || fps > 60
    ) {
      throw new TypeError("鼠标接入参数无效");
    }
    if (!["idle", "failed"].includes(this.#state) || this.#active) {
      const error = new Error("鼠标接入正在启动、运行或停止");
      error.code = "DISPLAY_STATE_CONFLICT";
      throw error;
    }
    if (!this.#restarting) {
      this.#clearRestartTimer();
      this.#restartAttempts = 0;
      this.#desired = null;
    }
    this.#state = "starting";
    this.#error = null;
    const streamId = this.streamIdFactory();
    if (typeof streamId !== "string" || !/^[a-f0-9]{16}$/.test(streamId) || streamId === "0000000000000000") {
      this.#state = "failed";
      this.#error = "无法创建安全的鼠标会话";
      throw new Error(this.#error);
    }
    let deviceStarted = false;
    try {
      const displays = await this.listDisplays();
      const display = displays.find((candidate) => candidate.id === displayId);
      if (!display) throw new TypeError("选择的 Mac 显示器不存在，请刷新后重试");
      if (display.width !== DESKTOP_FRAME.width || display.height !== DESKTOP_FRAME.height) {
        throw new TypeError("鼠标接入要求选择 1280 × 720 的 Tab5 虚拟显示器");
      }
      const deviceStream = await this.hub.startPointerInput(deviceId, {
        streamId,
        fps,
        width: DESKTOP_FRAME.width,
        height: DESKTOP_FRAME.height,
      });
      deviceStarted = true;
      const effectiveFps = deviceStream?.fps ?? fps;
      const pointer = await this.captureProvider.startPointer({
        displayId,
        fps: effectiveFps,
      });
      const active = {
        pointer,
        deviceId,
        display,
        fps: effectiveFps,
        streamId,
        transport: deviceStream?.transport ?? null,
        eventsSent: 0,
        eventsDropped: 0,
        startedAt: this.now(),
      };
      active.onPointer = (event) => this.#sendPointer(active, event);
      active.onPointerError = (error) => void this.#fail(error);
      active.onClose = () => {
        if (this.#active === active && this.#state === "running") {
          void this.#fail(new Error("Mac 鼠标监听已停止"));
        }
      };
      pointer.on("pointer", active.onPointer);
      pointer.on("pointerError", active.onPointerError);
      pointer.once("close", active.onClose);
      this.#active = active;
      this.#desired = { deviceId, displayId, fps };
      this.#clearRestartTimer();
      this.#restartAttempts = 0;
      this.#state = "running";
      this.emit("change", this.status());
      return this.status();
    } catch (error) {
      if (deviceStarted) {
        await this.hub.stopPointerInput(deviceId, streamId).catch(() => {});
      }
      this.#state = "failed";
      this.#error = String(error.message || error).slice(0, 500);
      this.emit("change", this.status());
      throw error;
    }
  }

  async stop() {
    this.#clearRestartTimer();
    this.#restartAttempts = 0;
    this.#desired = null;
    const active = this.#active;
    if (!active) {
      this.#state = "idle";
      this.#error = null;
      return { ...this.status(), stopped: false };
    }
    this.#state = "stopping";
    this.#detachPointer(active);
    active.pointer.stop();
    this.#active = null;
    try {
      const result = await this.hub.stopPointerInput(active.deviceId, active.streamId);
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
    this.hub.off("pointerInputLost", this.onPointerLost);
    this.hub.off("deviceConnected", this.onDeviceConnected);
    this.captureProvider.close();
  }

  #sendPointer(active, pointer) {
    if (this.#active !== active || this.#state !== "running") return;
    try {
      const result = this.hub.sendPointerInput(active.deviceId, active.streamId, pointer);
      if (result.sent) active.eventsSent += 1;
      else active.eventsDropped += 1;
    } catch (error) {
      void this.#fail(error);
    }
  }

  async #fail(error, { stopDevice = true } = {}) {
    const active = this.#active;
    if (!active || ["failed", "stopping"].includes(this.#state)) return;
    this.#state = "failed";
    this.#error = String(error?.message || error || "鼠标接入已停止").slice(0, 500);
    this.#detachPointer(active);
    active.pointer.stop();
    this.#active = null;
    if (stopDevice) {
      await this.hub.stopPointerInput(active.deviceId, active.streamId).catch(() => {});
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
      this.emit("diagnostic", "鼠标接入已在设备重连后自动恢复");
    } catch (error) {
      this.emit(
        "diagnostic",
        `鼠标接入自动恢复失败：${String(error?.message || error).slice(0, 300)}`,
      );
      this.#scheduleRestart(deviceId);
    } finally {
      this.#restarting = false;
    }
  }

  #scheduleRestart(deviceId) {
    const desired = this.#desired;
    const connected = this.hub.listDevices?.()
      .some((candidate) => candidate.deviceId === deviceId && candidate.connected);
    if (
      this.#restartTimer ||
      !desired ||
      desired.deviceId !== deviceId ||
      !connected ||
      this.#restartAttempts >= MAX_RESTART_ATTEMPTS
    ) return;
    this.#restartAttempts += 1;
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      void this.#restartDesired(deviceId);
    }, this.restartDelayMs);
    this.#restartTimer.unref?.();
  }

  #clearRestartTimer() {
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
  }

  #detachPointer(active) {
    active.pointer.off("pointer", active.onPointer);
    active.pointer.off("pointerError", active.onPointerError);
    active.pointer.off("close", active.onClose);
  }
}
