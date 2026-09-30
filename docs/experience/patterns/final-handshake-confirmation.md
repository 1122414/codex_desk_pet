# Final handshake confirmation

## Signals and evidence

2026-09-29, after `bf9a62a`: Bridge PID remained stable at about 110 MiB RSS and 0.6% CPU. Only one process/descriptor owned the USB port. Consecutive samples showed USB reported ready, one pending ACK, two queued messages, and no advancing receive timestamp, followed by disappearance and a fresh handshake. This was not a repeat of the observed host memory exhaustion.

Temporary USB-only operation reproduced the problem, ruling out a requirement for simultaneous BLE traffic. Sanitized wire instrumentation recorded hello, challenge ACK and authenticate inbound; outbound ACK and ready writes completed, but ready never received its final ACK. Repeated `Device reliability failure (usb): ready#2` followed. No payloads or credentials were logged in wire instrumentation. Restarting only the Bridge did not recover this condition.

## Mechanism and fix (H1)

`src/server/device-session.js` previously set ready and emitted the ready event immediately after validating authenticate, before the board proved receipt of the final ready frame. Thus incomplete handshakes were displayed as online and snapshots queued behind an unacknowledged ready frame.

The bridge now enters `confirming`, retains encryption/session checks, and publishes ready only after an encrypted ACK matches the tracked ready frame. Missing confirmation follows the handshake timeout and closes the link without a false ready event. A confirming USB session is not interrupted by the initial-handshake wake retry. No wire protocol change or plaintext fallback was introduced; diagnostic state gains `confirming`.

## Verification

- `bridge waits for the encrypted ready acknowledgement before reporting online` in `test/device-session.test.js`: withholding the final ACK failed before the fix (`ready === true`); after the fix stays offline with no snapshots queued, then becomes ready once when the delayed ACK arrives. Duplicate ACK does not emit another ready event.
- `missing final handshake acknowledgement times out without an online event`: no confirmation closes the session and clears pending ACKs without reporting online.
- `npm test`: 360 passed, zero failed, including pairing, USB/Wi-Fi/BLE, encryption rejection and retransmission tests.
- Non-erasing board reset through esptool, followed by deployment of the fix and restoration of normal dual-transport launch configuration, recovered encrypted ACKs on USB and BLE. This establishes short-term recovery, not the root cause of board silence or long-term stability.
- Seven live samples spanning 48 seconds retained both ready sessions with advancing receive times, zero pending ACKs and zero queued messages. Bridge RSS ranged from approximately 75 to 102 MB. This is a bounded observation, not sleep/wake or endurance validation.

## Unresolved device-side condition (H2)

Why the running board stopped confirming ready remains unknown. Internal allocation/encryption failure or another firmware/runtime fault is a hypothesis, not a diagnosis. A hardware reset changed board state, so recovery cannot be attributed to the host readiness fix alone. Do not treat ready-tag changes as a substitute for repairing board communication.

If it recurs, capture confirming state, retry phase, last received time and single-port ownership before resetting. Firmware diagnostics now expose bounded internal heap/PSRAM and encrypted-send failure counters without payloads or keys; capture them before resetting on recurrence. Verify physical display updates independently. Earlier R1–R5 audit items remain unresolved; this focused fix does not implement those proposals.

## 2026-09-30 recurrence and diagnostic hardening

Before intervention, the serial device still existed and only Bridge PID 4162 owned it. Host RSS was 81,608,704 bytes after 12,518 seconds; USB was `confirming` with one pending ACK, no queued messages and a stalled receive timestamp. This confirms recurrence of the handshake symptom, not its allocation/encryption hypothesis.

Outbound JSON documents in `firmware/src/device_protocol.cpp` now reuse the existing external-RAM allocator and reject allocation overflow. This reduces internal heap demand but does not move all String, vector or crypto allocations to PSRAM. No automatic board reboot, encryption bypass or handshake-sequence change was introduced.

Optional numeric diagnostics accompany hello and heartbeat. Send failure stages: 1 disconnected, 2 pending queue full, 3 plaintext allocation/serialization, 4 encryption, 5 envelope allocation/serialization, 6 transport write. `failedSends` saturates at UINT32_MAX and `lastSendFailure` retains the last failure. Crypto stages describe the most recent attempt: 1 key derivation, 2 nonce, 3 GCM key setup, 4 GCM encryption, 5 base64, 0 success; `lastCryptoResult` carries the GCM return value where available. A later successful crypto attempt resets its stage/result. Counters belong to each protocol client, reset on board boot, and may be unavailable if the client cannot send hello. USB traffic may suppress heartbeats, so hello metrics are not continuous samples.

The bridge exposes only allowlisted 32-bit numeric fields as `reportedDiagnostics`; hello metrics are untrusted reports and never influence authentication or approval. Arbitrary strings and nested content are discarded. Diagnostic filtering is covered by `hello diagnostic counters are bounded and cannot expose arbitrary device fields` in `test/device-session.test.js`.

Validation: 363 Node tests passed on full rerun, native firmware core checks passed, and the Tab5 firmware build passed. The initial full run had one sampling-count failure in `hardware-acceptance-cli.test.js`; that test passed individually before the full rerun. Low-memory fault injection has not been performed, and these tests do not prove H2's root cause.

Deployment: backed up the old app0 partition to ignored `dist/firmware/backups/2026-09-30-before-usb-diagnostics.bin`; wrote only the new application at 0x10000 (3,304,640 bytes), with esptool hash verification. NVS, pairing configuration, voice assets and other partitions were not written. The updated background service and firmware reported ready over USB and BLE, with diagnostic fields present and zero send failures. Flashing resets the board, so restored communication alone cannot establish the effectiveness of the allocation change. Physical screen and long-duration acceptance remain unverified.

Post-deployment observation: 13 samples over 120 seconds retained ready USB and BLE sessions with advancing receive timestamps, no queued messages, and zero reported failures. USB had one transient pending ACK in two samples, cleared in the following samples; BLE had none. BLE heartbeat internal free memory settled at 64,744 bytes with a 31,732-byte largest block. USB diagnostics remained the initial hello report. This is short-term communication evidence only.
