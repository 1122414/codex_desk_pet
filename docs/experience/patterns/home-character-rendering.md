# Home character rendering

A working Pet atlas or a successful Pet selection does not establish that the Tab5 home illustration will change. In `firmware/src/tab5_ui.cpp`, the call panel draws the selected Pet through `drawPetFrame`. The regular home page uses `drawThemeScene`, caches its theme illustration, and only refreshes selected motion rectangles when the rest of the page is unchanged.

For a home animation, check both the first full draw and the unchanged-screen update. Restore the full view on a mode switch, update only the sprite rectangle on pose changes, and preserve precedence for pairing, approvals, calls and event screens. Check the actual board frames, not just the transparent source or a browser Pet preview.

Case: the 2026-11-12 idle preview in `plan_/2026-11-12_agent-life-world.md` uses one timetable for the GIF and the board. The packed frames maintained fixed feet and changed only the eyes during a blink at a fixed breathing phase. Build and application-only deployment were verified once; the physical display appearance and touch switch require direct observation. This distinction applies to the present firmware home/call layout, not to unrelated viewers.
