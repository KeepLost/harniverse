# Agent Note: A reply cut off at the output cap continues behind a system notice

Status: implemented

English | [中文](2026-12-15-output-cap-continuation.zh.md)

## Problem

When the provider ended a reply at the per-request output cap, the agent loop dropped the truncated tool calls, appended the `assistant/message` anchor, and ended the turn as `max-tokens`. The chat flow showed a notice telling the user to send "continue"; nothing continued the reply on its own, and the model was never told where its reply had stopped or how much of it survived.

## Decision

- **The loop continues a cut-off reply itself.** On a `max-tokens` finish the driver consults the `agent/max-tokens` waterfall, whose default queues one system injection in the `next-step` inbox and returns `null`; the turn takes another step that enters on the notice and ends on that step's own outcome. The notice is a `user`-role message whose source is `{ kind: 'plugin', plugin: '@deepseek-ai/dsh-agent-loop', form: 'system-injection' }`, so it is durable, model-visible, and rendered as a system injection row.
- **The notice states the two numbers.** It names the output cap the cut-off request carried (`maxTokens`, absent when the route sent none) and the output tokens the provider reported for the kept reply (`usage.outputTokens`, absent when it reported none), then asks the model to continue from where the reply stopped without repeating the kept part. The count is the provider's own accounting of the cut-off reply, so it also covers output the loop did not keep; nothing is estimated, and an absent fact is stated as absent.
- **A bounded run of consecutive cut-off steps.** `Config.maxTokenContinuations` (default 4, `0` disables) bounds consecutive cut-off steps per turn; a step that ends normally restarts the count, and a cut-off step past the budget ends the turn as `max-tokens` without dispatching.
- **Compaction policy owns the two exceptions.** `dsh-compaction-basic` answers `agent/max-tokens` with the pressure measurement it already uses. At or above its threshold it returns `continue`, so no notice is added and the next step's pressure compaction runs first; a history already past the routed window returns `fail` with `CONTEXT_WINDOW_EXCEEDED`, ending the turn instead of injecting into it. Below the threshold, without a usable window, or with `auto` off, it delegates to the default.

## Alternatives considered

**A "continue" button on the `turn-max-tokens` notice** — rejected: continuation is automatic, and the model must be told the cap and the kept output tokens, which a user-typed "continue" never does.

**Injecting unconditionally** — rejected: a notice added to a history at the compaction threshold grows exactly the pressure compaction is about to relieve, and a history past the window cannot carry any continuation.

**An estimated token count for the kept part** — rejected: the provider's `usage.outputTokens` is the only count that was actually billed, and an estimate would contradict it.

**No budget** — rejected: a model that fills the cap every step would continue until the user cancels, compacting and refilling indefinitely; four consecutive cut-off replies bound that run while leaving small-cap routes room for long deliverables.

**A sticky `max-tokens` turn ending after an automatic continuation** — rejected: the sticky rule serves a plugin that forces a capped turn onward through steering; a reply the loop itself continued to completion is complete, and the turn says so.

## Consequences

- A cut-off reply continues in the same turn behind a visible system injection. The turn ends `completed` when the continued reply completes and `max-tokens` only when a cut-off step is left uncontinued.
- `agent/max-tokens` is a waterfall: a listener that returns without calling `next()` owns the decision, and one that only observes must return `next()`.
- At the compaction threshold the model continues without being told the reply was cut off; the retained tail still ends with the truncated assistant message, and whether the model resumes cleanly is up to it and to its provider's handling of a trailing assistant message.
- Authorization is untouched: the notice travels through the same inbox a steering message uses.

## Testing

- `packages/core/agent-loop/tests/max-tokens-continuation.spec.ts` pins the notice text and source, the durable inbox splice, the budget and its restart, the disabled composition, and the three listener outcomes.
- `packages/compaction/compaction-basic/tests/compaction-basic.spec.ts` pins the threshold handover, the overflow failure text, and the delegation without a window or with `auto` off.
- `apps/cli/tests/output-cap-continuation.snapshot.ts` boots the shipped base composition with a scripted route: the default continues behind the pinned notice and ends `completed`, and `maxTokenContinuations: 0` ends `max-tokens` after one request.
