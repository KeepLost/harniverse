# Agent Note: A reply cut off at the output cap continues behind a system notice

Status: implemented

English | [中文](2026-12-15-output-cap-continuation.zh.md)

## Problem

When the provider ended a reply at the per-request output cap, the agent loop dropped the truncated tool calls, appended the `assistant/message` anchor, and ended the turn as `max-tokens`. The chat flow showed a notice telling the user to send "continue"; nothing continued the reply on its own, and the model was never told where its reply had stopped or how much of it survived.

## Decision

- **The loop continues a cut-off reply itself.** On a `max-tokens` finish the driver consults the `agent/max-tokens` waterfall, whose default queues one system injection in the `next-step` inbox and returns `null`; the turn takes another step that enters on the notice and ends on that step's own outcome. The notice is a `user`-role message whose source is `{ kind: 'plugin', plugin: '@deepseek-ai/dsh-agent-loop', form: 'system-injection' }`, so it is durable, model-visible, and rendered as a system injection row.
- **The notice states the two numbers.** It names the output cap the cut-off request carried (`maxTokens`, absent when the route sent none) and the output tokens the provider reported for the kept reply (`usage.outputTokens`, absent when it reported none), then asks the model to continue from where the reply stopped without repeating the kept part. The count is the provider's own accounting of the cut-off reply, so it also covers output the loop did not keep; nothing is estimated, and an absent fact is stated as absent.
- **A bounded run of consecutive cut-off steps.** `Config.maxTokenContinuations` (default 4, `0` disables) bounds consecutive cut-off steps per turn; a step that ends normally restarts the count, and a cut-off step past the budget ends the turn as `max-tokens` without dispatching.
- **The notice is queued whatever the history holds.** Pressure does not gate the injection. Once it is queued, the continuation step meets the same request boundary as any other, so a compaction plugin still compacts at its threshold, still runs its overflow recovery, and still lets a request the window cannot hold fail. `dsh-compaction-basic` therefore keeps no `agent/max-tokens` listener; the waterfall exists for a plugin that owns the decision outright.

## Alternatives considered

**A "continue" button on the `turn-max-tokens` notice** — rejected: continuation is automatic, and the model must be told the cap and the kept output tokens, which a user-typed "continue" never does.

**Letting the compaction policy answer `agent/max-tokens`** — rejected: skipping the notice at the threshold left the model unaware that its reply was cut off at the very moment compaction rewrote the history around it, and failing past the window ended the turn before any notice existed. The request boundary already owns pressure and overflow for every step, and a continuation step is not special.

**An estimated token count for the kept part** — rejected: the provider's `usage.outputTokens` is the only count that was actually billed, and an estimate would contradict it.

**No budget** — rejected: a model that fills the cap every step would continue until the user cancels, compacting and refilling indefinitely; four consecutive cut-off replies bound that run while leaving small-cap routes room for long deliverables.

**A sticky `max-tokens` turn ending after an automatic continuation** — rejected: the sticky rule serves a plugin that forces a capped turn onward through steering; a reply the loop itself continued to completion is complete, and the turn says so.

## Consequences

- A cut-off reply continues in the same turn behind a visible system injection. The turn ends `completed` when the continued reply completes and `max-tokens` only when a cut-off step is left uncontinued.
- `agent/max-tokens` is a waterfall: a listener that returns without calling `next()` owns the decision, and one that only observes must return `next()`.
- At the compaction threshold the continuation step compacts with the cut-off reply in the retained tail and reads the notice; past the context window the notice is still queued and the turn fails through the request path, on the provider's overflow once recovery is spent.
- Authorization is untouched: the notice travels through the same inbox a steering message uses.

## Testing

- `packages/core/agent-loop/tests/max-tokens-continuation.spec.ts` pins the notice text and source, the durable inbox splice, the budget and its restart, the disabled composition, and the three listener outcomes.
- `packages/compaction/compaction-basic/tests/compaction-loop-repro.spec.ts` drives the real loop over the basic engine: at the pressure threshold the notice is entered and one pressure compaction lands before the continuation request, and past the window the notice is still entered and the provider's overflow ends the turn.
- `apps/cli/tests/output-cap-continuation.snapshot.ts` boots the shipped base composition with two scripted routes: the default continues behind the pinned notice and ends `completed`, a route whose continuation crosses the shipped threshold continues behind one pressure compaction, and `maxTokenContinuations: 0` ends `max-tokens` after one request.
