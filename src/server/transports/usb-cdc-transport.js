import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { DESKTOP_FRAME, serializeEnvelope } from "../../shared/device-protocol.js";
import { JsonLineTransport } from "./json-line-transport.js";
import { createSerialStreams } from "./serial-streams.js";

const execFileAsync = promisify(execFile);
const USB_DEVICE_NAME = /^(?:cu\.usbmodem[a-zA-Z0-9._-]*|ttyACM[0-9]+|ttyUSB[0-9]+)$/;
const USB_STARTUP_DRAIN_MS = 850;
// Finish any partial previous host line, then send an empty line to wake firmware.
const USB_HANDSHAKE_WAKE = "\n\n";
export const USB_CDC_BAUD_RATE = 921_600;
const USB_BINARY_MAGIC = "CDUC";
const USB_BINARY_ACK = /^CDUA([0-9a-fA-F]{8})$/;
const USB_BINARY_HEADER_BYTES = 16;
const USB_BINARY_CHUNK_BYTES = 4 * 1_024;
// Use this conservative delay only if a per-chunk device acknowledgement is
// lost. Native USB CDC normally advances as soon as Tab5 consumes a chunk.
const USB_BINARY_CHUNK_DELAY_MS = 12;
const USB_BINARY_CHUNK_ACK_TIMEOUT_MS = 250;
const USB_BINARY_ACK_TIMEOUT_MS = 8_000;
const MAX_USB_OUTPUT_BYTES = 1024 * 1024;
const MAX_USB_OUTPUT_MESSAGES = 512;
const MAX_USB_BINARY_BYTES = DESKTOP_FRAME.headerBytes + DESKTOP_FRAME.maximumPayloadBytes;

