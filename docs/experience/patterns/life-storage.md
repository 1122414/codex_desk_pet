# Board state advances while SD files lag

## Signals and isolation

L1 / P1. In the first room build, 24 checks over roughly 117 seconds showed two completed paintings but just one exported bitmap. The reported generation moved from 17 to 19 while the saved flag stayed false. The device had about 20 MB free in PSRAM, yet one sample had only 84 bytes in the largest suitable internal DMA block. A mounted card, a rendered picture and an attempted generation are three different observations.

Read the whitelisted `agent.status` values documented in [the protocol](../../device-protocol.md#板端房间). Compare `lifeCommitted` with `lifeGeneration`, `lifeExported` with `lifeArt`, and `lifeSeries` with completed groups of three actual dates. During startup the export check advances one item per pass. A transient pending checkpoint while transferring a theme or taking a picture is expected.

## Handling

- In `fbfa72c`, the room buffers and the BLE and remote audio queue data moved to PSRAM. The playback buffers feeding the driver retain their original requirements. Check [allocation capabilities](https://docs.espressif.com/projects/esp-idf/en/v5.5.5/esp32p4/api-reference/system/mem_alloc.html) and pair the [capability-aware queue allocation and release functions](https://docs.espressif.com/projects/esp-idf/en/v5.5.5/esp32p4/api-reference/system/freertos_additions.html). The link between internal fragmentation and the original write error is plausible. The original failed allocation site was never captured.
- `firmware/src/life_store.cpp` validates the inactive slot before advancing its committed generation, then checks retained bitmaps in order. A failed earlier export cannot be skipped by a new painting. Existing correct images are compared without rewriting them. Preserve both files if neither slot validates.
- A CRC covers the exact serialized checkpoint. Work can advance between writes. For a power-loss probe restore the last saved bytes. An in-memory object after an uncommitted action may have a stale CRC. An initial long-run harness made this error, then passed after using the last checkpoint.
- `LIF1`, `LIF2` and `LIF3` use 1,232, 2,324 and 3,100 bytes. Check the original size, version, CRC and invariants before importing. On migration in `1904b3c`, make a byte-identical copy of the selected legacy slot and verify it before rotating either slot. A backup write failure leaves the original slots intact for retry. Do not downgrade an active card without making a separate copy first.

## Evidence and limits

`firmware/test_native/main.cpp` covers torn writes, older export repair, corruption in both slots, old event codes, 61 active days, every row of a three-panel bitmap, failed backup writes, and recovery of an unfinished fold and a shared game. See `testLifeStore`, `testLifeJournal`, `testPastimes` and `testShellGame`.

On one Tab5, the LIF1 → LIF2 update kept the three same-day works, selected one and verified three bitmaps. The LIF2 → LIF3 update reported backup generation 133, committed 134, the same first painting and a 15-minute clock. The first independently completed paper boat reached generation 142. One verified hardware migration per encoding. The trigger of an arbitrary future SD controller failure, damage beyond the retained copies and migration to another physical device are outside these checks.

## Pace and persistence

R1 / P2. Count finished activities and write requests over a full day. High frame counts can coexist with a nearly identical short activity loop. A 14-hour simulation of the earlier room turned over 1,300 pages of a short book. Giving the resident a daily reading budget, time between games and a reason to paint again reduced this churn. A deliberate invitation can still start another picture.

- `testPastimes` advances 14 waking hours with three fixed seeds. The observed days each had one boat, three or four read pages and 598–601 dirty checkpoints. These are logical requests, not measurements of flash wear.
- In `9def3a0`, `testLife` independently records the first painting of each of three full simulated dates. It checks when the gallery opens, what appears in it, solo games and written entries without injecting touches. `testLifeJournal` checks gaps and storage wraparound separately.
- A longer host probe advanced one second at a time over 65 dates. Quiet play (seed 3) yielded 131 pictures and continuous media playback (seed 104) yielded 195. A third run with interruptions and 662 restores from sealed records retained 65 selections and 65 boats. These checks exercised the state machine in memory. They do not represent real days of hardware use.
- On one physical Tab5 running `1904b3c`, 115 status reads over 580 seconds showed frames advancing from 120 to 1,816 and committed generations from 137 to 153. Both links were ready at each sample. The boat was first seen complete at 19:53:54, the fourth pair and first completed game at 19:57:28 and writing at 19:57:38 (UTC+8, 2026-12-15). Every sample had three exported pictures and no decode or storage error. Polling does not determine exact transition times.

R3. Varied picture counts can hide a fixed morning sequence. On `4ad3cf9`, simulate seeds 1–64 from epoch 1797296400 at UTC+8 with one-second ticks for seven days. Exclude each first day, leave the room uninterrupted and compare the order of five daily milestones. On 378 of 384 quiet mornings the first finished picture, first page read, finished boat, first completed game and completed writing activity occurred in that order. A second run reproduced this result. Setting the playback flag for the first 30 minutes after 09:00 yielded the same order on 376 of 384 mornings. In both conditions all writing activities finished before 09:25 in simulation.

[World::chooseBreak](../../../firmware/lib/codex_core/src/life_leisure.cpp) prioritizes unfinished work and first completions before the weighted choices. [LifeRoom::drawDay](../../../firmware/src/life_room.cpp) still uses the current counters when rendering the page. The writing flag enables a closing sentence. Compare milestone order and time separately from page content, intermediate poses or the person's impression of variety. The simulation exercised no physical audio, touches or network.

## First natural date change and recovery

On `1904b3c`, 250 successful samples over three observation windows spanned 13 hours 13 minutes on December 15–16 (UTC+8). USB and BLE were ready and storage and decoding errors were zero at all 250 readings. No virtual clock, invitation or simulated touch was used during these windows. The earlier first-day album included a test invitation.

- The last tea sample was at 22:59:59. Sleep appeared at 23:00:04. Before waking, the bedroom was light but the journal still had one page. At 09:00:02 the wake activity opened page two. The first painting finished by 09:02:14, advancing the album from three to four and the daily picks from one to two. Boat two appeared by 09:05:25.
- A [later hardware reset](../unresolved.md) ended this continuous run. After the separate maintenance restart, both dates, both boats, all six paintings, the first selection's recipe and seven games on the current page were retained. On startup only one bitmap had initially been checked. Subsequent readback reached six of six with no storage error. A single early pending sample is not enough to infer loss.
- The largest DMA block fell to 1,908 bytes before maintenance. Commits continued and the sixth bitmap was checked even under this condition. The value returned to 42,996 bytes after restart. This is a counterexample to using a small block alone as proof of failed persistence or cause of a reset.

## Testing the effect of a memory

R2 / P2. The diary can accurately report a shared experience even when it has no influence on future choices. In `1904b3c`, `World::play` records a shared game and acknowledges the guest. The board's voice call context receives the count through [writeLifeContext](../../../firmware/src/device_protocol.cpp). The [QQ world snapshot](../../../src/server/friends/board-life.js) in `4ad3cf9` contains only the current activity and totals for boats and paintings. Neither `World::decide` nor `World::chooseBreak` consults the shared game count. `World::sign` sets a pending star and `World::enter` reads it when starting a new painting.

One host experiment used the four `firmware/lib/codex_core/src/life*.cpp` sources, seeds 1–64, epoch 1797296400 at UTC+8, one-second ticks, no music or interruptions. Copy each world at its first automatic game. Call `ShellGame::reveal(0, guest)` on both, changing only the guest flag. This keeps card choice, timing and random draws equal. After completion, also copy the solo world and call `World::sign(0)` there. Compare each branch with the solo world for 86,400 further ticks.

All 64 guest records differed from solo records. The immediate reply changed, but every subsequent activity and all 80 completed paintings matched, including their pixels. Signing changed the next painting in 48 pairs. The remaining 16 already had stars. This isolates the recorded participation flag. Real touches may also change timing and randomness. The simulation did not evaluate conversations or physical presence. For future changes, check a specific later action or artifact against matched inputs and include a control that should change.

The Mac inbox reuses this test design in [paired desktop scenarios](tide-interactions.md). Changing only the available activity changes the first question. This is evidence for the Mac service only. The board’s shared game flag retains the limitation above.

Repeating the same 64 pairs on `4ad3cf9` reproduced the diary differences, identical activity sequences and 80 identical paintings. Signing still changed 48 next paintings. For a separate test of [friend suggestions](../../device-protocol.md#画作建议), first check that the attached board advertises `lifeInspiration: true`. The Bridge skips the offer when that field is absent. A stored social note alone does not prove that a painting changed.

Using [testFriendInspiration](../../../firmware/test_native/main.cpp) with seeds 1–64, the whale suggestion changed all 64 next pictures. In a second pair of branches, seal and restore both memories and call `World::begin` before inviting the next sketch. Zero of 64 pictures then differed. The unused suggestion lives in `World::inspiration_`, outside the LIF3 record, and startup clears it by design. This comparison tested in-memory restore once, without physical power loss or a live message.

Check for excessive influence as well as absent influence. In a [single-decision design experiment](../../../plan_/2026-12-29_digital-life-design.md#一次独立试算), adding three points for a shared game exceeded the entire two-point spread of the other preferences. The game won all 4,374 combinations without a competing project. A one-point bonus changed 1,457 choices and left 2,917 unchanged. Repeat with a competing project and with the bonus consumed. JavaScript and Python agreed on the enumeration. Actual activity frequencies, persistence and player perception still require separate tests.

## Durable promises

A QQ timeout cannot distinguish a rejected operation from a saved one whose reply was lost. Bridge records a single owner, board digest, event and revision before the attempted write. Compare the event and version with the read-back copy on the same board. Query the original after an ambiguous outcome. An offline cancellation can be issued once only after the current slot confirms a live match. The on-board recovery path and the normal break chooser must *both* ignore the parked game. Keeping the first guest card transient avoids counting a glance as participation after a restart.

In [testLifeAgreement](../../../firmware/test_native/main.cpp), exercise LIF3 bytes with an independent CRC, blocked backup, corrupted readback, a torn new slot, power-up and two guest taps. The verified old-generation marker survives later reboots but does not attest the card is still intact. [Bridge tests](../../../test/friends-service.test.js) drop both kinds of acknowledgements. A separate [wire test](../../../test/device-hub.test.js) caught a missing shared protocol allowlist even though the fake board had accepted every call. Checking a filtered world object alone also missed a project reply entering the next QQ turn. Check the entire subsequent request and leave local queries out of model history.

### LIF4 replay

[The fixed-seed replay](../../../firmware/test_native/life_behavior.cpp) runs with `npm run test:firmware`. It excludes the introductory day. On the first repeated LIF4 checks the original five-step order occurred 3/384 times in quiet and 8/384 with 30 minutes of music, with 24 observed orders per condition and no missing activity. Both produced 384 boats and 384 written entries. The latest writing times were 40,052 and 40,144 seconds after 09:00. The evidence is the first completion of each activity and daily output, not a claim about real-world enjoyment. A dirty tick in this host loop does not measure an actual SD write.

Changing only the participation flag affected later actions in 18/64 pairs. At 18 of 70 solo completion times the latest displayed pixels differed. These are same-time comparisons, not necessarily identically numbered paintings. Signing a boat changed 40/64 next pictures. Separate old-picture, missing-color and three-color tests require different actual sources, verse or retry choices. One failed picture produces one setback event. An activity related to an unaffordable wish cannot by itself prove the wish was achieved.
