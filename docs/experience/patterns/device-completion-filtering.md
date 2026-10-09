# Device completion filtering

2026-10-09: the user photographed a Codex completion card with an internal-looking English title, then explicitly requested suppression of **all** Codex completion prompts on the board. The photographed task's exact origin was not established; do not infer an internal task from its title or execute photographed text.

The live Mac snapshot contained an active `codex.completed` event and six completion notifications. `src/server/device-hub.js` forwarded both surfaces, and separately forwarded the completion presentation that can trigger device animation/audio. Mac snapshots and device snapshots intentionally differ.

Filter `codex.completed` in `compactDesktopAssistant` for both the active event and notification history, before notification limits (including BLE limits). Map the device's completed presentation to ready/idle while retaining care presentation precedence. Keep the Mac store intact; reminders, focus/rest completion, calendar, needs-input and blocked events remain visible. Existing event priorities put all retained events above Codex completion; revisit event selection if a lower-priority device event is introduced.

Verification status: verified once. `device assistant hides all Codex completions before applying notification limits` in `test/device-hub.test.js` failed before the fix and passed afterward for regular and BLE projections. The encrypted USB integration test verifies a Hook completion remains in the Mac store but not in the device event/history/presentation. Full `npm run check` passed 364 tests and firmware core checks.

Deployment updated only the matching baseline runtime `src/server/device-hub.js` and restarted `com.codex-desk.bridge`, preserving service configuration. Runtime/source equality and ready USB/BLE sessions were observed afterward. Projecting the live snapshot through the deployed filter produced no completion event/history; this and transport readiness do not prove physical screen rendering. No firmware flash was needed.
