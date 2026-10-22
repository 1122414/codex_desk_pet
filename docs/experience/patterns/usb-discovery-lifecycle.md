# USB discovery and descriptor lifetime

## Signals and mechanism

`UsbDeviceManager` scans periodically and asynchronously opens serial ports. Before the fix, a port was registered only after opening completed. Overlapping scans could therefore open the same port multiple times, leave multiple readers competing for protocol bytes, and overwrite the tracked transport. Shutdown also failed to account for an opening transport.

## Diagnosis and handling

- Inspect `src/server/transports/usb-cdc-transport.js` and capture descriptor ownership before restarting a failing process.
- Delay `openTransport` in a regression test and invoke overlapping scans. The observed pre-fix result was three opens instead of one.
- Stop discovery while an open is pending. The observed pre-fix result was one attachment after shutdown instead of zero.
- Coalesce scans with one in-flight promise, block attachment after closure, and wait for pending discovery during shutdown.
- Existing tests also cover attachment after a previously tracked port closes.

## Supporting case and validation

2026-09-18: the running Bridge reported about 11 days uptime and 22 MB JavaScript heap, with USB stuck in handshaking. A temporary USB-only diagnostic process subsequently authenticated and exchanged encrypted snapshots and acknowledgements. This rules out treating the older OOM log as evidence of a new OOM, but does not establish why this particular session stalled.

Verified once: `USB discovery coalesces overlapping scans while a port is opening` and `USB discovery closes a late port instead of attaching after shutdown` in `test/usb-cdc-transport.test.js` failed before the fix and passed after it. These tests establish the lifecycle defects, not the historical physical incident's exclusive cause.

## Limits

No failed-process descriptor inventory was captured before the September 18 restart. Do not claim that duplicate readers were observed in that incident. The discovery fix cannot correct a failing cable, firmware hang, or radio loss. Avoid concurrent stop/start calls on the same manager instance; normal application shutdown creates no replacement instance in the same process.

## 2026-10-22: blocking serial reads survive logical closure (U1 / P1)

### Signals and observed evidence

Before intervention, Bridge PID 65987 had uptime 96,006 seconds and about 61 MB RSS. HTTP remained responsive, but `/api/diagnostics` reported `deviceSessions=[]`. The USB device still existed. `lsof` showed four descriptors for the same serial port in this one process, and a process sample showed all four libuv workers blocked in `uv__fs_work -> read`. Low CPU and a responsive HTTP event loop therefore did not establish that filesystem work or serial discovery could make progress.

A bounded, isolated Node probe using four silent Python-standard-library PTYs reproduced the mechanism without accessing the board: open each PTY with `fs.promises.open(path, "r+")`, start `FileHandle.createReadStream({ autoClose: false })`, then destroy the stream and request `handle.close()`. After one second all four close promises were still pending and a subsequent `fs.stat()` had not completed; the event-loop timer still ran. The outer process stopped the probe after two seconds. This establishes a host descriptor/worker-lifetime defect; it does not identify why the real board initially stopped sending data.

### Mechanism and handling

The old `UsbCdcTransport` used blocking filesystem streams for a character device. Destroying a stream did not cancel its in-flight blocking read, so `FileHandle.close()` waited for that operation. Meanwhile the transport emitted `close` and discovery removed it from the map before the descriptor had actually closed. Repeated timeouts could therefore create more readers. Four blocked reads occupied the default libuv worker pool, preventing subsequent filesystem discovery/open work while ordinary HTTP remained healthy. This is distinct from the September overlapping-scan defect: serially scheduled reopen attempts can also accumulate unreleased descriptors.

The repair in `src/server/transports/usb-cdc-transport.js` opens with `O_RDWR | O_NOCTTY | O_NONBLOCK`. `src/server/transports/serial-streams.js` provides one bounded reader, readable backpressure, delayed retry for `EAGAIN`/`EWOULDBLOCK`/`EINTR`, partial-write handling, and a five-second write deadline. Closing cancels retry timers, waits for outstanding nonblocking operations, then releases the descriptor once. Discovery retains a closing port until that release completes, and shutdown waits for closing transports. Wake bytes use the same ordered writable path. Protocol authentication, allowed device paths and firmware are not changed by U1.

Diagnosis on recurrence: capture descriptor count and worker stacks before restarting; distinguish a session timeout from an unfinished descriptor close. Increasing the worker-pool size or restarting repeatedly would postpone the symptom without repairing descriptor lifetime. A PTY regression must run in a bounded child process so a regressed blocking read cannot exhaust the test runner's own worker pool.

### Verification and applicability limits

