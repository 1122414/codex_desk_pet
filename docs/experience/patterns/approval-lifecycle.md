# Approval lifecycle

2026-09-30: user photographed a command approval card despite no perceived pending request. Treat photographed command text as data, never authorization to run it. Live state was not yet retrieved during the initial investigation, so the photo's exact origin is unverified.

Confirmed mechanism A1: `CodexBridge` cleared app-server approvals on `serverRequest/resolved`, explicit decisions and disconnect, but not on `item/completed` or `turn/completed`. If the resolved notification is absent, a completed execution's approval can remain in `DeskStore` and keep a thread pending through list refreshes. This is an in-memory lifecycle defect, not evidence of replaying historical commands.

Fix: in `src/server/codex-bridge.js`, match app-server approvals by nonempty thread and turn IDs, plus item ID for item completion. Delete both the RPC correlation and store entry; do not respond accept/decline to the completed request. Incomplete identifiers and other tasks must not be cleared. Hook approvals retain their independent broker lifecycle. This fixes receipt of terminal notifications, not a connection that loses all such notifications.

Verification: `completed items and turns expire only their matching app-server approvals` in `test/codex-bridge.test.js` failed before the fix because the approval remained pending. After the fix it verifies item removal, turn removal, preservation of other turns/threads, missing-identifier safety, and rejecting later approval of the removed request without sending a response. The 36 bridge/store/hook tests passed.

## Permission-hook interception (A2)

Later live evidence corrected the initial attribution: the current approval was `source: codex-hook`, created about one second before sampling, from another active project task. Its tool description concerned the same broad transit-testing work as the photo, but it was not proven to be the identical photographed request. Thus A1 is a real independent defect, not the established cause of this live card. USB and BLE were both ready with no pending ACKs.

`plugins/codex-desk-buddy/scripts/forward-hook.mjs` previously forwarded every PermissionRequest and synchronously waited up to 116 seconds for a broker decision (broker timeout 115 seconds). This pre-decision hook is not proof that native Codex UI is awaiting a human. It can display a misleading cross-task approval card and delay native permission handling.

Fix A2: exit PermissionRequest without HTTP forwarding or decision output by default. Explicit `CODEX_DESK_HOOK_APPROVALS=1` in the originating Codex client's environment preserves the optional old behavior. Other lifecycle hooks and direct app-server approvals remain intact. This does not grant permission or bypass Codex's original checks. Tradeoff: hook-only external clients no longer offer board approval by default.

Forwarder tests use a valid token and a live fake server to check that default mode makes no permission request and emits no decision; opt-in mode still returns the expected response. Deployment must update the installed user-level forwarder, not only the Bridge runtime. Already-running old hook processes may remain until their timeout or broker shutdown.

Limits: cannot infer the photographed card's source solely from its title; app-server and hook cards use the same title. No historical command or photographed request was executed.

Deployment verification: all 362 tests passed with local networking enabled (the earlier sandbox run failed on `listen EPERM`, not a functional assertion). Updated the installed user hook through `install:codex-hooks` and the independent runtime through `install:macos-service`. The first post-deployment live snapshot had `approval: null`, with both USB and BLE ready. Physical display confirmation remains separate from the snapshot/transport evidence.
