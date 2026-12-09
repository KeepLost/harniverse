# Agent Note: Host-only session-projection units

Status: implemented

English | [中文](2026-12-08-host-only-session-projection-units.zh.md)

## Problem

The [`SessionProjectionRegistry`](../../../../packages/session/session-projection/src/index.ts) published every registered key: a unit's `view` was schema-validated into each snapshot and summary row and fed to each change listener, and the carriers turned those into `session/projection` frames. Three pieces of host-side state therefore reached their readers another way. The goal tools scanned the open turn's events on every call to find direct human input and the goal rounds. The compaction backend scanned the session log backwards at summarization time for the route that last answered — the deviation recorded in the [wave-8 fix batch](../bug-fix/2026-11-24-wave8-upstream-fix-batch.md). The todo reminder registered its schedule with a constant `undefined` view and `summary: false`, so the key reached every client as `undefined`, and read the state back through `checkpoint()`, which clones it — the deviation recorded in the [todo reminder note](../feature/2026-11-30-todo-update-reminder.md). The official tree holds two of the three as host-only projections (`0ed83eadf9`, `77e491f9b0`), which this tree could not port.

## Decision

**A unit without a client view is a host-only unit.** `registerHost(definition)` takes a [`HostProjectionDefinition`](../../../../docs/subsystems/session-projection.md) — a key, `init`, `apply` and `stateVersion`, with no `SessionProjectionMap` entry — and returns a `HostProjection` whose `stateOf(session)` reads the state and whose `dispose()` releases the registration. The registry drives, lazily folds, checkpoints, restores and hydrates such a unit like any other, and its rows count in `restoreFloor()`. `snapshot()`, `summaryKeys()`, the change feed, `viewCheckpoint()` and the client values of `restore()` skip it. The official shape — one `register` with an optional `wire` block, returning an awaited handle — was not adopted: this tree's `register` is synchronous and returns a disposer, and every registrant declares `schema`, `view` and `summary` at the top level. A second method leaves all of them untouched.

**A host read is at the Session's current cursor.** A Session appended outside a SessionStore publishes no `session/event`, so the eager drive never advances its cells; `stateOf()` folds the events past the cell's watermark before reading.

**Three consumers read a host-only unit.**

- [`tool-goal`](../../../../packages/goal/tool-goal/README.md) registers `goalToolTurn`: reset at `turn/start`, cleared at `turn/end`, recording whether a `user`-sourced message and which goal rounds were committed in the open turn. `goalToolExecution` takes a reader of that state and answers the same rejections; the package injects `sessionProjections`, as the official commit does.
- [`compaction-basic`](../../../../packages/compaction/compaction-basic/README.md) registers `compactionAnsweredRoute`, the provider and model of the latest `assistant/message`, and reads it where the reverse scan stood. The chain of summary routes is unchanged.
- [`tool-todo`](../../../../packages/todo/tool-todo/README.md) registers `todoReminder` through `registerHost()` and reads the schedule through the face; the schedule is still validated before use, so a corrupt checkpoint row disarms reminders as before.

**Three compositions follow the new injections.** `compaction-basic` injects `sessionProjections`; `examples/jsonrpc-agent/cordis.yml` mounted the engine without the registry and now mounts both. The [`agent-spine-demo`](../../../../packages/examples/agent-spine-demo/README.md) bundle mounts the goal tools in code and mounts the registry beside them. [`compaction-lossless`](../../../../packages/compaction/compaction-lossless/README.md) mounts a subclass of the engine under its own `inject` list, which names the service as well.

## Alternatives considered

**Make the registry optional for the compaction engine and keep the reverse scan as the fallback.** Rejected: one fact with two readers, and an engine mounted without the registry would silently lose the route that last answered. Every other composition that mounts the engine already mounts the registry.

**Keep the reminder's `undefined` view.** Rejected: the key still reached every client, and each pre-step read cloned the state through `checkpoint()`.

**List every transitive dependency as a tsconfig reference instead of a read face.** Not applicable: the three units are new state, not existing units made host-only.

## Consequences

- A host-only key never shares a registration with a client unit; the attempt throws, like a `stateVersion` mismatch.
- The persisted cache stores a host-only unit's rows. A cache written before the unit existed pulls `restoreFloor()` to `0` once, and the next write stores the row.
- `HostProjectionDefinition` and `HostProjection` are linked types on the [session-projection subsystem page](../../../../docs/subsystems/session-projection.md).

## Testing

[`registry.spec.ts`](../../../../packages/session/session-projection/tests/registry.spec.ts) drives a host-only unit through the real registry: read through the face and absent from snapshots, summary rows and the change feed; a lazy first fold and no fold on a client read; checkpoint, restore floor, restore, `viewCheckpoint()` and hydrate without a client value; the read at the current cursor of a Session no drive observes; sharing between registrants and the read ending with the last one; the refused sharing with a client unit in both directions; `stateVersion` validation; removal with the owning fiber. [`projection.spec.ts`](../../../../packages/goal/tool-goal/tests/projection.spec.ts) pins the `goalToolTurn` fold and its checkpoint round trip, and `tool-goal.spec.ts` runs the tools over it with the registry mounted. [`answered-route.spec.ts`](../../../../packages/compaction/compaction-basic/tests/answered-route.spec.ts) pins the answered-route fold, and the compaction suites run the engine with the registry, including the real Loader composition with its new row. The todo suites pass unchanged: the reminder's host-only behavior was already pinned.

## Related

- [Session projections](../../../../docs/subsystems/session-projection.md) — the unit contract, the read face and the registry.
- [Model-facing goal tools](../feature/2026-07-19-model-facing-goal-tools.md) — the authority split the projection serves.
- [Todo update reminder](../feature/2026-11-30-todo-update-reminder.md) and the [wave-8 fix batch](../bug-fix/2026-11-24-wave8-upstream-fix-batch.md) — the two deviations this retires.
