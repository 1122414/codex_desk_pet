# Standalone board speech and agent execution

## Signals and mechanism

2026-10-13: the user wanted DeepSeek on a Tab5 with context, tools and spoken replies, independent of the Mac. Existing `PetAgent` ordinary chat forbids tools and the existing `DeviceVoice` requires an authenticated Bridge transport. An existing working DeepSeek text integration therefore does not imply standalone board autonomy or voice tool access.

ESP32-P4 MultiNet supports predefined offline command recognition, not arbitrary dictation. Cloud transcription is one option; a separate LAN transcription service is another. The user first selected LAN transcription and then explicitly changed to cloud transcription for the first trial. Treat that choice as separate from where the agent loop and tools run.

## Diagnosis and handling

- Locate the actual microphone data sink, conversation provider and tool execution path before declaring an agent or speech feature available.
- Keep the board agent loop and tool validation local. Carry structured tool results back into the model context; check cancellation before the main loop applies hardware effects.
- Allocate recordings in PSRAM, cap audio duration, emit valid PCM WAV, and free recordings immediately after transcription. Keep HTTPS work in a worker and hardware access on the main loop.
- Use encrypted USB for provisioning. Project status through an explicit allowlist so even an untrusted device response cannot return key fields.
- Keep interrupted assistant/tool-call groups out of retained history. A successful network or USB acknowledgement does not prove intelligibility or audible speech.

## Supporting cases and verification

Verified once at software level: `test/standalone-agent.test.js` compiles and executes `firmware/test_native/standalone_agent.cpp` against the same native core used by the board. Checks cover tool feedback, bounded complete history, invalid parameters, cancellation and WAV/no-speech boundaries. `standalone agent provisioning is encrypted USB-only and projects no credentials` in `test/device-hub.test.js` exercises authenticated encryption and diagnostic filtering. Full checks: 367 Node tests plus native firmware checks; ESP32-P4 build passed.

Physical microphone, cloud credentials/model availability, spoken output and disconnected-Mac operation remain unverified. The firmware uses existing onboard TTS and does not establish that every ESP32 board supports arbitrary offline speech transcription.

Deployment verified once: an application-only update passed esptool hash verification and real encrypted USB `agent.status` completed. The first CLI request failed because it omitted the existing HTTP mutation `commandId`; the new HTTP CLI integration test covers actual session/CSRF/ID requirements. Read the server mutation contract when adding a CLI; matching only its route and body fields is insufficient. Board diagnostics currently report no keys and disconnected Wi-Fi, so no cloud/voice success is established.

Toolchain boundary: direct `~/.local/bin/pio` failed with missing Python LZMA before touching hardware, whereas `scripts/platformio-command.mjs` selected the working `~/.platformio/penv/bin/pio`. Reuse the project's resolver for flash/backup work too. This is one observed local environment mismatch, not a general PlatformIO defect.

Follow-up verification: R1–R3 in `2026-10-13_standalone-personal-agent.md` cover independent readiness labels, Chinese error explanations and stale execution marks. A blanket `exchange(0)` consumes whichever lease is current, including a newer command's lease; an isolated reproduction showed the newer lease erased. `AgentToolLease` now claims/retires only a matching serial, and every accepted turn advances `AgentTurnGeneration` so an unconsumed old reply cannot replace the next turn. `testAgentReadinessAndToolLeases` exercises old queued commands, old timeouts, duplicate claims, cancellation and turn replacement. Native checks, 368 Node tests and the P4 build passed; physical standalone labels/cloud cancellation remain unverified. This is a verified-once causal mechanism for this single-slot command queue, not a universal rule for unrelated queues.

Sources: [ESP-SR supported recognition models](https://github.com/espressif/esp-sr/blob/master/README.md), [SiliconFlow transcription](https://docs.siliconflow.cn/docs/api/audio-transcriptions-post). These sources document capabilities, not successful execution on this user's board.
