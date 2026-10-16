# Troubleshooting experience

| Mechanism | Applicability signals | Validation | Reference |
| --- | --- | --- | --- |
| Standalone speech and agent execution boundaries | DeepSeek chat lacks voice tools, board still requires Bridge, offline labels or stale tool cancellation | Native agent/WAV/readiness/lease and CLI checks passed; 368 Node tests and P4 build; app flashed and encrypted USB status verified; physical standalone speech pending | [Standalone speech boundary](patterns/standalone-speech-boundary.md) |
| Approval lifecycle and permission-hook interception | Old approval persists, or another task's permission check appears as human approval | Completion defect reproduced; live hook source observed; 362 tests passed | [Approval lifecycle](patterns/approval-lifecycle.md) |
| Device-only notification policy | Codex completion cards interrupt the board while Mac task state must remain available | Verified once: regression, encrypted USB snapshot, 364 checks; runtime deployed; physical display unconfirmed | [Device completion filtering](patterns/device-completion-filtering.md) |
| Online state published before final handshake ACK | Low host CPU/memory, repeated ready#2 failures, apparent online/offline cycling | False-online defect fixed; Oct 16 board GCM -1 captured before reset; bounded encryption mitigation, 368 tests/P4 build, flash verification, 60-second USB and host-restart reconnect passed once; exact driver trigger unresolved | [Final handshake confirmation](patterns/final-handshake-confirmation.md) |
| Remaining input, output and recovery boundaries | Malformed IPC, slow receivers, oversized persisted files, lyrics failing to recover | Three bounded probes verified once; other paths statically reviewed, not repaired | [Resource boundary audit](patterns/remaining-resource-boundaries.md) |
| Overlapping session token scans with oversized JSONL records | High CPU/RSS, many descriptors for the same session files, device offline while HTTP responds | Verified once with regression tests and live recovery | [Bounded session scans](patterns/overlapping-session-token-scans.md) |
| Overlapping asynchronous USB discovery | Serial port exists but authentication stalls; port opening can outlast polling interval | Verified once by deterministic regression tests | [USB discovery lifecycle](patterns/usb-discovery-lifecycle.md) |

See [unresolved cases](unresolved.md) for incident attribution and remaining hardware checks. Transport readiness alone does not prove that the physical display applied a snapshot.
