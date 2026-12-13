# @deepseek-ai/dsh-tool-subagent-control

English | [中文](README.zh.md)

The globally named `subagent_message` and `subagent_interrupt` tools: thin adapters over `ctx.subagents`. Provider-bound [`@deepseek-ai/dsh-tool-subagent`](../tool-subagent/README.md) instances register one delegation tool per transport; this separately loaded package registers the shared control tools once, so several delegation tools never register duplicate global controls. The shipped standard, code, cordis, and orchestrator presets mount it beside `tool-subagent`. Reading a child is not its job: the model lists its subagents with `session_search` (`parent_session_ids: ["current"]`) and reads one with `session_inspect`.

The tools perform no lifecycle routing — residency, cold resume, and interrupt authorization belong to the subagent service. `subagent_message` passes `exec.agent` as the exact live direct parent that authorizes delivery and records the message source as `{ kind: 'coordinator', senderSessionId: parent.id }`, which the service retains but never treats as authority. The tool forwards its execution signal, which owns admission only until inbox acceptance. A working child reads the message at its next step, so it can redirect the turn already running; an idle child starts a new turn with it. A nested descendant is refused.

`subagent_interrupt(subagent_id)` passes `exec.agent` as the exact live ancestor authority for `ctx.subagents.interrupt()`: the target may be a direct child or a deeper descendant, and the service — never this tool — verifies the caller against the target Activation's recorded lineage. Only the target's current turn stops (`keepInbox`): queued messages stay parked until a later `subagent_message`, published descendants keep running, and the child stays available for follow-ups. The call returns as soon as the stop request is accepted, without waiting for target quiescence; an absent or already-settled target is an accepted no-op.

## Model Experience

### Tool schema

#### What the model sees

The generated [schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-subagent-control): `subagent_message` takes `subagent_id` and `message` and states that a working subagent reads the message at its next step; `subagent_interrupt` takes `subagent_id` alone and states that only the current turn stops.

#### Token effect

Fixed schema cost per parent request.

#### KV Cache effect

Prefix-stable; the schema does not change at runtime.

### Message result

#### What the model sees

`message delivered to subagent <subagent_id>` on acceptance; the canonical output carries the accepted `messageId`. A failure — an unauthorized or unknown child, a nested descendant, a descriptor-less child that cannot be resumed, or admission rejected — is an errored result, and the message was NOT delivered.

#### Token effect

One short acknowledgement per call; the child's reply never returns through this call. It reaches the parent as a notice when the child's turn settles.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Interrupt result

#### What the model sees

`interrupt requested for subagent <subagent_id>` on acceptance. An unauthorized caller — self, sibling, stale, or non-ancestor — is an errored result naming the rejection; an absent or settled target still renders the acceptance line.

#### Token effect

One short acknowledgement per call; the interrupted turn's abort is visible only in the child's own transcript.

#### KV Cache effect

Append-only; each result follows the reusable request prefix.

## Known Limitations and Deferred Work

- **A delivered message has no independent result** — acceptance returns only its inbox `messageId`; the child's work lands in the durable child Session and is never collected through this tool.
- **Messages reach direct children only** — `subagent_message` refuses a nested descendant; only `subagent_interrupt` reaches deeper agents.
