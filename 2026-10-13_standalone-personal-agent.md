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
