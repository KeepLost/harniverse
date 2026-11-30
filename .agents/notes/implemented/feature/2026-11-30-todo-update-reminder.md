# Agent Note: Opt-in stale-list todo reminders on the session-projection seam

Status: implemented

English | [中文](2026-11-30-todo-update-reminder.zh.md)

## Problem

The `todo_write` description asks the model to update task status as work changes, but that instruction lives only in the tool description. A model can keep using other tools and produce many assistant messages without reconciling an unfinished list, and the durable list then diverges from actual progress: its planning value for the model and its progress value for readers both decay.

A reminder has to detect that drift without making todo updates mandatory for trivial work, duplicating authoritative task state outside the session log, or changing the generic agent loop. Its cadence has to survive resume and compaction, it must not tell an agent to call a tool that the agent's scoped tool policy hides, and it must stay out of shipped compositions until a deployment opts in.

## Decision

The reminder policy is a port of upstream DeepSeek Harness commit `ad9c7144d2` ("feat(todo): remind agents to reconcile stale task lists", pin `841f76d3c5`) into [`@deepseek-ai/dsh-tool-todo`](../../../../packages/todo/tool-todo/README.md), behind the optional `reminder` configuration block: `enabled` (default `false`), `intervalSteps` (default `64`), and `maxReminderChars` (default `16384`). Shipped compositions do not set it — the base bundle's tool-todo row ([`cordis.patch.yml`](../../../../packages/bundle/base/cordis.patch.yml)) leaves reminders off — and the downstream `autoContinueIncomplete` turn-end continuation is unchanged; the two policies share only the package.

While `reminder.enabled` is `false` the plugin registers nothing for reminders: no projection unit, no listener, no tokens. When it is `true`, the plugin advises every agent whose current tool view exposes `todo_write`. It does not create a list, mutate todo state, block a model step, reject a final answer, or infer task completion.

### Scheduling authority

The raw Session event log is the only scheduling authority. The plugin registers a `todoReminder` unit on `ctx.sessionProjections` that folds three records: an unfinished `todo/write` stores that event's list and resets the counter; a completed or empty `todo/write` clears it and resets the counter; each later `assistant/message` increments the counter while unfinished work exists. A `user/message` whose source kind is `todo-reminder` resets the same counter.

An accepted `agent/pre-step` appends a reminder when the counter reaches `intervalSteps` and `todo_write` remains visible to the calling agent. The listener is prepended and delegates first, so a rejected decision or an aborted signal appends nothing, and the reminder lands after the context the downstream listeners produced. A reminder becomes the next cadence anchor only when the loop appends the returned message.

The unit is a derived index over immutable event data, not a second authoritative todo store. A reopened Session, a compacted conversation (compaction appends while retaining the source events), and a checkpoint-restored Session all rebuild or advance the schedule from raw events. The reminder deliberately does not read the client-facing `todos` projection: it follows the latest writer-authored list regardless of what the UI projection shows.

### Model context

Each reminder enters the accepted current-step message batch as a durable user-role `<system-reminder>` that names `todo_write`, explains whole-list replacement and the three statuses, permits rebuilding or clearing stale tracking, and asks the model not to mention the maintenance message. The source is `{ kind: 'todo-reminder', form: 'snapshot', sections: [{ name: 'todo-reminder', text }] }`, declared as `TodoReminderSource` in [reminder.ts](../../../../packages/todo/tool-todo/src/reminder.ts) and merged into `MessageSourceMap` there; the package root re-exports the type so loading the root loads the merge.

`maxReminderChars` covers the complete model-visible text. When truncation is necessary, the renderer keeps a contiguous excerpt centered on the transition from completed work to the first unfinished item — that item first, then its immediately preceding completed item, then the following work, then spare characters for earlier completed items — and replaces the rest with one exact omission marker. The schema rejects a cap below the length of the fixed guidance plus that marker.

### Deviations from upstream

Each deviation follows from a contract this tree holds that upstream does not, or omits an upstream artifact this tree has no mechanism for.

- **Host-only unit through a constant view.** This tree's [`SessionProjectionRegistry`](../../../../packages/session/session-projection/src/index.ts) has no host-only unit kind: every unit declares a `SessionProjectionMap` key and a `view`, and the registry publishes every changed view on the `session/projection` push frame. The unit therefore declares `todoReminder: undefined` in [types.ts](../../../../packages/todo/tool-todo/src/types.ts), returns the constant `undefined` from `view` (the registry's stable-reference rule for internal-only state changes), and opts out of summary rows. No frame ever carries the key, serialized projection blocks omit it, and clients read it as capability absence. The listener reads the folded state back through the registry's `checkpoint` face. When the registry gains upstream's host-only units and `handle.stateOf`, the key, the wire schema, and the checkpoint read collapse into that shape.
- **Validated persisted schedule.** This tree's registry restores a persisted checkpoint row without validating it, where upstream validates with `stateSchema` on restore. The listener validates the row against the schedule schema before use; an unreadable row disarms reminders until the next `todo/write` replaces it, because the reminder is advisory and must never fail a step.
- **Optional seam.** Upstream makes `sessionProjections` a required injection; this tree keeps `inject = ['tools']` and mounts the reminder under `ctx.inject(['sessionProjections', 'tools'])`, as the `todos` unit already does, so a composition without the registry registers nothing for reminders even when they are enabled.
- **Explicit source type.** Upstream types the source as `{ kind: 'todo-reminder' } & ContextFormed`; this tree names each source with its own interface and its concrete form, so `TodoReminderSource` declares `form: 'snapshot'` with `sections`.
- **Test harnesses.** This tree has no `dsh-tool-registry-native` or `dsh-tool-testkit`, its `agent/pre-step` payload carries no `modelSelection`, and its `assistant/message` event has no `stream` field; the ported tests drive the native `ToolRuntime`, a `defineTool` probe, and store-owned sessions.
- **Replaced.** Upstream's keyless session snapshot (`snapshots/session/todo-update-reminder`) is a recorded session, which needs a model key; this tree pins the assembled reminder with [`apps/cli/tests/todo-reminder.snapshot.ts`](../../../../apps/cli/tests/todo-reminder.snapshot.ts), which boots the shipped base composition with and without the opt-in overlay and runs the `agent/pre-step` waterfall over a seeded session without a model. Upstream's `docs/persistence-changes` record has no counterpart mechanism in this tree.

