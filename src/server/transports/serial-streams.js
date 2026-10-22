import { Duplex } from "node:stream";

const retryable = (error) => ["EAGAIN", "EWOULDBLOCK", "EINTR"].includes(error?.code);

// The descriptor must be opened with O_NONBLOCK. A blocking fs ReadStream can
// keep a libuv worker and its FileHandle alive even after destroy()/close().
export function createSerialStreams(handle, { retryMs = 10, writeTimeoutMs = 5_000 } = {}) {
  const operations = new Set();
  const waits = new Set();
  let reading = false;
  let resolveClosed;
  let rejectClosed;
  const closed = new Promise((resolve, reject) => {
    resolveClosed = resolve;
    rejectClosed = reject;
  });
  // Errors also reach the stream; callers may not request close until later.
  closed.catch(() => {});

  async function io(operation) {
    const pending = operation();
    operations.add(pending);
    try { return await pending; }
    finally { operations.delete(pending); }
  }

  function retry() {
    if (stream.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        waits.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, retryMs);
      waits.add(finish);
    });
  }

  async function read() {
    if (reading || stream.destroyed) return;
    reading = true;
    try {
      let buffer = Buffer.allocUnsafe(64 * 1_024);
      while (!stream.destroyed) {
        let bytesRead;
        try {
          ({ bytesRead } = await io(() => handle.read(buffer, 0, buffer.length, null)));
        } catch (error) {
          if (!retryable(error)) throw error;
          await retry();
          continue;
        }
        if (stream.destroyed) break;
        if (bytesRead === 0) {
          stream.push(null);
          break;
        }
        if (!stream.push(buffer.subarray(0, bytesRead))) break;
        buffer = Buffer.allocUnsafe(64 * 1_024);
      }
    } catch (error) {
      if (!stream.destroyed) stream.destroy(error);
    } finally {
      reading = false;
    }
  }

  async function write(buffer) {
    let offset = 0;
    const deadline = performance.now() + writeTimeoutMs;
    while (offset < buffer.length) {
      if (stream.destroyed) throw new Error("USB serial stream closed during write");
      if (performance.now() >= deadline) throw new Error("USB serial write timed out");
      try {
        const { bytesWritten } = await io(() => handle.write(buffer, offset, buffer.length - offset, null));
        offset += bytesWritten;
        if (bytesWritten > 0) continue;
      } catch (error) {
        if (!retryable(error)) throw error;
      }
      await retry();
    }
  }

  const stream = new Duplex({
    read() { void read(); },
    write(buffer, encoding, callback) { write(buffer).then(() => callback(), callback); },
    destroy(error, callback) {
      for (const finish of waits) finish();
      // Nonblocking reads/writes finish promptly. Wait before closing so a late
      // operation can never access a descriptor reused by the next connection.
      Promise.allSettled([...operations]).then(() => handle.close()).then(() => {
        resolveClosed();
        callback(error);
      }, (closeError) => {
        rejectClosed(closeError);
        callback(error ?? closeError);
      });
    },
  });
  return {
    readable: stream,
    writable: stream,
    close() {
      stream.destroy();
      return closed;
    },
  };
}
