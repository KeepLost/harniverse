# Agent Note: Subagent control tools and the session split

Status: implemented

English | [中文](2026-12-13-subagent-control-tools-and-the-session-split.zh.md)

## Problem

Two parallel toolkits managed subagents after delegation. The shipped presets mounted only the session set, and the 2026-08-19 decision let `session_message` continue a continuable child and `session_inspect` read it; the upstream DSH control package (`send_message`, `subagent_history`, `interrupt_agent`, `list_agents`) still shipped but was mounted by no preset. The model could neither list nor interrupt a child it had started, while `session_unload`, refusing a subagent target, told it to use subagent lifecycle control. Two tools in each set duplicated the other set.

A `send_message` to a working child waited for its current turn to finish, so work already running could not be redirected, while the report in the other direction already arrived at the next step.

A Child Profile could not be combined with a `childPreset`: the service refused the pair, so the orchestrator preset — which sends every child to `standard` — had to leave profile management off, and its default grant would have been only the parent's reading tools.

## Decision

**Session tools read; subagent tools act.** `session_*` tools may read and write sessions and may read subagents, but never act on a subagent's work. `session_message` refuses a subagent target and points at `subagent_message`; `session_search` accepts `"current"` in `parent_session_ids` to list the calling session's direct children; `session_inspect` keeps reading subagent sessions.

**Two control tools, one prefix, mounted in four presets.** `send_message` becomes `subagent_message` and `interrupt_agent` becomes `subagent_interrupt` (argument `subagent_id`). `list_agents` and `subagent_history` stop being tools: listing is served by `session_search` and history by `session_inspect`. standard, code, cordis, and orchestrator mount the package beside `tool-subagent`. `wait_agent` is not adopted.

**Next-step delivery.** With `SubagentFollowupOptions.delivery` set to `next-step`, a working child reads the message at its next pre-step; an idle child still starts a new turn. `subagent_message` always passes `next-step`; the path that delivers a human message from the Web is unchanged. The child's report to its parent stays a separate obligation and is not merged with messaging.

**A profile layers on a preset.** `startContinuable` no longer refuses a preset together with a Child Profile: the child composes from the preset and the profile narrows it. With `childPreset` configured, the default grant is what the child preset offers, not what the parent itself sees. orchestrator turns profile management on by default.

**One prefix.** `child_profile_define` and `child_profile_list` become `subagent_profile_define` and `subagent_profile_list`; their model-facing arguments become `subagent_profile_id` and `subagent_profile_ids`.

This decision supersedes the part of [Cross-session query and delivery](../feature/2026-08-19-cross-session-query-delivery.md) that joined delegation to the session operations by identity; cross-session query and delivery themselves are unchanged.

## Alternatives considered

- *Keep upstream `send_message`, `list_agents`, and `subagent_history`, renaming only.* Two toolkits keep overlapping and the model still sees two roads to one action. Rejected.
- *Fold interrupt and listing into the session set and retire the control package.* Interrupt runs on ancestor authority, a different permission model from session delivery. Rejected.
- *`wait_agent` (wait for inbox input).* Here a settling child wakes its parent with a notice, and a PTC program can fan out and wait with sync mode plus concurrency; it is not subagent-specific either. Rejected.
- *The steer-unified primitive.* What was rejected on 2026-09-06 was merging "parent to child, child to parent, user interjection" into one primitive and deleting the report tool. This decision only delivers a parent's message at the child's next step; the report obligation stands, so that rejection is not reopened.
- *Tree-wide messaging by name and per-call model choice.* Stay rejected; Harniverse grants models through subagent profiles; capabilities may also ride one delegation since the [delegation-parameters decision](../feature/2026-12-29-subagent-delegation-parameters.md).
- *Drop `childPreset` from orchestrator in favor of a default profile.* A profile lives only in the live parent's memory and is lost when the parent goes cold; the deployment-level child preset is the durable route. Rejected.

## Consequences

A parent that needs to redirect a working child reaches it at its next step instead of after its turn. `subagent_message` still accepts direct children only; `subagent_interrupt` reaches deeper descendants.

The old tool names no longer exist; saved transcripts that name them fall back to the generic tool row, and the `tool-subagent-control/list-agents` subpath export is removed with them. A profile the orchestrator defines may grant `standard`'s tools, shell and editor included.

## Testing

`subagent/tests/continuation.spec.ts` shows a `next-step` follow-up joining the child's running turn; `tool-subagent-control/tests` cover redirection, a parked message across an interrupt, and the registration of exactly two tools. `continuation-preset.spec.ts` shows a preset and a profile used together with the child seeing only what the profile grants; `tool-subagent/tests/profile-grant-preset.spec.ts` shows the default grant coming from the child preset. `session-delivery-local/tests` show a subagent target refused without a cold resume, and the `tool-session-query` spec shows `"current"` resolving to the calling session.
