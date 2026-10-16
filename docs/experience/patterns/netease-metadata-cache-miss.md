# NetEase playing-cache metadata misses

## Signals and mechanism (M1)

On 2026-10-16, USB was ready with advancing receive timestamps, but the Bridge media snapshot was failed with an empty title and `网易云当前曲目信息不完整`. Direct `MacosMediaProvider.current()` reproduced the same failure. A read-only descriptor check found an actively read NetEase `.uc!` cache file; neither `dbTrack` nor `historyTracks` contained its song ID. Other local metadata tables inspected also had no matching song record. This is a metadata acquisition failure before board display or lyrics retrieval.

`MacosNeteaseMediaProvider` assumed that every playing cache ID had local metadata and cached `{songId, metadata: null}` before validating it. Later polls of the same song reused null and did not requery the database. This explains persistence even if the metadata later appears. The reason the player had not populated its local tables was not established.

## Handling and limits

`src/server/macos-desktop-information.js` now requests public song details from the fixed NetEase HTTPS endpoint only when local metadata is null. The response must have code 200, the exact current song ID, title and duration. Requests reuse `fetchBoundedJson` with a 64 KiB response limit and 5-second socket inactivity timeout. Only valid metadata is retained. Failed lookups have a 30-second same-track retry deadline, while local database reads remain eligible to recover sooner. This adds no dependency and never writes the player's database or sends its credentials.

Local metadata remains preferred. Malformed local JSON and malformed non-null metadata retain explicit failure handling. Track metadata fallback does not resolve inaccurate decoder timing, missing lyrics, the R4 failed-lyrics cache, or R5's lack of a global HTTPS deadline in [the resource boundary audit](remaining-resource-boundaries.md). The NetEase endpoint is an existing service API, not a guaranteed stable integration contract. Library availability and offline network behavior remain relevant.

## Verification

- Before implementation, `NetEase missing local metadata uses matching remote song details and caches only success` failed with the original incomplete-metadata error. `NetEase metadata failures back off, reject mismatched songs, and recover the same track` also failed because no remote recovery occurred.
- Both regressions passed after the change; all 20 desktop-information tests passed. Tests cover valid cache hits, exact song-ID matching, bounded request options, temporary network failure, cooldown and same-track recovery.
- `npm run check`: 370 Node tests and native firmware checks passed.
- Direct live metadata-only validation returned a complete playing song after the user moved to another song. No LRCLIB request was made by this validation. Runtime deployment was subsequently completed after the user explicitly allowed the existing LRCLIB fallback. Physical board display acceptance remains unverified.

Validation status: metadata recovery verified once with a real player; deterministic recovery tests passed. This is not a full media subsystem audit.


## Runtime deployment and transport acceptance

The user explicitly authorized sending song title, artist and album to LRCLIB when the existing NetEase-first lyrics lookup needs its fallback. The earlier live validation that could contact LRCLIB had been rejected by automatic approval review; it was not executed. A separate metadata-only NetEase validation succeeded before authorization.

On deployment, the installed media module exactly matched `813c7a1^`. Preserved it in ignored `output/2026-10-16-media-runtime-before.js`, syntax-checked the replacement, atomically replaced only `src/server/macos-desktop-information.js`, and restarted the existing LaunchAgent without modifying its configuration. The installed source then matched `813c7a1`, SHA256 `83d3fc561bbe8fd54d7a7be57fc2c73b8fe412b362f2e0a5331e7f102f0e3acd`. No board flashing was required.

Before deployment, the live media snapshot still had status failed, empty title and the incomplete-metadata error. After deployment, five samples over about 20 seconds showed playing, complete title/artist/album, synced lyrics, five lyric lines and one active line, no media error, and advancing playback position from 140,009 to 159,549 ms. USB and BLE were ready in all five samples. Temporary pending/queued messages drained; the final sample had zero pending ACKs and zero queued messages on both transports, with advancing receive times. This verifies host acquisition, lyric-window production and acknowledged transport updates once; it does not independently prove physical rendering, lyric alignment accuracy, or which remote lyrics source supplied this successful result.
