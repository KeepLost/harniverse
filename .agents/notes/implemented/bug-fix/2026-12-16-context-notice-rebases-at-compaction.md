# Agent Note: A context notice never describes a conversation a compaction already shrunk

Status: implemented

English | [中文](2026-12-16-context-notice-rebases-at-compaction.zh.md)

- Date: 2026-12-16
- Scope: `@deepseek-ai/dsh-context-nudge`
- PR: pending (this note ships with the fix)

This note extends the delivery rules of the [context management suite](../feature/2026-09-16-context-management-suite.md); its threshold, non-waking inbox, and tool-gate decisions stand.

## Problem

[`dsh-context-nudge`](../../../../packages/context/context-nudge/README.md) queues a context-pressure notice through the non-waking inbox and spaces the next one by growth. Two paths put a notice behind a compaction that measured the history the compaction removed.

The between-step pressure compaction lands inside the pre-step waterfall, after the driver claimed the queued notice for that step. The step then recorded a notice reading `~180000 tokens` directly above the checkpoint that had replaced what it measured, and the model read it as the state of a conversation that had just shrunk.

At `compaction/end` the hysteresis re-armed the first notice, so a conversation still above the threshold was reported again the moment it was compacted. Because the meter's estimate stays anchored on the provider usage of the last request, that figure could sit far above the real occupancy.

## Decision

A committed `compaction/end` is the latest notice point. `lastFireTokens` takes the occupancy the compaction left, so the next notice waits for `refireDeltaTokens` of growth past it and never precedes `thresholdTokens`. The due rule is one expression, `current ≥ max(thresholdTokens, lastFireTokens + refireDeltaTokens)`, with the first notice armed at `lastFireTokens = undefined`; the hysteresis floor still re-arms outside a compaction, and a failed compaction (`error`) changes nothing.

A notice is stale when the conversation is smaller than the occupancy it reports, and a stale notice is withdrawn. Those still queued are withdrawn at `compaction/end`, in a microtask: an inbox splice appends a durable event, which a session observer cannot write while an event is being published. Those already claimed are withdrawn by the plugin's own `agent/pre-step` listener, registered with `{ prepend: true }` so that it sees a compaction that landed anywhere inside the waterfall, before the step records them.

A replacement checkpoint is not a measurement boundary. `compaction/end` closes it one event later, on the occupancy the compaction left.

## Alternatives considered

- **Keep re-arming at a compaction and let the next event fire** — reports a conversation the model has just compacted, which invites a second compaction in the same turn.
- **Withdraw by creation order, recording the compaction seq each notice was measured against** — needs per-notice state with no other consumer; the `measuredTokens` every notice already records decides staleness.
- **Rewrite the stale claimed notice's number** — a notice is a durable system message; replacing its figure invents a measurement nobody took.

## Consequences

- No notice lands behind a compaction with the number measured before it, and a conversation that stays above the threshold after a compaction is reported only after the configured growth.
- A notice queued just before a compaction is withdrawn and delivered again once it is due, instead of being counted as delivered.
- The pre-step check measures once per step that claims one of the plugin's notices; other steps pay nothing.

## Testing

`packages/context/context-nudge/tests/context-nudge.spec.ts` pins the spacing from the occupancy a compaction leaves, the withdrawal of a queued and of a claimed stale notice, the untouched fresh and unclaimed steps, the silent replacement checkpoint, and the failed compaction. `packages/compaction/compaction-basic/tests/compaction-context-recovery.spec.ts` drives the real loop, meter, nudge, and compaction engine: four large tool results queue a notice at the step boundary where pressure compaction lands, and no notice follows the compaction.