export function encodeUsbBinaryChunk({ totalBytes, offset, chunk } = {}) {
  const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk ?? []);
  if (
    !Number.isInteger(totalBytes) ||
    totalBytes < DESKTOP_FRAME.headerBytes + 4 ||
    totalBytes > MAX_USB_BINARY_BYTES ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    data.length < 1 ||
    data.length > USB_BINARY_CHUNK_BYTES ||
    offset + data.length > totalBytes
  ) {
    throw new Error("USB binary chunk exceeds the frame boundary");
  }
  const packet = Buffer.allocUnsafe(USB_BINARY_HEADER_BYTES + data.length);
  packet.write(USB_BINARY_MAGIC, 0, 4, "ascii");
  packet.writeUInt32BE(totalBytes, 4);
  packet.writeUInt32BE(offset, 8);
  packet.writeUInt32BE(data.length, 12);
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
    "min", "1", "time", "0",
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
    binaryChunkAckTimeoutMs = USB_BINARY_CHUNK_ACK_TIMEOUT_MS,
    binaryAckTimeoutMs = USB_BINARY_ACK_TIMEOUT_MS,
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
    this.closed = null;
    this.binaryChunkDelayMs = binaryChunkDelayMs;
    this.binaryChunkAckTimeoutMs = binaryChunkAckTimeoutMs;
    this.binaryAckTimeoutMs = binaryAckTimeoutMs;
    this.outputQueue = [];
    this.outputQueueBytes = 0;
    this.outputPumping = false;
    this.awaitingBinaryFrameId = null;
    this.binaryChunkAckWaiter = null;
    this.binaryAckTimer = null;
    this.binaryOutput = null;
  }

  static async open(devicePath, { configure = configureRawTerminal } = {}) {
    if (typeof devicePath !== "string" || !devicePath.startsWith("/dev/") || !USB_DEVICE_NAME.test(devicePath.slice(5))) {
      throw new Error("USB CDC device path is not allowed");
    }
    const [linkInfo, resolved] = await Promise.all([lstat(devicePath), realpath(devicePath)]);
    if (linkInfo.isSymbolicLink() || resolved !== devicePath) throw new Error("USB CDC device path must not be a symlink");
    const info = await stat(devicePath);
    if (!info.isCharacterDevice()) throw new Error("USB CDC path is not a character device");
    const handle = await open(devicePath, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK);
    try {
      // macOS may restore the tty default when the device is opened. Keep the
      // actual Bridge descriptor alive before applying the video-capable rate.
      await configure(devicePath);
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    const { readable, writable, close } = createSerialStreams(handle);
    const transport = new UsbCdcTransport({ handle, readable, writable, devicePath, closeHandle: close });
    const ignoreStartupTransportError = () => {};
    transport.on("error", ignoreStartupTransportError);
    try {
      // A device can still be finishing a frame from the previous host session.
      // Drain it before the wake sequence asks firmware to restart its handshake.
      await new Promise((resolve) => setTimeout(resolve, USB_STARTUP_DRAIN_MS));
      await new Promise((resolve, reject) => {
        writable.write(USB_HANDSHAKE_WAKE, (error) => error ? reject(error) : resolve());
      });
      if (!transport.open) throw new Error("USB CDC transport closed during startup");
      return transport;
    } catch (error) {
      transport.close();
      await transport.closed;
      throw error;
    } finally {
      transport.off("error", ignoreStartupTransportError);
    }
  }

  wakeDevice() {
    if (!this.open || this.writableStream.writable === false) return;
    this.#enqueueOutput({ data: Buffer.from(USB_HANDSHAKE_WAKE), binary: false, frameId: null });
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
      this.binaryOutput !== null ||
      data.length < DESKTOP_FRAME.headerBytes + 4 ||
      data.subarray(0, 4).toString("ascii") !== DESKTOP_FRAME.magic
    ) return false;
    const frameId = data.readUInt32BE(16);
    if (frameId < 1) return false;
    this.awaitingBinaryFrameId = frameId;
    this.binaryOutput = {
      data,
      offset: 0,
      frameId,
    };
    void this.#pumpOutput();
    return true;
  }

  acknowledgeBinaryFrame(frameId) {
    if (!Number.isInteger(frameId) || frameId !== this.awaitingBinaryFrameId) return false;
    this.#clearBinaryAckTimer();
    this.awaitingBinaryFrameId = null;
    this.emit("binaryAcknowledged", frameId);
    return true;
  }

  handleTransportLine(line) {
    const match = USB_BINARY_ACK.exec(line);
    if (!match) return false;
    const offset = Number.parseInt(match[1], 16);
    const waiter = this.binaryChunkAckWaiter;
    if (waiter && offset === waiter.offset) {
      clearTimeout(waiter.timer);
      this.binaryChunkAckWaiter = null;
      waiter.resolve(true);
    }
    return true;
  }

  #enqueueOutput(item) {
    if (this.outputQueue.length >= MAX_USB_OUTPUT_MESSAGES ||
        this.outputQueueBytes + item.data.length > MAX_USB_OUTPUT_BYTES) {
      try {
        this.emit("error", new Error("USB output queue exceeded its limit"));
      } finally {
        this.close();
      }
      return;
    }
    this.outputQueue.push(item);
    this.outputQueueBytes += item.data.length;
    void this.#pumpOutput();
  }

  async #pumpOutput() {
    if (this.outputPumping || !this.open) return;
    this.outputPumping = true;
    try {
      while (this.open && (this.outputQueue.length > 0 || this.binaryOutput !== null)) {
        const control = this.outputQueue.shift() ?? null;
        if (control) this.outputQueueBytes -= control.data.length;
        let output = control?.data ?? null;
        let binaryChunk = false;
        let binaryChunkAcknowledged = null;
        if (!output) {
          const frame = this.binaryOutput;
          const chunk = frame.data.subarray(
            frame.offset,
            Math.min(frame.offset + USB_BINARY_CHUNK_BYTES, frame.data.length),
          );
          output = encodeUsbBinaryChunk({
            totalBytes: frame.data.length,
            offset: frame.offset,
            chunk,
          });
          frame.offset += chunk.length;
          binaryChunk = true;
          binaryChunkAcknowledged = this.#waitForBinaryChunkAck(frame.offset);
        }
        await new Promise((resolve, reject) => {
          this.writableStream.write(output, (error) => error ? reject(error) : resolve());
        });
        const chunkWasAcknowledged = binaryChunk
          ? await binaryChunkAcknowledged
          : true;
        if (binaryChunk && !chunkWasAcknowledged && this.binaryChunkDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.binaryChunkDelayMs));
        }
        if (
          this.binaryOutput &&
          this.binaryOutput.offset === this.binaryOutput.data.length
        ) {
          const { frameId } = this.binaryOutput;
          this.binaryOutput = null;
          this.#startBinaryAckTimer(frameId);
          this.emit("binaryWritten", frameId);
        }
      }
    } catch (error) {
      this.#cancelBinaryChunkAckWaiter();
      if (this.open) this.emit("error", error);
    } finally {
      this.outputPumping = false;
      if (this.open && (this.outputQueue.length > 0 || this.binaryOutput !== null)) {
        void this.#pumpOutput();
      }
    }
  }

  #waitForBinaryChunkAck(offset) {
    this.#cancelBinaryChunkAckWaiter();
    if (!(this.binaryChunkAckTimeoutMs > 0)) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.binaryChunkAckWaiter?.offset !== offset) return;
        this.binaryChunkAckWaiter = null;
        this.emit("diagnostic", `USB desktop chunk ${offset} acknowledgement timed out`);
        resolve(false);
      }, this.binaryChunkAckTimeoutMs);
      this.binaryChunkAckWaiter = { offset, resolve, timer };
    });
  }

  #cancelBinaryChunkAckWaiter() {
    const waiter = this.binaryChunkAckWaiter;
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.binaryChunkAckWaiter = null;
    waiter.resolve(false);
  }

  #startBinaryAckTimer(frameId) {
    this.#clearBinaryAckTimer();
    if (!(this.binaryAckTimeoutMs > 0)) return;
    this.binaryAckTimer = setTimeout(() => {
      this.binaryAckTimer = null;
      if (!this.open || this.awaitingBinaryFrameId !== frameId) return;
      this.awaitingBinaryFrameId = null;
      this.emit("binaryAcknowledgementTimeout", frameId);
      this.emit("diagnostic", `USB desktop frame ${frameId} acknowledgement timed out`);
    }, this.binaryAckTimeoutMs);
    this.binaryAckTimer.unref?.();
  }

  #clearBinaryAckTimer() {
    if (this.binaryAckTimer !== null) clearTimeout(this.binaryAckTimer);
    this.binaryAckTimer = null;
  }

  close() {
    if (!this.open) return;
    this.outputQueue = [];
    this.outputQueueBytes = 0;
    this.binaryOutput = null;
    this.#cancelBinaryChunkAckWaiter();
    this.#clearBinaryAckTimer();
    this.awaitingBinaryFrameId = null;
    this.readableStream.on("error", () => {});
    this.writableStream.on("error", () => {});
    this.closed = Promise.resolve().then(() => this.closeHandle())
      .catch((error) => this.emit("diagnostic", error.message));
    super.close();
    this.readableStream.destroy();
    this.writableStream.destroy();
  }
}

