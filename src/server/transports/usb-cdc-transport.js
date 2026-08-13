import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { DESKTOP_FRAME, serializeEnvelope } from "../../shared/device-protocol.js";
import { JsonLineTransport } from "./json-line-transport.js";

const execFileAsync = promisify(execFile);
const USB_DEVICE_NAME = /^(?:cu\.usbmodem[a-zA-Z0-9._-]*|ttyACM[0-9]+|ttyUSB[0-9]+)$/;
const USB_STARTUP_DRAIN_MS = 850;
export const USB_CDC_BAUD_RATE = 921_600;
const USB_BINARY_MAGIC = "CDUB";
const USB_BINARY_HEADER_BYTES = 8;
const USB_BINARY_CHUNK_BYTES = 1_024;
const USB_BINARY_CHUNK_DELAY_MS = 2;
const MAX_USB_BINARY_BYTES = DESKTOP_FRAME.headerBytes + DESKTOP_FRAME.maximumPayloadBytes;

export function encodeUsbBinaryFrame(payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? []);
  if (!data.length || data.length > MAX_USB_BINARY_BYTES) {
    throw new Error("USB binary frame exceeds the payload limit");
  }
  const packet = Buffer.allocUnsafe(USB_BINARY_HEADER_BYTES + data.length);
  packet.write(USB_BINARY_MAGIC, 0, 4, "ascii");
  packet.writeUInt32BE(data.length, 4);
  data.copy(packet, USB_BINARY_HEADER_BYTES);
  return packet;
}

export async function listUsbCdcPorts() {
  const entries = await readdir("/dev", { withFileTypes: true });
  return entries
    .filter((entry) => !entry.isSymbolicLink() && USB_DEVICE_NAME.test(entry.name))
    .map((entry) => `/dev/${entry.name}`)
    .sort();
}

async function configureRawTerminal(devicePath) {
  if (!["darwin", "linux"].includes(process.platform)) return;
  const flag = process.platform === "darwin" ? "-f" : "-F";
  await execFileAsync("stty", [
    flag,
    devicePath,
    "raw",
    "-echo",
    String(USB_CDC_BAUD_RATE),
  ], {
    timeout: 3_000,
    windowsHide: true,
  });
}

export class UsbCdcTransport extends JsonLineTransport {
  constructor({
    handle,
    readable,
    writable,
    devicePath,
    closeHandle = () => handle.close(),
    binaryChunkDelayMs = USB_BINARY_CHUNK_DELAY_MS,
  }) {
    super({
      readable,
      writable,
      kind: "usb",
      synchronizeAtNewline: true,
    });
    this.handle = handle;
    this.devicePath = devicePath;
    this.readableStream = readable;
    this.writableStream = writable;
    this.closeHandle = closeHandle;
    this.binaryChunkDelayMs = binaryChunkDelayMs;
    this.outputQueue = [];
    this.outputPumping = false;
    this.awaitingBinaryFrameId = null;
  }