## Alternatives considered

**Ship a separate `@deepseek-ai/dsh-todo-reminder` package enabled by default.** Rejected: reminder policy shares the todo domain, `tools`, and `sessionProjections` injections with `dsh-tool-todo`, so a package adds manifest and bundle wiring for one feature while a default-on switch contradicts the opt-in stance. One package with `reminder.enabled: false` lets adopters trial reminders before enabling them.

**Put the reminder in the global system prompt.** Rejected: it would add tokens to every request, including sessions with no list, and cannot carry the current list or a state-dependent cadence.

**Append guidance only to `todo_write` results.** Rejected: immediate feedback can reinforce a write, but the stale condition exists only after later work continued without another write.

**Read the `todos` projection or add a Todo service.** Rejected: a service or separate durable schedule would duplicate log-owned state, and the client projection is a UI read model rather than the scheduling input the reminder needs.

**Persist a reminder counter event.** Rejected: the count is a deterministic fold of existing `assistant/message`, `todo/write`, and reminder messages; another event would duplicate derivable state and enlarge the durable event set.

**Block final answers while a list is unfinished.** Rejected: todo status is model-authored planning state, not evidence that the user's task is incomplete, so a hard veto would turn a heuristic into an unreliable completion authority.

**Publish the schedule as a client projection (`view` = identity).** Rejected: the registry's rule is that internal-only state changes reuse the view reference, the counter changes on every assistant message, and a per-step `session/projection` frame carrying an internal schedule is wire noise that would later be removed.

**Keep a plugin-private fold instead of registering on the registry.** Rejected: it would re-implement the registry's per-session watermark, checkpoint, and cold-restore handling, and depart from the upstream shape this tree will reconcile with at the next sync.

**A `null` wire value instead of `undefined`.** Rejected: the registry's change feed compares views by `Object.is`, and the first state change of a cell would publish one `null` frame per session; `undefined` is also the client store's documented "capability absent".

## Consequences

- Deployments keep their current behavior until `reminder.enabled: true` is configured; the base bundle and every shipped preset stay off.
- An opted-in deployment with an unfinished list receives bounded, repeated maintenance advice while work continues, and the list plus cadence survive restart and compaction without additional session events.
- Correctness still depends on model compliance; the reminder advises and never enforces.
- With reminders enabled, every accepted pre-step reads one registry checkpoint (a detached clone of the registered units' states) to decide whether a reminder is due.
- The client sees no new projection key or frame for the schedule; the web client renders the reminder row through the generic `snapshot`-form context row, so no client package changes.
- The `todoReminder` schedule is checkpointed and persisted by the projection cache like every other unit, and a corrupt row only silences reminders until the next write.
- `docs/config-catalog.md` is generated from the `Config` schema and needs regeneration by its owner; `docs/` is outside this change.

## Testing

[`todo-reminder.spec.ts`](../../../../packages/todo/tool-todo/tests/todo-reminder.spec.ts) runs the real AgentLoop with a scripted model and a direct registry harness over store-owned sessions: default-disabled inertness (no reminder, no `todoReminder` checkpoint row), schema-bypass defaults, threshold timing with the exact prompt text and source, repeated cadence, todo-write reset, completed-list suppression, the default 64-message cadence reconstructed from the durable log, checkpoint restore plus suffix hydration, the five truncation shapes (centered excerpt, oversized predecessor, no completed boundary, completed backfill, minimum-only), scoped tool restriction, rejected and aborted steps, invalid configuration, the host-only contract (no change-feed publication, no serialized wire value, no summary row), an unreadable persisted row, and plugin disposal. [`loader-composition.spec.ts`](../../../../packages/todo/tool-todo/tests/loader-composition.spec.ts) boots a test-only `cordis.yml` through the real Loader with the registry composed: the enabled reminder enters the next accepted pre-step decision and never the inbox, the omitted block registers nothing, and `intervalSteps: 0` fails at load. Every file under `src` is at the per-file 100 % coverage bar. [`apps/cli/tests/todo-reminder.snapshot.ts`](../../../../apps/cli/tests/todo-reminder.snapshot.ts) pins the assembled reminder through the shipped base composition: nothing is injected by default, and with the opt-in overlay the reminder text and its source enter the next pre-step decision.