export class UsbDeviceManager extends EventEmitter {
  #transports = new Map();
  #timer = null;
  #scanPromise = null;
  #closed = false;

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
    if (this.#timer) return;
    this.#closed = false;
    await this.scan();
    if (this.#closed || this.#timer) return;
    this.#timer = setInterval(() => {
      this.scan().catch((error) => this.emit("diagnostic", error.message));
    }, this.pollIntervalMs);
    this.#timer.unref?.();
  }

  async scan() {
    if (this.#closed) return;
    if (this.#scanPromise) return this.#scanPromise;
    this.#scanPromise = this.#scanPorts();
    try {
      await this.#scanPromise;
    } finally {
      this.#scanPromise = null;
    }
  }

  async #scanPorts() {
    const paths = new Set(this.explicitPaths);
    if (this.autoDiscover) {
      for (const devicePath of await this.listPorts()) paths.add(devicePath);
    }
    for (const devicePath of paths) {
      if (this.#closed) return;
      if (this.#transports.has(devicePath)) continue;
      try {
        const transport = await this.openTransport(devicePath);
        if (this.#closed) {
          transport.close();
          await transport.closed;
          return;
        }
        this.#transports.set(devicePath, transport);
        transport.once("close", () => {
          const released = () => {
            if (this.#transports.get(devicePath) === transport) this.#transports.delete(devicePath);
          };
          if (transport.closed) void transport.closed.then(released);
          else released();
        });
        this.hub.attachTransport(transport);
        this.emit("attached", devicePath);
      } catch (error) {
        this.emit("diagnostic", `${devicePath}: ${error.message}`);
      }
    }
  }

  async close() {
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    const closing = [...this.#transports.values()].map((transport) => {
      transport.close();
      return transport.closed;
    });
    this.#transports.clear();
    await this.#scanPromise;
    await Promise.all(closing);
  }
}
