# Agent Note: A restored session loads only the window after its last completed turn

Status: implemented

English | [中文](2026-12-26-session-restore-on-demand.zh.md)

## Problem

Resuming a long session stalled and then died with a JavaScript heap OOM at the default heap of 2240 MB. The JSONL/zstd backend restored by decoding, validating, and freezing the complete log on every open, and that log never shrinks: it is append-only, and compaction only shadows. The owner's session held 374,353 logical events in 13,156 frames. On top of that, about sixty call sites across roughly twenty-five packages read `session.events` on live paths and materialized the prefix again at every turn. Synthetic logs confirmed the shape: 906,000 events restored in 8.7 seconds with 1118 MB of live heap, and an uncompacted 4000-turn session reached 2200 MB at turn start. The earlier [windowed checkpoint resume](2026-09-09-checkpoint-window-fold.md) decision left both gaps open.

## Decision

### Every completed turn is a checkpoint

When `turn/end` is published, `Session` captures the boundary state: the first sequence after the turn, the surface, per-type counts and last positions, the projection rewrites in force, and every service state stored through `setCheckpointState` during that publication. The coordinator offers it to the backend after the durable append, once per boundary. A cold restore loads only the events after that sequence. The rule is stricter than SQLite's replacement-written checkpoint, which keeps a long tool-dense turn inside its window.

### The JSONL backend opens the window

The backend keeps an offset-to-frame directory from a header-only scan and writes a derived sidecar `session.checkpoint.json` beside a zstd log. Opening validates the record against the frame directory and a hash chain over the raw compressed bytes (links of 4 MiB; a write hashes only the bytes since the last link, a cold open re-hashes only the segment after it), repairs a torn tail, and decodes from the frame that holds the base sequence to the end. Any doubt is a cache miss: complete replay, then the record is rewritten from the turn the replay reached, so an older log pays the complete load once. Plain logs stay complete. `readStoredEventAt`, `readStoredRange`, `loadStoredFrom`, and the history and raw-event pages read only what they need.

### Live paths stop reading the prefix

`Session` answers `latestEvent`, `hasEvent`, `countOfEvent`, and `historySummary` from memory and the boundary summary, and streams ranges through `readEvents`. The consumers were migrated: the agent loop, model policy and fallback, retry, token meter, inbox, agent instructions, skills, plans, todos, goals, notifications, hooks, compaction, message projections, titles, session query, the API proxy, subagents, approvals, supervision, permission presets, sandbox policy, terminal, peer host, ACP, and headless. `events` keeps its complete-log meaning and remains only on explicit user-driven paths. A fork still takes its complete seed, streamed from storage.

## Alternatives considered

- Switching the default backend to SQLite: consumers would still materialize the prefix, existing logs would migrate, and its production maturity is unproven.
- Pruning the log at compaction: it breaks the append-only durable format and moves every reader to an archive.
- A full streaming hash on every checkpoint: SHA-256 runs at about 366 MB/s here and would re-read the whole log per turn; the chain keeps a write proportional to the appended bytes.

## Consequences

Restore cost and resident memory depend on the window, not on the history. A window that carries boundary state reads nothing before it except the surface nodes that lie before the window, one read each; before its first request the agent loop also reads the latest stored `request/header`, `request/context`, `turn/start`, and `llm/wire-attempt`. The SQLite backend keeps its checkpoint rule and supplies no boundary state, so its windowed sessions still stream or walk the stored prefix for those answers. Chain links older than the last one are trusted once written. A windowed fork child stays out of scope because it needs a durable-format change. A new fold over complete history must register checkpoint state, or the first turn after a restore reads the prefix.

## Testing

`packages/core/session/tests/turn-boundary.spec.ts` covers the boundary capture and the windowed accessors. `packages/session/session-persistence-jsonl/tests/window.spec.ts` covers record writing, opening, damage, truncation, torn tails, and self-heal. The shared `packages/session/session-persistence/tests/window-contract.ts` runs against SQLite and JSONL. `packages/core/agent-loop/tests/windowed-resume.spec.ts` pins what the first turn after a resume reads, and every migrated package carries a window test whose resolver refuses stored reads.
