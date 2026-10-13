# Standalone Tab5 voice agent

The Tab5 runs the agent loop, bounded conversation history, tool validation, hardware actions, microphone/VAD and Chinese TTS. It calls the official DeepSeek text API and SiliconFlow transcription API over certificate-verified HTTPS. The Mac is only needed for initial configuration and firmware updates. Normal conversation requires Wi-Fi and the two cloud services.

## Configuration

Use a personal Wi-Fi network that the board can join; a captive portal or enterprise sign-in is not handled by the firmware. Existing Wi-Fi and pairing settings are preserved by non-erasing upgrades. If needed, use the existing USB Wi-Fi configuration panel first.

Copy `standalone-agent.example.json` to an ignored private file and restrict its permissions:

```sh
mkdir -p output
cp standalone-agent.example.json output/standalone-agent.json
chmod 600 output/standalone-agent.json
```

Edit that private file locally:

- `deepseekApiKey`: your DeepSeek API key.
- `speechApiKey`: your SiliconFlow API key.
- `model`: a model your DeepSeek account supports; initial default matches the existing project's `deepseek-v4-flash` configuration.
- `speechModel`: an available SiliconFlow transcription model; initial default is `FunAudioLLM/SenseVoiceSmall`. Provider availability can change; `TeleAI/TeleSpeechASR` is another documented choice.
- `context`: up to 1200 UTF-8 bytes of personal background or preferences. Do not put credentials here. This context is sent to DeepSeek with conversations.
- `enabled`: set to `true` for standalone mode, or `false` to restore Bridge voice behavior.

With a paired USB connection and the current project configuration service running:

```sh
node scripts/standalone-agent.mjs configure output/standalone-agent.json
node scripts/standalone-agent.mjs status
```

Provisioning uses the existing authenticated, encrypted USB protocol. Status exposes only an explicit diagnostic allowlist, never API keys or the configured context. Configuration is stored in board NVS, outside the application image. NVS encryption is not enabled; someone with physical flash access could extract those credentials. Use revocable personal keys and revoke them before transferring the board.

## Use

Tap the character or the existing call button. Speak normally; silence ends each recording automatically. The board transcribes the recording, asks DeepSeek, applies validated tools when requested, speaks the answer locally, and starts listening again after playback finishes. Tap hang-up to end the call. After about 20 seconds without speech it returns to idle. The first version is half duplex; it cannot hear you while speaking.

Try:

- “你好，你是谁？”
- “我刚才说了什么？”
- “现在电量和音量是多少？”
- “把屏幕亮度调到百分之三十。”
- “把音量调到百分之四十。”

Tools query device state, set brightness/volume (0–100), and move to the previous/next known installed pet. Pet selection requires multiple pets to be present in the current device catalog; a failed change is reported as a failed tool result. This release does not add offline dictation, arbitrary code execution, camera analysis, or control of the Mac.

USB diagnostic commands can exercise the onboard agent before speaking:

```sh
node scripts/standalone-agent.mjs message '现在电量是多少？'
node scripts/standalone-agent.mjs status
node scripts/standalone-agent.mjs cancel
```

The message command acknowledges acceptance, not completion. Check `busy`, `completedTurns`, `lastReply`, and `lastError` afterward. A status response is not proof that audio was audible or a UI action was physically seen.

The standalone header reports key configuration, Wi-Fi readiness, listening, processing and local playback independently of a Mac connection. Authentication, rate-limit, model-availability and network failures have Chinese explanations on the board; raw diagnostic codes remain available over USB. A failed automatic listening restart ends the call so that it can be started again.

## Boundaries and recovery

- Raw audio is held in PSRAM (maximum 20 seconds, 16 kHz PCM), sent only to SiliconFlow, and freed after processing. The firmware does not save audio files.
- Transcribed text, configured background, bounded recent dialogue, and device state go to DeepSeek. Keys are only HTTP authorization headers; they are not model context.
- Conversation history is RAM-only, with at most six complete turns and 12 KiB of serialized messages. Power cycling clears dialogue; persistent personal context and credentials remain in NVS.
- Network operations run in a worker task. Hardware tools run on the UI loop and require locally validated parameters. Calls and response sizes are capped. Failed HTTP calls are not automatically retried after tools may have executed.
- Hang-up invalidates queued work and late responses. An in-flight HTTPS call can take its timeout to unwind, so starting a new call may briefly report busy.
- HTTPS requires a valid clock. The board restores RTC time and synchronizes using the existing NTP path. `CLOCK_NOT_READY` indicates the clock still needs synchronization.
- `SPEECH_HTTP_401` / `DEEPSEEK_HTTP_401`: check the relevant key. Other status codes can indicate model availability, rate limits or account balance. Error reporting omits server bodies and credentials.
- `WIFI_OFFLINE` / `HTTPS_FAILED`: check Wi-Fi, internet access and clock. TLS verification is never bypassed.
- Upgrade only the application partition for an incremental trial; preserve pairing, Wi-Fi, voice data and other NVS settings. Do not use `--erase` for this trial.

## Verification status

Stage 1: 367 Node checks plus native firmware core checks passed; native agent tests cover actual request building, tool results, context, invalid arguments, bounds and cancellation. Encrypted USB integration verifies secret isolation. The ESP32-P4 firmware build passed.

Stage 2 passed the same checks and the P4 build. The application-only upgrade passed esptool hash verification and a real encrypted USB status request succeeded. The board reported standalone mode disabled, both keys unconfigured and Wi-Fi disconnected. Cloud calls, microphone accuracy, audible TTS and disconnected-Mac operation remain pending. Full deployment evidence is in `2026-10-13_standalone-personal-agent.md`.

Sources: [DeepSeek tools](https://api-docs.deepseek.com/guides/tool_calls/), [SiliconFlow transcription API](https://docs.siliconflow.cn/docs/api/audio-transcriptions-post).
