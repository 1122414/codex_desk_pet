# Overlapping session token scans

## Signals and mechanism

On 2026-09-29 the Bridge was still HTTP-responsive, but the board was disconnected. At roughly 3 hours uptime the process consumed 6.5 GiB RSS and 318% CPU. `lsof` showed many simultaneous descriptors for the same two session JSONL files (415 MB and 338 MB; maximum records approximately 15 MB and 11 MB). No session content is retained here.

`CodexBridge.refreshThreads()` ran every 2.5 seconds without an in-flight guard. Each refresh could scan 30 files concurrently. Reverse scanning in `session-token-reader.js` accumulated an unbounded partial line and repeatedly copied it. Slow reads could therefore overlap successive refreshes and consume resources needed by device communication. This is direct evidence for the current incident's resource exhaustion; it does not establish the cause of every historical disconnect or the exact retaining object in an older OOM.

## Diagnosis and handling

Before restarting, capture sanitized `/api/diagnostics` memory/session state, `ps` CPU, and duplicate session-file descriptor counts. Do not dump session contents or the complete private snapshot.

The fix coalesces refreshes, reads at most two candidate files concurrently, caps each scan at 16 MiB, skips records over 64 KiB, and caps read chunks at 256 KiB. Metadata-keyed caching includes unsuccessful scans; file changes or a new local day invalidate it. Budget exhaustion makes local token aggregation unavailable rather than inventing a total. Official account quota requests remain separate from local-file statistics.

## Supporting checks and limits

- `test/codex-bridge.test.js`: overlapping refreshes previously invoked the reader 10 times; now once, with a subsequent refresh and failure recovery checked.
- `test/session-token-reader.test.js`: a 17 MiB record previously had no budget error; now rejects at the bound. Repeated failure, file-change invalidation, and finding an earlier valid token before an oversized record are covered.
- All 358 Node tests passed. Reading the two actual incident files with the new reader completed in 5 ms and 3 ms, with process RSS about 60 MB.
- After deployment, both USB and BLE became ready, acknowledgements drained, and Bridge RSS was approximately 147 MB instead of 6.5 GiB. Short observation is not proof of multi-day stability or physical screen refresh.
- Six samples spanning 51 seconds retained both ready sessions with advancing receive timestamps. RSS stayed 153.5–153.8 MB, CPU 1.1–4.5%, queued messages zero, pending ACKs 0–1, and no session JSONL descriptors were open at the sampled instants. Sampling cannot prove that no short reads occurred between samples.

Applicability: local Codex history scans in the Mac Bridge. A disconnected board with low resource usage needs separate transport evidence; do not assume this mechanism universally applies.
