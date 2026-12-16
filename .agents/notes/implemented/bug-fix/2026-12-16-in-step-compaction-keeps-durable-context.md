# Agent Note: An in-step compaction restores durable context before the request it dispatches

Status: implemented

English | [中文](2026-12-16-in-step-compaction-keeps-durable-context.zh.md)

- Date: 2026-12-16
- Scope: `@deepseek-ai/dsh-agent-instructions`, `@deepseek-ai/dsh-tool-skill`, `@deepseek-ai/dsh-context-snapshot`; assembled coverage in `@deepseek-ai/dsh-compaction-basic`
- PR: pending (this note ships with the fix)

This note extends [Preserve TODO visibility and recover model context pressure](../feature/2026-08-27-todo-and-context-recovery.md): its request-boundary compaction decision stands, and this note records what that compaction owes the durable context plugins.

## Problem

Three plugins publish model-facing context as durable `user/message` history and restore it once compaction shadows it: the workspace instruction baseline ([`dsh-agent-instructions`](../../../../packages/context/agent-instructions/README.md)), the skill catalog ([`dsh-tool-skill`](../../../../packages/skill/tool-skill/README.md)), and the runtime-context snapshot ([`dsh-context-snapshot`](../../../../packages/context/context-snapshot/README.md)). The restore ran only at the next entering `agent/pre-step`.

A compaction can also complete inside a step with no later step boundary before the request is sent: pressure from the current input at `agent/request`, the route-fit reduction, and context-overflow recovery before a retry. There the compaction shadowed the baseline and the catalog and the request was dispatched without them. The model answered the first post-compaction request — usually the one carrying a new user prompt — without the project's `AGENTS.md` and without the catalog of skills, and the next pre-step appended them only afterwards. The runtime-context snapshot already recovered at the request boundary, but only when its listener happened to sit outside the compacting one.

## Decision

Each plugin owns its recovery at the request boundary. `dsh-agent-instructions` and `dsh-tool-skill` register an `agent/request` listener that, once the waterfall returns, checks its own published record: when the session once published a baseline or a catalog and none is visible on the surface, the listener composes the current one exactly as the next pre-step would and appends it durably. The agent loop already rebuilds the request history whenever the log grew inside the waterfall, so that request and any retry carry the restored context without a further step. A session that never published owes nothing there; its first entering pre-step still composes the record. An incomplete skill snapshot preserves the last model view and leaves the catalog to the next pre-step.

All three recovery listeners register with `{ prepend: true }`, which makes each the outermost request listener: it resumes after whichever inner listener compacted, whatever the composition's load order. The existing `dsh-context-snapshot` recovery gains the same registration; before, it observed the compaction only when it was loaded before the engine.

The between-step pressure compaction is unchanged. It completes inside the pre-step waterfall, where the pre-step restore already lands in the same step.

## Alternatives considered

- **Compact before the pre-step waterfall instead** — the request-boundary compaction needs the routed model's context window and the current input, both known only at the request boundary; moving it earlier would reintroduce the overflow that check exists to prevent.
- **Pin the baseline and the catalog against compaction** — compaction would then retain two records it cannot price for retention, and a baseline whose files changed could no longer be replaced by the current one.
- **Rely on composition order** — the shipped base loads the context plugins before an agent preset mounts its compaction engine, so the recovery would work there; a composition that loads the engine first would silently lose it. `prepend` makes the order irrelevant.

## Consequences

- The first request after any in-step compaction carries the current instruction baseline and skill catalog, and so does the retried request after an overflow recovery.
- A restore appends after the compaction checkpoint and costs its own history tokens once per compaction; the checkpoint has already restarted the reusable prefix.
- The three listeners scan the session surface on every request — the scan the pre-step already runs — and read the instruction files or the skill registry only when the record is missing.
- The step's claimed batch is not rewritten: a context message the step already recorded stays durable, shadowed or retained by the compaction like any other message.

## Testing

`packages/compaction/compaction-basic/tests/compaction-context-recovery.spec.ts` drives the real agent loop with the real instruction loader, catalog, runtime-context snapshot, token meter, and compaction engine. It pins that the first request of a session carries both records, that a request-boundary compaction keeps both in the request it dispatches, and that a between-step compaction keeps both in the step it opens; the last two were red before the change. The package suites pin the restore with the compacting listener registered before and after the plugin, the visible and never-published cases that append nothing, the incomplete snapshot, the restricted-tool tombstone, the overflow retry, and the outermost registration of the snapshot recovery.