  static async open(devicePath, { configure = configureRawTerminal } = {}) {
    if (typeof devicePath !== "string" || !devicePath.startsWith("/dev/") || !USB_DEVICE_NAME.test(devicePath.slice(5))) {
      throw new Error("USB CDC device path is not allowed");
    }
    const [linkInfo, resolved] = await Promise.all([lstat(devicePath), realpath(devicePath)]);
    if (linkInfo.isSymbolicLink() || resolved !== devicePath) throw new Error("USB CDC device path must not be a symlink");
    const info = await stat(devicePath);
    if (!info.isCharacterDevice()) throw new Error("USB CDC path is not a character device");
    const handle = await open(devicePath, "r+");
    try {
      // macOS may restore the tty default when the device is opened. Keep the
      // actual Bridge descriptor alive before applying the video-capable rate.
      await configure(devicePath);
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    const readable = handle.createReadStream({ autoClose: false });
    const writable = handle.createWriteStream({ autoClose: false });
    const transport = new UsbCdcTransport({ handle, readable, writable, devicePath });
    const ignoreStartupTransportError = () => {};
    transport.on("error", ignoreStartupTransportError);
    try {
      // A device can still be finishing a frame from the previous host session.
      // Drain it before the wake byte asks firmware to restart its handshake.
      await new Promise((resolve) => setTimeout(resolve, USB_STARTUP_DRAIN_MS));
      await handle.write("\n");
      if (!transport.open) throw new Error("USB CDC transport closed during startup");
      return transport;
    } catch (error) {
      transport.close();
      throw error;
    } finally {
      transport.off("error", ignoreStartupTransportError);
    }
  }

  wakeDevice() {
    if (!this.open || this.writableStream.writable === false) return;
    if (this.outputPumping || this.outputQueue.length > 0 || this.awaitingBinaryFrameId !== null) {
      this.#enqueueOutput({ data: Buffer.from("\n"), binary: false, frameId: null });
      return;
    }
    if (typeof this.handle?.write === "function") {
      this.handle.write("\n")
        .catch((error) => this.emit("diagnostic", error.message));
      return;
    }
    this.writableStream.write("\n");
  }

  send(envelope) {
    if (!this.open || this.writableStream.destroyed === true || this.writableStream.writable === false) {
      throw new Error("USB transport is closed");
    }
    this.#enqueueOutput({
      data: Buffer.from(`${serializeEnvelope(envelope, "usb")}\n`),
      binary: false,
      frameId: null,
    });
  }

  sendBinary(payload) {
    if (!this.open || this.writableStream.destroyed === true || this.writableStream.writable === false) {
      throw new Error("USB transport is closed");
    }
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? []);
    if (
      this.awaitingBinaryFrameId !== null ||
      data.length < DESKTOP_FRAME.headerBytes + 4 ||
      data.subarray(0, 4).toString("ascii") !== DESKTOP_FRAME.magic
    ) return false;
    const frameId = data.readUInt32BE(16);
    if (frameId < 1) return false;
    this.awaitingBinaryFrameId = frameId;
    this.#enqueueOutput({
      data: encodeUsbBinaryFrame(data),
      binary: true,
      frameId,
    });
    return true;
  }

  acknowledgeBinaryFrame(frameId) {
    if (!Number.isInteger(frameId) || frameId !== this.awaitingBinaryFrameId) return false;
    this.awaitingBinaryFrameId = null;
    this.emit("binaryAcknowledged", frameId);
    return true;
  }

  #enqueueOutput(item) {
    this.outputQueue.push(item);
    void this.#pumpOutput();
  }

  async #pumpOutput() {
    if (this.outputPumping || !this.open) return;
    this.outputPumping = true;
    try {
      while (this.open && this.outputQueue.length > 0) {
        const item = this.outputQueue.shift();
        const chunkBytes = item.binary ? USB_BINARY_CHUNK_BYTES : item.data.length;
        for (let offset = 0; offset < item.data.length; offset += chunkBytes) {
          const chunk = item.data.subarray(offset, Math.min(offset + chunkBytes, item.data.length));
          await new Promise((resolve, reject) => {
            this.writableStream.write(chunk, (error) => error ? reject(error) : resolve());
          });
          if (item.binary && this.binaryChunkDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.binaryChunkDelayMs));
          }
        }
        if (item.binary) this.emit("binaryWritten", item.frameId);
      }
    } catch (error) {
      if (this.open) this.emit("error", error);
    } finally {
      this.outputPumping = false;
      if (this.open && this.outputQueue.length > 0) void this.#pumpOutput();
    }
  }

  close() {
    if (!this.open) return;
    this.outputQueue = [];
    this.awaitingBinaryFrameId = null;
    this.readableStream.on("error", () => {});
    this.writableStream.on("error", () => {});
    super.close();
    this.readableStream.destroy();
    this.writableStream.destroy();
    Promise.resolve(this.closeHandle())
      .catch((error) => this.emit("diagnostic", error.message));
  }
}

export class UsbDeviceManager extends EventEmitter {
  #transports = new Map();
  #timer = null;

  constructor({
    hub,
    explicitPaths = [],
    autoDiscover = false,
    pollIntervalMs = 2_000,
    listPorts = listUsbCdcPorts,
    openTransport = (devicePath) => UsbCdcTransport.open(devicePath),
  } = {}) {
    super();
    if (!hub) throw new TypeError("UsbDeviceManager requires a DeviceHub");
    this.hub = hub;
    this.explicitPaths = [...new Set(explicitPaths)];
    this.autoDiscover = autoDiscover;
    this.pollIntervalMs = pollIntervalMs;
    this.listPorts = listPorts;
    this.openTransport = openTransport;
  }

  async start() {
    await this.scan();
    this.#timer = setInterval(() => {
      this.scan().catch((error) => this.emit("diagnostic", error.message));
    }, this.pollIntervalMs);
    this.#timer.unref?.();
  }

  async scan() {
    const paths = new Set(this.explicitPaths);
    if (this.autoDiscover) {
      for (const devicePath of await this.listPorts()) paths.add(devicePath);
    }
    for (const devicePath of paths) {
      if (this.#transports.has(devicePath)) continue;
      try {
        const transport = await this.openTransport(devicePath);
        this.#transports.set(devicePath, transport);
        transport.once("close", () => this.#transports.delete(devicePath));
        this.hub.attachTransport(transport);
        this.emit("attached", devicePath);
      } catch (error) {
        this.emit("diagnostic", `${devicePath}: ${error.message}`);
      }
    }
  }

  async close() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    for (const transport of this.#transports.values()) transport.close();
    this.#transports.clear();
  }
}
