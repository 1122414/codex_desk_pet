# Home character rendering

Choose the path by visible mode in `firmware/src/tab5_ui.cpp`. A paired local-art build opens `LifeRoom` and uses its portrait during calls. The tools page still uses the theme and traditional Pet, including the older idle preview where available. Without the optional room pack, inspect the fallback theme and its own motion cache.

For a home animation, check both the first full draw and the unchanged-screen update. Restore the full view on a mode switch, update only the sprite rectangle on pose changes, and preserve precedence for pairing, approvals, calls and event screens. Check the actual board frames, not just the transparent source or a browser Pet preview.

Case: the 2026-11-12 idle preview in `plan_/2026-11-12_agent-life-world.md` uses one timetable for the GIF and the board. The packed frames maintained fixed feet and changed only the eyes during a blink at a fixed breathing phase. Build and application-only deployment were verified once; the physical display appearance and touch switch require direct observation. This distinction applies to the present firmware home/call layout, not to unrelated viewers.

Board check after USB reconnection (2026-11-12, build `6e1998b`): both USB and BLE reported ELF ID 2268426469 (app0 at 0x10000). Over a 64-second sampling window, both links were ready in all 33 samples. Five USB-only `agent.status` requests returned device replies, reported send failures stayed at zero and 11 distinct BLE uptime reports advanced without a reset. USB diagnostics reused older uptime values during traffic; use fresh radio uptime as corroboration and count actual USB replies separately. `scripts/verify-live-tab5.mjs` stopped at the Bridge voice-capability gate; that gate does not measure idle playback. The firmware exposes neither rendered-pose counters nor screen readback over these diagnostics, so this result confirms the running build and links only.

Physical observation after reconnect: the user could see the character and reported an abnormality in motion or switching; the specific symptom was not yet isolated. All 18 packed JPEGs decoded on the host at 384×416. Timing simulation of the shipped table placed the closed pose at 5050–5150 ms: a constant 200 ms draw interval misses it for 100 of 200 starting offsets. Actual board frame intervals were not measured; this is a diagnostic possibility, not a confirmed cause. Check breathing, blinking and each button direction independently before changing the firmware.

## Second preview on 2026-11-12

User observation on v1: the character was visible, but neither mode switch worked reliably; breathing and tuft motion were hard to see and the blink went unnoticed. Distinguish this from USB link health.

| ID | Observed or predicted on v1 | Change and acceptance on v2 | Limits |
| --- | --- | --- | --- |
| M1 | User reported weak motion. On the decoded 384×416 board frames the upper eye outline moved 3 px vertically and the left cowlick edge moved 2 px horizontally. | The same measurements on v2 are 7 px and 12 px respectively. All 19 poses have identical bottom 16 rows and at least 4 px headroom. | These are measurements of packed art, not a judgment about perceived strength. |
| M2 | Closed eyes occupied 100 ms; in simulation, 100/200 starting offsets skipped that pose at a fixed 200 ms draw interval. Physical frame loss on v1 is unproven. | Closed hold is 240 ms; 0/200 offsets missed it in the same simulation. On the board the successful distinct pose counter advanced 8→78 and the closed-pose counter 0→2 during a 13.6-second wait plus status round trip. | Counts measure JPEG draws to the canvas; they are not panel readback. |
| T1 | User reported both directions failed. The old control acted only on release; code discards releases after more than 12 px of drift. That can cancel a tap but is not a confirmed explanation for the user's fingers. | Two separate 186×72 choices act on press and consume the rest of that gesture. Authenticated USB pointer input on the physical board selected theme even with a 20 px release drift; repeating theme stayed in theme, and selecting the preview restored it. | Remote input shares the UI dispatcher but does not exercise the capacitive sensor. |

Validation: \`npm run check\` (395 Node tests and firmware core checks), \`npm run build:firmware\`, and application-only flash verification passed. The original Bridge reconnected on USB and BLE with ELF ID 845253981 and app0 offset 0x10000. Only the USB-only \`agent.status\` device response carries the three optional preview fields (\`idlePreviewSelected\`, \`idlePoseDraws\`, \`idleBlinkDraws\`); the normal Bridge may filter them. The test left the board in preview mode. Physical finger response and the user's perception of v2 remain to be confirmed.

## Room and offscreen verification on 2026-12-15

The default room has separate art, touch targets and full-screen redraw rules. A successful theme switch no longer verifies that path. Pairing, approval, call and alert UI take priority. [Room guide](../../life-room.md) describes the interactions.

| ID | Evidence before | Correction and check | Limit |
| --- | --- | --- | --- |
| V1 | An offscreen M5GFX render showed an opaque magenta square around the actor even when the atlas looked transparent. | In `LifeRoom::sprite`, pass the RGB565 key as `std::uint16_t`. The [M5GFX overloads](https://github.com/m5stack/M5GFX/blob/729297d6e3d657ddc1ec5189bac2f2ea68828085/src/lgfx/v1/LGFXBase.hpp#L1221-L1249) dispatch an untyped integer through another colour conversion. The packer reserves this value and the test checks decoded RGB. | The packed local images must continue to reserve this key. |
| V2 | A long hint by the bed produced 17 frames with a mismatch. At 140700 ms the submitted region ended at x=480 while the bubble extended farther right. | Account for the clamped bubble position on both draw and erase. Compare a persistent display buffer updated only inside returned rectangles with the complete current canvas. After the change, 999 updates matched. The expanded build passed 2,063 updates and 31 images. | Buffer equivalence alone missed V1. It cannot detect every rendering error or read a physical panel. |

Run `npm run test:life-room` after building the P4 image. The dependency file selects the same M5GFX as the firmware. The harness uses a synthetic clock and private assets. It verifies room visits, completion of a first painting, bedtime, gallery, boats, signing and cooperative play in memory.

In one early pass the first USB status after a tools touch still reported the old view. A later fresh session had switched without a repeated touch. An independent query timed out once after reconnect. A repeat verified the tools round trip, reactions 0/7/8/0, restored reading, timer 0→900→0 and a solo studio visit. The final application passed all 18 short pointer taps across six diary/album/close cycles without a delayed status or miss. Remote pointers exercise the dispatcher and display updates. Actual capacitive input and panel appearance still require direct observation.
