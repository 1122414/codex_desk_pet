# Tab5 standalone personal agent

## Outcome

The Tab5 calls DeepSeek over verified HTTPS, maintains bounded conversation context, executes allowlisted board tools, records microphone input, sends it directly to SiliconFlow transcription, and speaks replies through existing onboard Chinese TTS. No Mac Bridge is needed during normal conversations. The user selected cloud transcription for the first trial; arbitrary Chinese dictation does not run on the ESP32-P4 itself.

## Stages

1. Implement and verify the board agent, context, bounded tool loop, HTTPS client, USB-only credential provisioning, and a configuration/diagnostic CLI. Commit after native tests, protocol tests, full checks, and firmware build pass.
2. Connect the existing microphone/VAD to cloud transcription and onboard TTS, provide continuous conversation and cancellation, document configuration, and verify the end-to-end path. Commit after targeted tests, full checks, and firmware build pass. Then perform a non-erasing upgrade and physical acceptance when configuration and services are available.

## Acceptance checks

| ID | Before (inspected) | Required result |
| --- | --- | --- |
| S1 | DeepSeek and history run on Mac | Board sends requests and retains bounded complete turns without Bridge |
| S2 | Ordinary chat cannot control board | Valid tools read actual device state or change brightness/volume/pet; unknown tools and invalid parameters do not execute |
| S3 | Credentials stay on Mac | USB-only encrypted provisioning; secrets never appear in status, snapshots, errors, or source control |
| S4 | Mic packets require Bridge | Board sends WAV directly to SiliconFlow and receives text |
| S5 | Voice reply depends on host synthesis | Onboard Chinese TTS plays the reply, then continuous mode listens again; hang-up cancels pending work and prevents late tool execution |
| S6 | USB readiness alone cannot establish usability | Observe real recording, transcription, model reply, tool effect, spoken reply, and operation without a Bridge connection; report missing evidence explicitly |

## Constraints

- Reuse the installed framework, ArduinoJson, ESP HTTP/TLS certificate bundle, microphone/VAD, and offline TTS. Do not add a model runtime or new third-party dependency.
- Keep existing paired Bridge behavior available when standalone mode is disabled.
- DeepSeek and SiliconFlow endpoints are fixed to their official HTTPS APIs; do not follow redirects or accept model-generated URLs.
- Limit recordings, response bytes, history, tool calls, network timeouts, and queues. Run network work outside the UI loop; execute hardware tools on the main loop.
- Preserve NVS and voice data during firmware upgrades. Cloud API and physical acceptance require actual configured services; mocks and successful compilation are not physical proof.

## Observed validation

- Stage 1 committed as `c122a90`: 367 Node tests and existing native firmware checks passed; ESP32-P4 firmware compiled successfully. An encrypted virtual USB session transferred configuration while keeping both test API keys out of wire text and returned diagnostics.
- Stage 2: the same checks passed with native WAV tests for PCM format, recording size, no-speech rejection and reuse after finish. The real firmware compiled with local microphone callbacks, direct cloud transcription and onboard TTS.
- Actual DeepSeek/SiliconFlow requests and human voice/physical audio acceptance remain pending until API credentials are configured. The private local configuration template has empty keys; no cloud success is claimed from mocks.

## Physical deployment, 2026-10-13

- Stage 2 committed as `cd4a2bc`. Backed up the old application partition (6,553,600 bytes) to ignored `dist/firmware/backups/2026-10-13-before-standalone-app0.bin`.
- Wrote only the application at `0x10000`, 3,400,288 bytes; esptool reported a successful hash verification. SHA-256: `ace260c8d6621a93dd94648118e763a09ab7f12ff6969dcdac0f7dc1fc1fa90e`. NVS, Wi-Fi settings, pairing and voice data were not written.
- Updated only the four Mac configuration-service code files after confirming the old runtime matched the original source baseline. Backups are in ignored `output/runtime-before-standalone`; the LaunchAgent configuration was preserved.
- The generic `~/.local/bin/pio` failed before touching the board because its Python lacks LZMA. Retried using the project's existing `resolvePlatformioCommand()` result (`~/.platformio/penv/bin/pio`), which is also used by successful builds.
- macOS rejected one immediate LaunchAgent reload with bootstrap error 5; a later retry restored the service with its original plist.
- First CLI status invocation exposed a missing HTTP mutation `commandId`. Fixed the CLI and added `standalone CLI uses the real HTTP session, CSRF and mutation command ID contract`.
- A real encrypted USB `agent.status` succeeded: enabled/configured/speechConfigured false, busy false, Wi-Fi disconnected, zero completed turns. This confirms new firmware command handling and diagnostics, not a completed voice conversation.
- A real `agent.message` while disabled/unconfigured returned `AGENT_UNAVAILABLE_OR_BUSY`, as expected; no answer was fabricated. Final `npm run check`: 368 tests and native firmware checks passed, including the CLI HTTP contract regression.
- Remaining required inputs: valid DeepSeek and SiliconFlow keys in the ignored private configuration file, and a Wi-Fi network the Tab5 can join. Until then, S1/S2/S4/S5 have software validation but no real cloud/voice success; S6 remains incomplete.
- `npm run release:firmware` passed on clean commit `dd4625f`; the six-component release package and factory image were verified. The published application hash matches the application written to the board. The former `dist/firmware/v0.5.0` package was backed up before replacement. Factory image SHA-256: `cb314e72f5bafc0f2ba162669d93e34bed313113cad6d95108eac25df62b8fe4`.

