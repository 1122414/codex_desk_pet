# Unresolved connection incidents

## 2026-10-22: board screen frozen and no reply after host-only restart

Facts: the user reported the physical board screen was frozen. Before intervention, Bridge PID 65987 remained HTTP-responsive with low resource use, but had no device sessions, four serial descriptors and all four libuv workers blocked in serial `read`. A host-only restart produced PID 82889; after approximately 156 seconds it again had four descriptors and no board reply. The confirmed host-side descriptor-lifetime defect is documented as [U1](patterns/usb-discovery-lifecycle.md). Its nonblocking I/O and close barrier passed isolated PTY and software regression checks; deployment/hardware results are not yet recorded at this checkpoint.

Unknown: why the board stopped executing normally or sending replies. The frozen screen and silence are not a new captured GCM error, and host repair does not establish a firmware repair. With Bridge stopped, no board stack trace was obtained: official OpenOCD builds 20250422 and 20260831 both failed reading the USB-JTAG serial number with `LIBUSB_ERROR_PIPE (-9)`. A non-writing esptool `read-mac` connection/reset attempt at 115200 baud with `--no-stub` also failed with `No serial data received`. Physical power-off/on has been requested from the user and its outcome is pending. Do not interpret these connection errors as a proven firmware deadlock, allocation failure or crypto fault.

Next checks: verify installed nonblocking transport keeps descriptor count bounded and asynchronous filesystem work responsive while the board is silent; obtain board execution/reset evidence if accessible; separately validate authenticated communication and physical screen progress after recovery. Preserve the distinction between preventing a host recovery failure and locating the board freeze. Long-duration and sleep/wake acceptance remain pending.

## 2026-09-29–30: repeated final-handshake failure with healthy host resources

See [H1/H2 evidence](patterns/final-handshake-confirmation.md). H1 (premature online publication) is fixed and regression-tested. H2 (board stopped acknowledging final handshake) was recovered by a non-erasing hardware reset, but its firmware/runtime cause remains unresolved. USB-only reproduction and a single serial owner were captured before reset. The September 30 recurrence again showed confirming with healthy host memory and one serial owner. Firmware send/memory diagnostics and PSRAM JSON allocation hardening are now deployed; capture reported counters before the next reset. On October 16, pre-reset diagnostics directly captured repeated board GCM encryption failures (-1) preventing the final ACK. A bounded streaming encryption mitigation passed software checks and P4 build, was flashed with hash verification, and recovered encrypted USB communication through 60-second observation and a host-only restart. This is verified once; multi-day stability and physical display refresh remain unverified. October 21 recurrence again captured ongoing GCM -1 failures with healthy host resources; the chunking mitigation was insufficient. Scoped ROM-polling AES with existing software GCM and heartbeat retry pacing were deployed after full checks/P4 build. Real crypto self-tests, 9,000 encrypted commands and four host-only reconnects passed, with fresh zero-failure diagnostics after load. This removes the affected control-path DMA dependency; exact SDK branch attribution and multi-day/sleep-wake validation remain unresolved. The exact SDK/driver trigger and internal-memory pressure remain hypotheses, not confirmed root causes. Do not attribute this incident to high host memory, BLE interference, or the unimplemented R1–R5 audit proposals without further evidence.

## 2026-09-29: follow-up resource-boundary audit

See [R1–R5 findings and acceptance checks](patterns/remaining-resource-boundaries.md). Three bounded probes reproduced missing limits/recovery; remaining paths were statically reviewed only. These findings have not been repaired and are not attributed to earlier live disconnects without matching incident evidence.

## 2026-09-29: resource exhaustion during session statistics

Captured high CPU/RSS and duplicate descriptors before restarting. The confirmed overlapping refresh and unbounded scan defects, regression checks, and live recovery are recorded in [bounded session scans](patterns/overlapping-session-token-scans.md). Both USB and BLE recovered after deployment. Multi-day operation, sleep/wake, and physical screen refresh remain unverified. This evidence does not retrospectively prove the September 18 stall or older OOM had the same cause.

## 2026-09-18: USB authentication stall

Facts: Bridge was responsive after roughly 11 days, heap was about 22 MB, USB existed, and the session was handshaking. Restarting into USB-only diagnostics recovered authentication and sustained snapshot acknowledgements. Deterministic tests independently reproduced duplicate serial opens and late attachment after shutdown; both are fixed.

Hypothesis: overlapping discovery produced competing serial readers. Actual descriptor ownership before restarting was not captured, so incident attribution remains unverified. Bluetooth interaction is another unverified possibility, not a demonstrated cause.

Next checks if it recurs: capture `lsof` for the affected serial port and Bridge process before restarting; record sanitized handshake types, sequence numbers and error codes; compare USB-only and dual-transport behavior. Observe physical display refresh separately from transport ACKs. Multi-day stability and physical sleep/wake recovery remain unverified.

After deployment, the USB session became ready and remained on the same connection through consecutive ten-second samples, with advancing receive timestamps and heap around 20–22 MB. Bluetooth was enabled but had no ready session in this observation window. All 356 Node regression tests passed. This is short-term USB recovery evidence, not BLE or long-duration acceptance.

Earlier evidence: commit `3a18bc1` fixed snapshot revision reset after Bridge restart; user confirmed display recovery. Commit `0167280` bounded HTTP SSE and USB output buffers, with observed failing-then-passing stalled-receiver tests. The historical OOM's exact retaining object was not established. Neither commit proves all possible disconnect causes are eliminated.
