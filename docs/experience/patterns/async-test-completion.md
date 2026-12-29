# Waiting for observable completion

## Signals and mechanism

A wall-clock pause measured from spawn includes process startup, HTTP latency, scheduling and file writes. Under load it can finish before the event that a test needs. Keeping the acceptance threshold intact and moving the interruption to the required event distinguishes a timing error in the fixture from missing work in the service.

## Cases

- [Hardware recorder test](../../../test/hardware-acceptance-cli.test.js). The [earlier report](final-handshake-confirmation.md) and a later full run both saw an intermittent sample-count failure. In the 2026-12-29 run, the 1,300 ms interrupt left fewer than two samples. Adding 420 ms only to the fake observation response reproduced a failure. The [recorder](../../../scripts/run-hardware-care-acceptance.mjs) writes its progress marker after replacing the checkpoint. Accumulate decoded stdout across chunks and interrupt once after the second marker. Verify the signal acknowledgement and on-disk record, then resume. The delayed case passed with all original sample and conversation checks. The normal full run also passed.
- [Virtual board](../../../scripts/verify-virtual-tab5.mjs). The first success can still be in the result list while the duplicate is in flight. Match the command ID, success and duplicate flag before checking that a focus or reminder was created exactly once.
- [Vision test](../../../test/vision-agent.test.js). Wait for the session callback before checking a completed capture. In [testLifeGoals](../../../firmware/test_native/main.cpp), wait for a new choice after the window scene before deciding a new picture had no effect. See [storage replay](life-storage.md#lif4-replay).

## Limits

Bound a missing event with a test deadline or a finite fixture. Keep the independent state assertion. When elapsed time itself is a requirement, measure that deadline directly. These checks do not settle [field incidents](../unresolved.md) or assert a particular latency on the device.
