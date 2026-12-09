# Agent Note: A control message can be lost on Windows when a program blocks its loop right after writing it

Status: implemented

English | [中文](2026-12-09-windows-control-message-lost-before-a-block.zh.md)

## Problem

The Windows native lane hung on `cancels a live program and closes its managed process with {…}` in eight runs between 2026-11-22 and 2026-12-09. Each run waited ten minutes for the platform's test timeout and then failed.

The test waited for a side promise. It resolved `entered` inside a binding, awaited that promise, and only then cancelled; the program read `void tools.enter({}); for (;;) {}`. The logs show what that hid: the run's timer fired on time at 600 s and teardown finished within 10–130 ms, with nothing left to clean up. With the default deadline the run had already ended at 120 s; without one the child stayed alive until disposal killed it. The binding call had never reached the Host.

A probe on the real scenario, run on the Windows lane under Node 24.22.3, found where the call went. With stderr markers written just before and just after the call, both markers reached the Host (2 of 150 runs) while the control channel carried nothing after `run`: the child issued the call and the message never arrived. The loss needs the child to block its loop right after the write:

| Program after the binding call | Runs | Lost |
|---|---|---|
| a hot loop | 150 | 1 |
| a hot loop, with stderr markers | 150 | 2 |
| `Atomics.wait` with no timeout | 100 | 5 |
| `setImmediate`, then a hot loop | 100 | 0 |
| the call awaited, then a hot loop | 150 | 0 |

The same pipe shape with a plain script lost nothing in 300 runs, so the trigger inside the Node, libuv and named-pipe stack is not isolated. Blocking writes on the channel (`setBlocking(true)`) lost every message (60 of 60).

[The CI rerun note](2026-11-28-ci-rerun-root-causes.md) had listed this failure as unexplained. In the same window `persistent.spec.ts` "terminates after unacknowledged abort in a loop after await and recreates empty state" lost the text written before its stop; that failure may belong to the same class and is not diagnosed.

## Decision

**The test awaits the binding, and a wait for a binding is bounded and reports how its run ended.**

- `runtime.spec.ts` runs `await tools.enter({}); for (;;) {}`: the program is still in a hot loop when cancelled, and the call is one that is delivered.
- [`programEntered`](../../../../packages/ptc-runtime/ptc-runtime-node/tests/setup.ts) races the binding against the run's settlement and a budget. A run that ends first reports its result; a run that stays pending fails at the budget instead of the platform's test timeout. The cancel and the dispose test use it.
- The transport limitation is recorded in the package README and left open.

## Alternatives considered

**Keep the unawaited call and widen the timeouts.** Rejected: the message is lost, not late, and a wider wait only delays the same failure.

**Blocking writes on the control channel.** Rejected: the probe lost every message, and the cause of that was not pursued.

**A synchronous `fs.writeSync` on the control descriptor.** Not taken: it delivered in the minimal shape, where no message is lost anyway. A write that stays pending can block the program's own thread until the Host reads, and the shape that loses messages was not tried with it.

## Consequences

- The cancel test no longer covers a call left unawaited before a blocking loop. That shape is a stated limitation.
- A model program that breaks "Await tools and cleanup before returning" and then blocks its loop can lose that call on Windows. The run ends at its deadline with no record of the call.

## Testing

[`setup.spec.ts`](../../../../packages/ptc-runtime/ptc-runtime-node/tests/setup.spec.ts) drives the helper's three outcomes through the real provider: a program that reaches its binding, one that returns before calling it, and one that spins without calling it. The two guarded tests pass on Linux; the Windows numbers above come from the probe heads of the pull request.

## Related

- [ptc-runtime-node](../../../../packages/ptc-runtime/ptc-runtime-node/README.md) — the recorded limitation.
- [CI rerun root causes](2026-11-28-ci-rerun-root-causes.md) — the earlier unexplained failure.
