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

## Checks and limits

- `npm run test:tide -- --native --live` uses synthetic activity, the installed local model, an offscreen WKWebView and a separate Chrome process. Inspect the printed seconds, the card and its message origin. A successful navigation alone cannot establish playback.
- `test/tide-http.test.js` verifies private reads, session checks and absence of private messages from device-facing snapshots. `test/tide-service.test.js` includes cancellation during a pending visit, a chat preempting the browser, read state, failed writes, sleep and a v1 inbox upgrade.
- The [resource checks](remaining-resource-boundaries.md#verification-and-reproducibility) inform the bounded local reader and cancellation during DNS. That check covers the caller releasing a pending request. It makes no claim that the OS interrupts its resolver.
- One running Mac installation retained a naturally triggered question and one separate title-only discovery after reload. The real inbox was inspected by counts only. The first message predated origin metadata. No test messages were added there, and no board commands were required. The two optional system applications were exercised through test adapters only.