## Follow-up without API credentials

The user deferred credential setup and requested continuing other implementation. This stage fixes only issues in the existing standalone path:

| ID / priority | Evidence and before behavior | Proposed handling / expected result | Risk / status |
| --- | --- | --- | --- |
| R1 / P1 | `Tab5Ui::drawStatus` uses `bridge_connected` to say offline; a configured standalone board can therefore appear offline without its Mac (predicted from code, not physically measured) | Derive standalone readiness from worker, keys and Wi-Fi; label listening/playback/busy independently of Bridge | Software tests/build passed; physical labels pending; Bridge-mode labels retained |
| R2 / P2 | Firmware forwards raw `SPEECH_HTTP_*` / `DEEPSEEK_HTTP_*` codes to the visible conversation (code inspection) | Map bounded known codes to Chinese explanations; unknown strings use a generic safe message | Software tests/build passed; raw codes retained in USB diagnostics |
| R3 / P1 | Main-loop `pending_tool_serial.exchange(0)` erases a newer lease when consuming an old queued command; generation changes only on cancellation also permit an old outcome to survive a newly accepted turn (code inspection) | Claim/retire only an exact matching lease; assign each accepted turn a fresh generation; end a failed automatic listening restart | Native regression passed; real cloud cancellation remains untested |

Targeted acceptance: native readiness/error cases for R1/R2; stale command, old timeout, one-time claim and hang-up sequences for R3; full project check and ESP32-P4 build. No real cloud speech or API credentials are required for this stage.

| ID | Test / steps | Expected before | Expected after | Actual evidence / status |
| --- | --- | --- | --- | --- |
| R1 | `testAgentReadinessAndToolLeases` in `firmware/test_native/main.cpp`: disabled, failed-worker, missing-key, disconnected-Wi-Fi, ready, recording and playback cases | Predicted: Bridge absence labels the standalone board offline | Standalone status follows its own readiness; Bridge mode stays separate | Native checks passed; real P4 build passed; physical display not measured |
| R2 | Same native suite: authentication, throttling and unknown-error cases | Predicted: raw code or arbitrary error string shown | Known Chinese explanation; unknown string safely generalized | Native checks passed; cloud failure replies not generated |
| R3 | Isolated old atomic-operation probe; native stale-claim, old-retire, duplicate-claim, cancel and fresh-turn cases | Observed isolated old operation: stale claim false, newer pending lease became zero | Old command leaves new lease valid; timeout/hang-up removes only applicable work | Old operation reproduced; corrected native tests passed; no unsafe firmware restoration |

Final verification: `npm run check` passed 368 Node tests and native firmware checks; `npm run build:firmware` passed. No credentials were read or provisioned and no cloud API request was made during this follow-up.

Committed follow-up implementation: `57b7a04`. The release package passed verification and the application-only update passed esptool hash verification. Application: 3,402,352 bytes, SHA-256 `9a7e63d7008f7c327bab775cfa4a7c70de1b74fb5bd1be9fe723a93da010e374`; factory image SHA-256 `ef0213a5b0daecbab0c98adb290b16a39221f43dd192045ca84c86c76221d54b`. The previous working package is preserved at ignored `dist/firmware/backups/2026-10-13-before-agent-recovery-release`. NVS and voice-data partitions were not written. The background service recovered and a real encrypted USB `agent.status` succeeded; its disabled/unconfigured/Wi-Fi-disconnected state remained unchanged. Physical standalone UI and cloud speech remain pending as the user deferred setup.
