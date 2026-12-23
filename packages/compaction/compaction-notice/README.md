# @deepseek-ai/dsh-compaction-notice

English | [中文](README.zh.md)

A model-facing notice after every committed compaction, whatever started it: automatic pressure, context-overflow recovery, the model's own `context_compact` call, or the human `/compact` command. The notice states one fact and three numbers — the conversation was just compacted, the context the compaction left in tokens, the context window limit the route advertised, and the share of that window now used. It advises nothing and names no action. Its whole purpose is that the model knows a compaction happened and how much room it has.

## Contract

- **One notice per committed compaction.** A `compaction/end` without an `error` records one notice on the session surface. A failed compaction records none, and a compaction that ends while an earlier notice is still waiting replaces that waiting notice.
- **Placement.** The notice lands directly after the compaction, so the first request that follows carries it, ahead of the runtime-context snapshot and whatever else the system re-adds afterwards. The one exception is a compaction that runs inside a tool call: nothing may stand between a tool call and its result, so that notice lands right after the step's `step/end`, still before the next request. An idle agent is never woken.
- **Numbers.** The context size is the [`token meter`](../../llm/token-meter/README.md)'s occupancy, measured as the compaction commits: the provider's usage for the latest whole model request plus the surface's change since, or the heuristic estimate when no usage is available. The window is the `contextWindow` of the latest `request/context`; a route that advertised none yields `Context window limit: not known.` and no share. The share is the size over the window, to one decimal.
- **Source.** The notice is a `user`-role message whose source is `{ kind: 'plugin', plugin: '@deepseek-ai/dsh-compaction-notice', form: 'system-injection', usedTokens, contextWindow? }`. The package invariant rejects an owned notice whose numbers are not whole counts, that follows no committed compaction (a log restored from a window counts as compacted), or that stands in a step still owing a tool result.

## Composition

```yaml
- name: '@deepseek-ai/dsh-compaction-notice'
```

No config. Mount beside a compaction backend and the token meter (the base composition does).

## Model Experience

### Post-compaction notice

#### What the model sees

A user-role system injection that names itself a system notice rather than a user message, states that the conversation was just compacted, and gives the context size after the compaction, the context window limit, and the share of it used. The size is taken as the compaction commits, before anything the system injects afterwards, and the text says so. A route that advertised no window yields `Context window limit: not known.` instead of the limit and the share.

##### Notice template

```markdown
System notice, not a user message, injected automatically by the system: this conversation was just compacted. Context after compaction: ~<usedTokens> tokens, excluding what the system injects after this message. Context window limit: <contextWindow> tokens, <share>% used.
```

#### Token effect

Each notice costs its own short text, once per committed compaction.

#### KV Cache effect

Append-only: the notice joins the conversation tail after the compaction's replacement, so the prefix before it remains reusable.

## Known Limitations and Deferred Work

- **The size is an estimate** — it anchors on the provider's usage for the latest model request and reprices the surface heuristically, so a tokenizer mismatch drifts the number and the share with it.
- **Later context is not in the count** — the runtime-context snapshot and anything else the system adds after the notice are excluded by design; the next request is larger than the stated size by exactly those additions.
- **A notice is never replayed** — it is written when the compaction commits in this process, so a session reopened after a compaction that ended without its notice, a crash between the two writes, gets none.
