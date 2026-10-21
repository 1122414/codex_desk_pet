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


## 2026-10-16: encrypted-send failure captured before reset (H2)

Observed: `/dev/cu.usbmodem21401` existed and only Bridge PID 88089 owned it. Host CPU was 0.1%; diagnostic RSS was 151,535,616 bytes after 245,173 seconds. Codex remained connected. USB stayed `confirming`, one pending ACK and no queued messages. Two board hello reports advanced uptime from 596,986 to 621,002 ms and failed sends from 59,479 to 61,336. Both reported send stage 4, crypto stage 4 and GCM result -1, internal free memory 36,392 bytes, largest block 31,732 bytes and PSRAM free 25,145,108 bytes. This establishes repeated board-side encryption failure preventing the ready ACK; it does not identify the exact driver error or retrospectively establish the cause of earlier incidents.

The outbound path used one-shot `mbedtls_gcm_crypt_and_tag` with dynamic buffers, whereas inbound messages already used bounded internal buffers. The installed SDK is ESP-IDF 5.5.5 with hardware GCM. [Its one-shot GCM implementation](https://github.com/espressif/esp-idf/blob/v5.5.5/components/mbedtls/port/aes/esp_aes_gcm.c) chooses full DMA or partial acceleration based on buffer capabilities. [The DMA implementation](https://github.com/espressif/esp-idf/blob/v5.5.5/components/mbedtls/port/aes/dma/esp_aes_dma_core.c) can return -1 for multiple conditions, including descriptors, cache handling and interrupt completion. Buffer/DMA interaction is a hypothesis; free-heap figures alone do not prove allocation failure.

Mitigation: outbound GCM now uses starts/update-ad/update/finish and the same 4 KiB internal-RAM workspace as inbound messages. Ciphertext storage uses PSRAM. `codex_core/gcm_chunks.hpp` centralizes bounded copy, output-length checks and error propagation. The workspace is shared only because protocol clients and desktop callbacks execute serially on the firmware loop; do not use it from concurrent workers. Session derivation, nonce/AAD/tag format, authenticated readiness and tag rejection remain unchanged.

Validation before deployment: `npm run check` passed all 368 Node tests and native firmware checks; `npm run build:firmware` passed. Native `testGcmChunks` exercises 1/15/16/17/4095/4096/4097/8193/524288-byte messages, shared workspace routing, finish buffering, oversized/truncated output, update/finish errors and invalid input. These are chunking tests with a deterministic engine, not cryptographic known-answer tests or hardware fault reproduction. On-device recovery and endurance remain separate checks.


Deployment and live verification (verified once): commit `ed9192b` passed the full checks above. Backed up the full 0x640000-byte app0 partition to ignored `dist/firmware/backups/2026-10-16-before-gcm-app0.bin`; its first 3,402,352 bytes match the previously flashed SHA256 `9a7e63d7008f7c327bab775cfa4a7c70de1b74fb5bd1be9fe723a93da010e374`. Wrote only application 0x10000, 3,402,624 bytes, SHA256 `da65a9b286ed20dde9585b8805ec7bcbd056c098ae3e9f0c8df2f6776b2a0b78`; esptool verified the write. Restored the existing LaunchAgent without changing its configuration. NVS, Wi-Fi, pairing and media partitions were not written.

Seven live samples over 60 seconds retained ready USB with advancing receive timestamps, no queued messages and three successful encrypted `agent.status` round trips. One pending ACK at 50 seconds cleared at 60 seconds. Then restarted only the Bridge: the new host PID was 44873, USB automatically reauthenticated, and a fresh hello reported board uptime 136,631 ms, internal free 49,928 bytes, largest block 31,732 bytes and all send/crypto failure fields zero. This fresh report avoids mistaking the initial hello's stale counters for continuous diagnostics and confirms that the board did not reboot during this reconnect test. Another encrypted status command succeeded; 20 seconds later USB was still ready with advancing RX and zero pending/queued messages. Standalone mode remained disabled and unconfigured.

`npm run release:firmware` and explicit `verifyFirmwareRelease` passed. Backed up the old release to ignored `dist/firmware/backups/2026-10-16-before-gcm-release/`; the regenerated release application matches the flashed SHA256. The factory image is 16,711,680 bytes, SHA256 `0113335606e54c65ce89b475e8fca90f0f5c68c90956eca925cce9ffb2c1e744`. Multi-day stability, physical display refresh and the exact -1 trigger remain unverified. Because flashing reset the board, recovery is evidence for deployment/short-term communication, not proof that this mitigation alone eliminated the original driver fault.


## 2026-10-21 recurrence: DMA-backed control crypto and retry amplification

Before reset, Bridge PID 2592 had one serial descriptor, about 164 MB RSS and 1% CPU after 249,161 seconds; Codex was connected. USB was confirming and BLE handshaking. Board USB diagnostics showed uptime 2,199,353 ms, free internal 30,112 bytes, largest block 21,492 bytes, PSRAM 25,144,836 bytes, 151,647 failed sends, send stage 4, crypto stage 4, result -1. Later samples advanced the USB counter from 154,343 to 155,798 while internal free memory stayed unchanged. BLE reported 690 failures with the same crypto error. The October 16 chunking mitigation therefore did not eliminate H2; its earlier short recovery must not be read as an endurance result.

Static SDK verification against ESP-IDF v5.5.5 confirms that the partial GCM route still calls `esp_aes_crypt_ctr`, and the AES ECB/CTR paths use `esp_aes_process_dma`. The exact low-level -1 branch cannot be distinguished by the old diagnostics. Do not assert a specific allocation leak, interrupt fault or OTA slot mismatch without corresponding evidence.

H3 / P2: the firmware tested heartbeat idleness using only `last_sent_at_`. When encryption failed, that successful-send timestamp did not advance, so every subsequent poll could retry. This amplifies a crypto fault into a tight retry loop. The live failure-rate evidence is consistent with this code path; native regression now calls the production `HeartbeatAttemptGate` 100,000 times within one interval and verifies that no additional attempt is permitted. New sessions reset the gate; successful traffic continues to defer idle heartbeats.

H2 handling now uses the SDK's existing software GCM for JSON control messages, with scoped `esp_aes_crypt_ecb` linker interception routing only that protocol task to the public ESP32-P4 ROM single-block AES API. The existing SDK AES hardware lock protects each ROM operation; other tasks and operations outside the scope delegate to the original SDK function. No new crypto algorithm/library, plaintext mode or authentication bypass is introduced. Nonce, AAD, key derivation, tag size and wire protocol stay unchanged. Large desktop binary decryption retains its separate accelerated path and shared 4 KiB workspace. Compatibility depends on the pinned SDK's software GCM symbols and ROM APIs; performance and media/display concurrency require hardware acceptance.

`protocolCryptoSelfTest()` exercises AES-256-GCM zero-key/nonce known answers (empty and 16-byte messages), a 37-byte partial-block/AAD vector independently generated with Node crypto, round-trip decryption and altered-tag rejection with cleared plaintext. It also requires the polling block count to advance, detecting a missing linker interception. The result is checked before encrypted outbound frames. Numeric diagnostics add backend/self-test IDs, polling block count, running app partition, ELF hash prefix and DMA-capable heap figures, using the existing allowlist/range filtering.

Software validation: `npm run check` passed 370 Node tests plus native firmware checks; `npm run build:firmware` passed and its map includes the scoped wrapper. Actual ROM/GCM vector execution, fresh running-image identity, repeated reconnects and sustained live command validation are pending deployment. This is not yet a hardware pass.
