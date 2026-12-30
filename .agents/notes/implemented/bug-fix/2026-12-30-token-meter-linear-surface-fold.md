# Agent Note: Token-meter surface fold stays linear on append

Status: implemented

English | [中文](2026-12-30-token-meter-linear-surface-fold.zh.md)

## Problem

`foldSurfaceTokens` returned a fresh copy of the priced surface for every appended surface event. A cold fold of S surface events therefore copied O(S²) array elements. The meter folds a whole log whenever a session's log is fully resident and the meter holds no state for it — every Host restart followed by opening a session that was written before the meter observed it, and every imported or seeded log — so the first turn after a cold open paid that cost before the model request started.

A 16,000-turn, 121 MB session with one compaction spent 42 seconds in that first turn on the reference machine, almost all of it in the array copies, while allocating tens of gigabytes of short-lived arrays. The copies showed up as mark-compact garbage collection and, on a smaller heap, as an out-of-memory abort of the Host; the browser had already given up on `session.prompt` after its 30-second unary limit. Sessions of about 2,000 turns hid the defect because the quadratic term was still small.

## Decision

An append extends the caller's array in place; only a replacement builds a new array. The function keeps its total shape: deriving the message, pricing it, and locating a replacement range are the only fallible steps and all precede the mutation, so a throw still leaves the caller's state untouched and the same malformed event fails identically on every retry. This is safe because neither holder of a surface keeps the live array: `measure()` returns a structured clone and the turn-end checkpoint stores a `snapshotJsonValue` copy. The one place a surface arrives frozen — the state restored for a windowed session — copies the array on restore.

The cold fold is now linear in the log. It still reads every event once when no checkpoint applies; bounding that read by resuming from the checkpoint of a fully resident session is a separate decision that this change does not make.

## Alternatives considered

**Resume from the stored checkpoint even when the whole log is resident.** Rejected here: the stored state equals the window boundary by contract (`consumedEvents === firstResidentSeq`), and relaxing it changes what a windowed session means. The quadratic copy was the defect; removing it restores linear cost without touching window semantics.

**A persistent or chunked surface structure.** Rejected: no consumer needs structural sharing once the per-append copy is gone, and the fold stays a plain array.

**Keep copying and cap the fold.** Rejected: a cap would silently price an inaccurate surface, and compaction plans are cut against it.

## Consequences

Cold-opening a long session and sending a message no longer scales quadratically with the surface. The first turn still folds a log without a usable checkpoint in time linear in the log's size, so a very large log keeps a visible first-turn cost that is reported by the long-session send gate rather than hidden. Code that receives `nodes` from the fold now shares the live array and must copy it before retaining it; the two existing holders already do.

## Testing

`packages/llm/token-meter/tests/surface-fold.spec.ts` pins that consecutive appends return the caller's array. `windowed-measure.spec.ts` covers the restored-frozen-surface path. `apps/web/tests/long-session-send.e2e.ts` measures the cold send on an ultra-long session in CI.
