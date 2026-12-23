# Agent Note: The model is told when a compaction happened and what the compaction left

Status: implemented

English | [中文](2026-12-23-post-compaction-notice.zh.md)

- Date: 2026-12-23
- Scope: `@deepseek-ai/dsh-compaction-notice`, `@deepseek-ai/dsh-base`
- PR: pending (this note ships with the change)

## Problem

- **A compaction was invisible to the model that had to keep working after it.** The summary replaced older history, the runtime-context snapshot was published again, and the next request simply looked different. Nothing in the conversation said that a compaction had happened.
- **The model could not tell how much room it had.** [`dsh-context-nudge`](../../../../packages/context/context-nudge/README.md) speaks only at a pressure threshold; after a compaction the conversation is small, so the next notice is far away, and the model works on with no idea whether the window is nearly empty or nearly full.
- **The existing notice advises.** A nudge names an action and asks the model to consider it. The owner wants pure information after a compaction: the fact and the numbers, nothing that suggests what to do and nothing that distracts from the task at hand.

## Decision

### One notice per committed compaction

[`@deepseek-ai/dsh-compaction-notice`](../../../../packages/compaction/compaction-notice/README.md) listens for a `compaction/end` that carries no error and records one `user`-role system injection on the session surface. Every way a compaction starts closes with that event — step pressure, request-boundary pressure, context-overflow recovery, the model's `context_compact` call, and the human `/compact` command — so one listener covers them all. The plugin depends on no compaction backend and on no agent: it reads the event and the [`token meter`](../../../../packages/llm/token-meter/README.md). The base composition mounts it, so every shipped profile has it.

### The notice states the fact and three numbers

The text says that the conversation was just compacted and that the system injected the message automatically; it gives the context size after the compaction, the context window limit the route advertised, and the share of the window used. It recommends nothing.

The size is the token meter's occupancy measured as the compaction commits: the provider's usage for the latest whole model request plus the surface's signed change since that request, or the heuristic estimate when no provider usage is available. It therefore covers the entire request as it stood at the compaction, and it excludes what the system adds afterwards — the runtime-context snapshot with its instructions, skill catalog, and workspace state. The text says so in one clause, so the model cannot read the number as the size of the request it is reading. A route that advertised no window yields an explicit unknown and no share.

### The notice precedes the context the system re-adds

The notice is appended to the surface as soon as the `compaction/end` publication returns, so the first request after the compaction carries it, and it lands before [`dsh-context-snapshot`](../../../../packages/context/context-snapshot/README.md) publishes the snapshot the compaction removed. A compaction that runs inside a tool call is the one exception: a message between an assistant tool call and its tool results is a shape providers reject, so that notice is recorded right after the step's `step/end` — after the results, still before the next request. An idle agent is never woken: the notice is durable surface state that the next request reads.

The package invariant guards three relations on every owned notice: its numbers are whole counts, a committed compaction precedes it, and it stands in no step that still owes a tool result.

## Alternatives considered

- **Deliver through the non-waking inbox, as `dsh-context-nudge` does.** The inbox is claimed at a step boundary. A compaction that lands inside the pre-step waterfall, at the request boundary, or in overflow recovery has missed the claim of the step it serves, so its notice would arrive one step late and the model would answer the first post-compaction request unaware. Where the claim does carry it, the snapshot the pre-step boundary prepends comes first. The direct append is ordered by the event itself.
- **An outermost `agent/request` listener that moves a queued notice onto the surface before the request is built.** It reaches the first request, but its order against `dsh-context-snapshot`'s own outermost listener follows the composition's load order. The owner asked for the notice first; a load-order-dependent order does not promise that.
- **Always append at the compaction close.** For the tool-call path this places a user message between the assistant tool call and its results. The step-end deferral keeps that shape out of the log.
- **Add advice, as the pressure nudge does.** Rejected by the owner: the purpose is awareness, and a suggestion competes with the task the model is in the middle of.
- **A post-compaction notice inside `dsh-context-nudge`.** Its contract is a token threshold with settings overrides, and its invariant checks a notice against a threshold it met. A notice with no threshold does not fit that contract; a separate plugin keeps each package's invariant honest.
- **Show the numbers in the UI only.** The requirement is that the model knows, at the moment it resumes.

## Consequences

- **Cost.** One short message per compaction joins the durable log and every later request until the next compaction removes it. The numbers are estimates anchored on provider usage and repriced heuristically, so a tokenizer mismatch drifts them.
- **Bought.** The first request after every compaction tells the model that one happened and how much of the window remains, ahead of the re-added context and without touching the task.
- **Lost.** A notice is written only when the compaction commits in the live process. A crash between the two writes leaves the reopened session without one; seed history never emits `session/event`, so no notice is invented afterwards.

## Testing

- The package suite drives a session store and the real token meter: the exact text with and without an advertised window, a failed compaction, a compaction inside an open step, a step that owes a tool result, two compactions in one such step, a refused append, and the Loader composition. The invariant suite covers each rejected relation and the seeded, pre-existing, and live paths.
- The assembled snapshot in `apps/cli/tests/compaction-notice.snapshot.ts` boots the shipped base composition with a scripted route and pins, for a step-boundary and a request-boundary pressure, a model-requested, a manual, and an overflow compaction: the surface after `compaction/end`, the requests before and after, and the normalized notice text with its share checked against the recorded numbers.
- Not covered: a provider's reaction to the notice, and a live summarizer.
