# USB discovery lifecycle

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

No failed-process descriptor inventory was captured before restart. Do not claim that duplicate readers were observed on the actual device. This change cannot correct a failing cable, firmware hang, or radio loss. Avoid concurrent stop/start calls on the same manager instance; normal application shutdown creates no replacement instance in the same process.
