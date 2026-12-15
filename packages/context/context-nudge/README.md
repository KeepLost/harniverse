# @deepseek-ai/dsh-context-nudge

English | [中文](README.zh.md)

Threshold-gated context-pressure notices over the non-waking [`agent.inject()`](../../core/agent/README.md) inbox. When a session's retained history crosses an absolute token threshold, the plugin queues one model-facing notice suggesting `context_compact`; growth past a configurable delta delivers the next one. Idle drivers leave the notice pending until the next user prompt or steering arrives, while a running driver claims it at its nearest step boundary — the notice never wakes a stopped agent.

The trigger is deliberately token-only. Huge-window models get proactive reclaim guidance; small-window models can never reach the threshold and stay on automatic pressure compaction and the human `/compact` command. Agents whose assembled tool catalog has no `context_compact` (for example the Code preset) receive no notices.

## Contract

- **First notice** fires when measured retained occupancy reaches `thresholdTokens`.
- **Spacing** requires growth of at least `refireDeltaTokens` since the last delivered notice or the last committed compaction, and never precedes `thresholdTokens`.
- **Compaction** is the latest notice point: a committed `compaction/end` re-bases the spacing on the occupancy the compaction left, withdraws every still-queued notice that measured the removed history, and never reports the shrunken conversation by itself. A notice the driver already claimed for the step boundary where the compaction lands is withdrawn there, before the step records it. A failed compaction changes nothing.
- **Hysteresis** re-arms the first-notice rule once occupancy falls to `lastFireTokens − refireDeltaTokens` or below outside a compaction.
- Measurement rides the shared token meter at durable surface boundaries (`user/message`, `assistant/message`, `tool/result`, committed `compaction/end`); a replacement checkpoint is half of that boundary and waits for its `compaction/end`, and the plugin's own pending notices are excluded so a delivery cannot re-trigger itself.
- **Window capacity** is read from the latest `request/context` event: a notice names the `contextWindow` the route advertised, and a route that advertised none yields an explicit unknown instead of a silent omission.
- Every notice records `measuredTokens` and `thresholdTokens` on its message source; the package invariant rejects any owned notice whose recorded measurement fell below its threshold.

Configuration comes from the plugin's composition config with live overrides through the `compaction` settings namespace (`nudgeEnabled`, `nudgeThresholdTokens`, `nudgeRefireDeltaTokens`, exposed on the Web settings compaction card). An invalid override — a delta not smaller than the threshold, or a non-positive value — is reported once and ignored in favor of the composition defaults.

## Composition

```yaml
- name: '@deepseek-ai/dsh-context-nudge'
  config:
    thresholdTokens: 120000
    refireDeltaTokens: 20000
```

Mount beside a composition that registers `context_compact` (the base composition does).

## Model Experience

### Context-pressure notice

#### What the model sees

A user-role system injection that names itself a system notice rather than a user message, states the current occupancy beside the maximum context the route advertised so the remaining room is plain, and offers `context_compact` as an option — there is no need to compact right away. Without an advertised capacity the middle clause reads `; the context window limit of this model is not known here` instead. It arrives inside the next request that naturally follows — after the user's next prompt on an idle session, or at the next step boundary of a running one.

##### Notice template

```markdown
Context notice from the system, not a user message: the conversation is ~<measuredTokens> tokens and this model's context window holds at most <contextWindow> tokens. When older spans are no longer needed verbatim, you can call context_compact to reclaim context: outline: true lists the positions and from/to compacts one span; there is no need to compact right away.
```

#### Token effect

Each notice costs its own short text. Notices are rare by construction: one per threshold crossing plus one per configured growth, and none in the moment a compaction lands.

#### KV Cache effect

A claimed notice appends at the conversation tail; the prefix before it remains reusable.

## Known Limitations and Deferred Work

- **No provider-confirmed usage** — occupancy is the shared meter's estimate, not the provider's accounting; the two can drift by tokenizer.
- **Absolute thresholds only** — a window-relative threshold was rejected by design: the absolute threshold doubles as the model-class gate (see upstream Agent Note).
- **No per-agent overrides** — policy is global; per-profile tuning stays a composition concern until a consumer needs it.
