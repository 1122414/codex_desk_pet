# Tide interactions

## When an inbox becomes a video feed

T1. Keep the evidence for an interest separate from how often it produces a message. A successful observation or a remembered conversation alone does not establish that the user affected her next choice. Reuse the [matched-input approach](life-storage.md#testing-the-effect-of-a-memory).

In `e044787` an unsent discovery could occupy the first available interruption slot. Subsequent visits were eligible to use the remaining message budget. For a recurring subject, a repeated fallback line also suppressed later questions. The first matched weekly replay produced 20 video messages and one question despite 28 separate explorations.

Use `node --test test/tide-week.test.js` for the regression. Hold the local start time, simulated minute ticks, work intervals, immediate reads, available provider and absence of replies constant. The provider returns a fresh fixture matching the highest-ranked interest. Run with Xcode, Blender, no app data, and app data with zero proactive video allowance. Keep the language model off to isolate control flow.

After `5465352` the two work scenarios each produced 28 explorations, 7 proactive video messages and 4 distinct questions over seven simulated days. The opening question changed from programming to animation. The no-observation scenario produced no task question. A video limit of zero preserved all 28 explorations and 4 questions. These are regression counts for this fixture, not delivery targets. No real week of human response was measured.

## When the origin of a statement is unclear

T2. During real local inference with a synthetic conversation, the model described the speaker's animation work as its own. Another reply offered a creative exercise to somebody who had just expressed fatigue. Narrow the range of first-person claims, keep summaries and tool results on deterministic paths, and choose a listening response for plain fatigue. Test the wording and the state together.

`src/server/tide/service.js` records the path that supplied a new message. A generated question may follow a program-written observation. `test/tide-service.test.js` checks generation, fallback, provenance after reload, a direct question about the previous line, and a title-only discovery. Older entries without evidence remain unclassified. Six local synthetic replies after the first-person change did not repeat the observed ownership error. The fatigue response was separately verified in the service test. These checks do not establish general truthfulness.

## When a preview is blank or appears to play

T3. Distinguish a successful public list response, a valid MP4 prefix, advancing playback time and a useful frame. A 2,930-second Blender lecture had a 4,333,842-byte movie index, larger than the entire 3 MiB budget. Three valid ranges still yielded no playable media. A NASA video faded to black around five seconds.

In `9219c1c` the Blender clip path filters out long lectures and checks the declared MP4 index against the byte budget before fetching a second range. `src/server/tide/browser.js` samples at most five frames and retains the clearest one, using a labelled poster if needed. Reproduced once with actual metadata and verified with a short public Blender video and repeated NASA checks. Both reached five seconds. The Bilibili path only supports list entries and covers. No playback should be inferred from a thumbnail.

## Friends and QQ

T4. A legacy inbox with two unread notices suppresses further prompts. An owner who stays in QQ never clears that count. Use independent opt-in and unanswered counters per QQ identity, keep the cooldown and service-level budgets, and relay only new public material. Check `test/friends-service.test.js` and `test/friends-qq.test.js` with the inbox closed, a second role, withdrawal and restart. Offline checks passed repeatedly.

T5. A mock bot accepted an empty logger. The actual Tencent SDK 1.1.0 called a missing method before completing the handshake. Omit the option to retain the SDK's silent logger. `test/friends-sdk.test.js` drives token, gateway, C2C, image upload, reply and proactive requests on loopback. Verify the actual gateway separately with `npm run friends -- status`. Both authenticated connections and one isolated live model reply were observed. Neither proves delivery to a phone. Avoid token and message logging.

T6. A gallery index can increase without reading. Require a fresh adjacent change in a lifetime counter on the same board, or in the game count on the same diary page. Use `lifeRead` for completed reading pages, never `lifePage`. Treat the first snapshot, new pictures and replies as ineligible. A matched run in `firmware/test_native/main.cpp` changed the next picture's pixels in 64 pairs using a whale suggestion. See [the matched-input method](life-storage.md#testing-the-effect-of-a-memory). The native DSH bridge and the packaged service completed a two-turn encounter against a local fixture. A simulated 503 plus duplicate caused one direct request. The board's older firmware does not receive suggestions.

T7. During startup an offline Mac can fail the synchronous token prefetch before the WebSocket reconnect policy applies. After the transport ends, a matching app ID alone does not imply a live connection. Simulate a failed token request in `test/friends-sdk.test.js`, advance the reconnect clock, then require a real SDK READY and image upload. Keep terminal rejections and unbound identities stopped. After reconnect, resubmission is still subject to the persistent inbound claim. Simulated on the real SDK and on a fake timer, without disconnecting a user's network.

T8. For live acceptance, compare a fresh increment in a board counter to a single encounter claim. Match that claim's identity against the Lobuddy episode source and verify distinct perspectives without printing message text. Repeat after a normal restart and compare both records and the shared reservations to a quiescent backup. A natural shell game produced two model reservations, two distinct notes and no change of painting topic. All three records survived a restart byte-for-byte. This was observed once. During a backup check, ordinary read-only SQLite open failed with code 14 on a closed WAL-mode file. Use an immutable read only on a quiescent, verified snapshot with no WAL sidecar. Never open a running store as immutable.

## Presence and private replies

T9. Two consecutive identical replies were both stored as `chatRule`. The production inbox had local inference disabled and never reached the private model route. Its old fallback reused the last topic after a change of subject. Inspect the saved origin and the private call counter before attributing repetition to the model. Send only newly opted-in private turns, never the historical offline transcript or local summaries. Verify a null or repeated reply leaves a neutral receipt without another call. The `Tide follows a change of subject` and `a busy model` tests in `test/friends-service.test.js` exercise both outcomes. The shared receiver must understand the inbox channel. The older receiver assumed every direct message was QQ.

T10. A desktop interruption reason is not a board activity. A social sample can be missing during focus or cover an entire short nap. Read one paired board independently, preserving a separate baseline for life events. The firmware's `World::sleeping` includes both Rest and Sleep. Recheck around model and browser work, and invalidate the in-flight turn on rest or loss of contact. A later awake sample cannot reconstruct a prior nap. In `test/tide-http.test.js`, changing only the activity must invalidate the conditional GET. Encode non-ASCII activity names for HTTP headers. The isolated `scripts/check-tide.mjs` run verified the sleep indicator, held message, undisturbed draft, wake, source label, failure and disconnect. A simulated transition does not prove the board's state at a past timestamp.

## Checks and limits

- `npm run test:tide -- --native --live` uses synthetic activity, the installed local model, an offscreen WKWebView and a separate Chrome process. Inspect the printed seconds, the card and its message origin. A successful navigation alone cannot establish playback.
- `test/tide-http.test.js` verifies private reads, session checks and absence of private messages from device-facing snapshots. `test/tide-service.test.js` includes cancellation during a pending visit, a chat preempting the browser, read state, failed writes, sleep and a v1 inbox upgrade.
- The [resource checks](remaining-resource-boundaries.md#verification-and-reproducibility) inform the bounded local reader and cancellation during DNS. That check covers the caller releasing a pending request. It makes no claim that the OS interrupts its resolver.
- One running Mac installation retained a naturally triggered question and one separate title-only discovery after reload. The real inbox was inspected by counts only. The first message predated origin metadata. No test messages were added there, and no board commands were required. The two optional system applications were exercised through test adapters only.
