# @deepseek-ai/dsh-tool-compaction

English | [中文](README.zh.md)

Model-facing Consumer for `ctx.compaction`. It registers the direct `context_compact` tool so a model can condense one safe older conversation prefix before continuing with a new phase.

The base and standalone headless compositions load it beside the selected compaction Provider. Web moves it into the standard, Cordis, and orchestrator Agent presets; the `code` preset omits it because PTC reaches native tools only through nested dispatch.

## Contract

The tool accepts a non-empty `reason` (required unless `outline` is true) and optional `from`/`to` positions naming the span to compact: 1-based over the messages of closed turns, counting from the oldest retained message, both required together. Omitting both keeps the policy-chosen span. `outline: true` compacts nothing: it lists those positions in runs that each start at a user-role message and quotes that message's opening words, so the model picks a span it can see. The provider derives the calling Agent from protected execution identity, applies the routed model's retention policy, preserves tool-call/result pairing, and forwards cancellation to summarization. Explicit spans must end before the current turn; boundaries snap outward-in to keep tool calls paired (the result reports how many positions snapped), and the resolved span runs through the programmatic `compactRegion()` transaction with `agent-request` ownership. The result text reports the compacted item count, shadowed tokens, and the retained context's estimated size so the model can judge follow-up calls. The reason records why detailed older context is no longer needed, but it does not select a range or supply summary text. The Provider derives the calling Agent from protected execution identity, applies the routed model's retention policy, preserves tool-call/result pairing, and forwards cancellation to summarization.

Calls without an active Agent fail before the backend runs. A call nested inside another tool fails too, except on a session that runs on a tool plan: there the arguments are validated, one request per call is queued, and the answer says the request runs before the next model request; an `agent/request` listener drains the queue at that boundary and injects one durable report per request, a failure included. The tool is exclusive, so it cannot overlap sibling calls that could mutate the same Session surface.

## Composition

Mount one compaction Provider before this Consumer:

```yaml
- name: '@deepseek-ai/dsh-compaction-lossless'
- name: '@deepseek-ai/dsh-tool-compaction'
```

## Model Experience

### `context_compact`

#### What the model sees

The [generated schema](../../../docs/tool-catalog.md#context_compact) exposes `reason`, optional `from`/`to`, and `outline`. A successful call reports the compacted positions, the number of replaced history items, and their estimated tokens without repeating the private summary. An outline call lists the compactable positions with their opening messages. A short history returns `No compactable older history is available yet.` without opening a compaction transaction.

#### Token effect

The schema contributes fixed request tokens. A call appends its reason and a short result; successful backend execution replaces a larger older prefix with one summary checkpoint while retaining the recent tail.

#### KV Cache effect

Tool discovery is stable while composition is unchanged. A no-op only appends the ordinary call/result tail. Successful replacement invalidates reuse from the first shadowed history token, while the unchanged prefix before that range remains reusable.

## Known Limitations and Deferred Work

- **Direct calls, queued requests from a program** — a nested or PTC sub-dispatch fails outside a tool plan and is queued to the next request boundary on one; the `code` preset omits this Consumer.
- **Whole messages of closed turns only** — the model chooses positions an outline lists, cannot compact inside the open turn or split a tool call from its result, and cannot provide summary text; Provider policy owns summarization and the default span.
- **Routed capacity required** — retained-tail policy needs context metadata for the latest durable provider/model route.
