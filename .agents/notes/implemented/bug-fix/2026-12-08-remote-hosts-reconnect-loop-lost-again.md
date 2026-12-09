# Agent Note: A remote host keeps retrying a connection lost as its reconnect loop resumes

Status: implemented

English | [中文](2026-12-08-remote-hosts-reconnect-loop-lost-again.zh.md)

## Problem

A session that loses its established connection enters `reconnecting` and a loop retries on `reconnectDelaysMs`. A loss that arrives while a loop is already running is handed to that loop: the state becomes `reconnecting` and no second loop starts. The hand-off read any entry of the loop map as a running loop, and an entry outlives its loop's decision by one turn. When the loop's own `connect()` joined an explicit connect that was already in flight, the loop resumed after that connect answered; if the answered connection was lost in that same turn, the loss was handed to a loop that had already decided to leave. The entry was then removed, the state stayed `reconnecting`, and nothing dialed again until an explicit connect.

The macOS CI lane met this in `continuity.spec.ts` for three pull requests. The test lets an explicit connect recover while the loop waits in its first delay of 1,500 ms; on a slow runner the dial outlasted the delay, the loop joined it, and the race followed. Widening the poll to twenty seconds changed nothing, because the state never left `reconnecting`.

## Decision

**Only a live session ends the loop.** After `connect()` answers, the loop returns when the current session's connection is not aborted, and otherwise continues to its next delay as after a failed attempt. A loss handed to it in that turn is then retried like any other.

The test is deterministic now. [`fixture.ts`](../../../../packages/ssh/remote-hosts/tests/fixture.ts) can hold an `open` and release it without an abort; the new case in [`continuity.spec.ts`](../../../../packages/ssh/remote-hosts/tests/continuity.spec.ts) holds the explicit connect past the loop's first delay so the loop joins it, aborts the answered connection in the turn it answered, and expects the third dial. The original test keeps its 8,000 ms poll.

## Alternatives considered

**Remove the entry from the loop map before the loop awaits `connect()`.** Rejected: the map is also how `reachable()` waits for a loop, and a loop mid-dial is still reconnecting.

**Have the abort handler start a new loop when the found loop has resolved.** Rejected: it would need to inspect a promise's state, and two loops would dial one host.

**Keep widening the test's timeouts.** Rejected: the state never changed; a wider poll only waits longer for the same failure.

## Consequences

- A connection that drops in the turn it answered costs one more delay and dial instead of a manual connect.
- `disconnect` still stops the loop: its abort leaves the loop through the delay, as before.

## Testing

The new case fails on the previous code with the state still `reconnecting` after the poll, and passes with the fix. The `remote-hosts` and `remote-runtime` suites pass (38 files, 229 tests), and `remote-hosts/src/index.ts` stays at 100 % per file.

## Related

- [remote-hosts](../../../../packages/ssh/remote-hosts/README.md) — the reconnect contract the loop keeps.
