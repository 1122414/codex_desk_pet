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

If it recurs, capture confirming state, retry phase, last received time and single-port ownership before resetting. Next firmware diagnostics should expose bounded internal heap/PSRAM and encrypted-send failure counters without payloads or keys. Verify physical display updates independently. Earlier R1–R5 audit items remain unresolved; this focused fix does not implement those proposals.
