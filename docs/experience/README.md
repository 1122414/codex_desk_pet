# Troubleshooting experience

| Mechanism | Applicability signals | Validation | Reference |
| --- | --- | --- | --- |
| Overlapping session token scans with oversized JSONL records | High CPU/RSS, many descriptors for the same session files, device offline while HTTP responds | Verified once with regression tests and live recovery | [Bounded session scans](patterns/overlapping-session-token-scans.md) |
| Overlapping asynchronous USB discovery | Serial port exists but authentication stalls; port opening can outlast polling interval | Verified once by deterministic regression tests | [USB discovery lifecycle](patterns/usb-discovery-lifecycle.md) |

See [unresolved cases](unresolved.md) for incident attribution and remaining hardware checks. Transport readiness alone does not prove that the physical display applied a snapshot.