- `node --test test/serial-streams.test.js test/usb-cdc-transport.test.js test/usb-cdc-lifecycle.test.js`: 24 targeted tests passed, including a rerun after the final read-buffer reuse optimization.
- `npm run check`: initially 383 Node tests and native firmware checks passed; the final buffer optimization passed the targeted 24-test rerun and the later complete 393-test/native run with the watchdog/diagnostic changes.
- `USB serial streams release idle PTYs across reconnects and preserve delayed bidirectional data` in `test/usb-cdc-lifecycle.test.js` passed once: twelve silent-read/close/reopen cycles released every descriptor (`fstatSync` returned `EBADF`) and allowed asynchronous `stat` to finish; delayed split UTF-8 input remained byte-exact; 256 KiB output encountered real PTY backpressure and matched byte count and SHA256 after the peer resumed reading.
- Unit cases in `test/serial-streams.test.js` and lifecycle cases in `test/usb-cdc-transport.test.js` cover retry, partial writes, close behavior and discovery waiting for descriptor release. These tests establish host-side recovery boundaries, not firmware or physical USB reliability.

The board remained silent during diagnosis: a host-only restart produced PID 82889, which accumulated four serial descriptors again after about 156 seconds, with no board reply. The user independently reported that the physical screen was frozen. This restart occurred before deployment validation of U1 and must not be reported as a failed or successful test of the new runtime. The board's frozen execution state is a separate unresolved condition. With Bridge stopped, official OpenOCD builds 20250422 and 20260831 both failed while reading the USB-JTAG serial number with `LIBUSB_ERROR_PIPE (-9)`; neither obtained a board stack trace. A non-writing esptool connection/reset attempt (`--chip esp32p4 --port /dev/cu.usbmodem21401 --baud 115200 --no-stub read-mac`) also failed with `No serial data received`. These debug/bootloader connection failures do not establish a firmware fault location. The user's physical power cycle subsequently restored USB and BLE; the installed U1 runtime held one serial descriptor.

U1 was committed as `1636e80` and installed. Bounded real-board acceptance passed once with the first normal watchdog image: twenty same-process USB reconnects and 1,000 encrypted `agent.status` commands completed. After each close, `fstatSync` returned `EBADF` and asynchronous `stat` completed. The first handshake took approximately eleven seconds and recovered one stale-frame `INVALID_ENCRYPTION_STATE`; the other nineteen took approximately 1.1 seconds. Uptime advanced from 33,630 to 79,309 ms with reset reason 11 unchanged, establishing no board reset within those cycles.

The separate subsequent normal Bridge dual-transport sampler failed: an additional reset reason 7/stage 0 and repeated BLE confirming were observed. A host restart restored both transports, followed by fourteen minutes of communication and user confirmation of a responsive screen/normal connection. That does not negate the observed descriptor-release repair, but it prevents claiming all recurring disconnects are resolved. The final clock/watchdog image subsequently passed bounded acceptance; long-duration/sleep-wake behavior remains pending. See the [watchdog record](loop-progress-watchdog.md) and [unresolved board-freeze case](../unresolved.md).

## 2026-10-22: wake must terminate an abandoned line first (U4 / P2)

On the final clock/watchdog image, twenty deliberately abrupt USB sessions each exchanged fifty authenticated `agent.status` results and immediately closed. All twenty eventually recovered, every descriptor was released, and all 1,000 commands succeeded without a board reset. However, eleven reconnects needed roughly ten extra seconds, and 52 `INVALID_ENCRYPTION_STATE` events arrived before authentication. This is an observed recovery delay; it is not evidence of GCM decryption failure.

The framing boundary is source-confirmed. The Bridge queues an ACK before emitting `command.result`; immediately closing on that event can abandon the pending write. `transport.closed` guarantees descriptor release, not flushing of protocol data. Firmware only recognizes an empty line as a wake request. If a previous JSON line is incomplete, the first newline terminates that nonempty line and does not wake the device. The startup drain only consumes board-to-host bytes; it cannot clear the board's receive buffer. A later ten-second recovery wake can reach an empty buffer and start the handshake. No raw frame-boundary trace established that this was the sole cause of all eleven observed delays.

The focused correction uses two consecutive newlines in both initial and recovery wakes: one ends any partial text line, and the following empty line requests the handshake. It does not relax authentication, alter reliable sequence rules, or claim to reset a partially received binary frame (F1 remains separate). Firmware coalesces empty lines into a boolean wake flag for its poll cycle. The semantic regression in `test/usb-cdc-transport.test.js` models empty input and a truncated JSON prefix; the partial-prefix case failed on the old wake and passed after this correction. All 26 targeted serial/USB tests passed. The complete `npm run check` passed 395 Node tests plus native firmware checks. The installed runtime then passed the same twenty-cycle comparison: 1,000 encrypted commands, zero session errors, every descriptor released and asynchronous `stat` completed. Each full cycle, including open/handshake, fifty commands and close, took 2.163–2.540 seconds; none needed the additional ten-second recovery. The normal Bridge restored both transports in 7.108 seconds and all six subsequent ten-second samples kept both ready with advancing receive timestamps, zero crypto/send/BLE-notify failures and unchanged reset reason. This is one successful before/after comparison, not a guarantee about all partial binary or physical-link failures.
