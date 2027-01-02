# @deepseek-ai/dsh-tool-todo

English | [中文](README.zh.md)

The model-facing `todo_write` tool: the agent's whole task list, replaced wholesale on each call.

## What it does

Registers one tool, `todo_write(todos: [{ content, status }])`, on `ctx.tools`. The model sends the ENTIRE list every call — there are no partial updates or per-item edits. Each call appends a `todo/write` event (the full list snapshot) to the calling agent's session log via `agent.session.append('todo/write', { todos })`; the current list is the most recent such event (last-write-wins on replay).

`status` is one of `pending`, `in_progress`, `completed`, or `blocked`; `blocked` marks a task that cannot proceed now, and a list whose every item is `completed` or `blocked` holds no open work.

## Single owner

The list belongs to the ONE agent session that called the tool. There is no subagent/shared/swarm scope: a non-agent caller (no `exec.agent`) has nowhere to write the list and is rejected. This is a deliberate scope limit — see the Agent Note.

## Configuration

`allowParallelInProgress` is required: every composition must choose whether several todos may be `in_progress` at once. It is a deployment choice, not a fixed rule: whether concurrent active tasks are legitimate depends on runtime concurrency the tool cannot observe. Use `true` for agents that may fan out work and `false` to enforce the single-active discipline.

The flag moves the model-facing instruction and the accepted input together — `true` asks the model to mark every actively worked task and accepts any number, `false` asks for exactly one and rejects a call marking more with `Error: invalid todos: at most one task may be in_progress (got <n>)`. The durable-log invariant does NOT follow it: a log written while parallel work was allowed must still replay after a deployment tightens the policy, so the invariant stays silent on the active count.

`autoContinueIncomplete` optionally queues a system-injected continuation at the awaited `agent/turn-stopping` boundary when the latest list still contains `pending` or `in_progress` items. It is represented as a `user/message` on the current Session surface for wire compatibility, but its source carries `form: 'system-injection'` and it is not a human user request. The default is `false`; shipped coding compositions enable it with the default message “System reminder, not a user message: the todo list still has `pending` or `in_progress` items, so a continuation was injected automatically. Continue with them, or stop by updating the list first: mark an item `completed` once it is done and `blocked` when it cannot proceed now. The automatic continuation ends once no item is pending or in_progress.” and an eight-turn consecutive cap. `autoContinueMessage` changes that message, and `maxAutoContinueTurns` changes the cap. While the flag is on, the tool description states the injection, its cap, and its end condition. A pending next-turn message suppresses the automatic enqueue, while a changed todo list or non-continuation user-role message resets the consecutive count.

`reminder` optionally advises the model to reconcile a stale list. It is disabled by default (`enabled: false`), and a composition that leaves it there registers nothing for it: no projection unit, no listener, no tokens. When `reminder.enabled` is `true`, `intervalSteps` (default `64`) is the number of `assistant/message` events that must follow the latest unfinished `todo/write` or delivered reminder before the next accepted step receives one, and `maxReminderChars` (default `16384`) caps the complete model-visible reminder text by JavaScript string length. The Loader rejects a non-integer interval, an interval below one or beyond the safe-integer range, and a cap too small to retain the fixed guidance and the truncation notice (§ Stale-list reminder).

## Validation

Beyond the schema's type/required/enum checks, `execute` rejects an empty or duplicate `content`, and any item key beyond `content`/`status` — an extended item shape (ids, nesting) fails loud instead of silently flattening, keeping the logged snapshot equal to what the model believes it wrote. How many tasks may be `in_progress` at once is the deployment's call (§ Configuration): a composition that chooses `true` permits parallel work (concurrent subagents, background commands) to mark several tasks simultaneously. Ordering and the discipline of keeping the list current are left to the model via the tool description.

## Rendering

The canonical result is `{ todos, counts: { pending, inProgress, completed, blocked } }`; its Native renderer returns the compact update acknowledgement. The tool also writes the full `todo/write` session event. UIs subscribe to the event stream and render that durable list themselves: the [web client](../../client/ui-conversation) shows a plan strip plus a dedicated tool row off the standing plan — the latest `todo/write` remains visible until a later write replaces it ([display](../../../.agents/notes/implemented/feature/2026-07-23-web-todo-display.md)).

## Session projection

When the composition mounts `ctx.sessionProjections` ([`@deepseek-ai/dsh-session-projection`](../../session/session-projection/README.md)), this package registers the `todos` projection unit under an injected child: `init` = `null` (no write yet), `apply` = take the whole list from each `todo/write` and retain it across turn boundaries (a later write replaces it; every other event returns the same state reference), `view` = identity, `stateVersion` = 2. The key merges into `SessionProjectionMap` here (via the Service Definition package's `/types` outlet); the framework drives the unit and carriers serve the value on the history tail page and the `session/projection` push frame. Compositions without the registry are unaffected. The opt-in reminder schedule registers its own host-only unit under the same seam (§ Stale-list reminder).

## Stale-list reminder

With `reminder.enabled: true`, a reminder becomes due only when the latest `todo/write` holds at least one `pending` or `in_progress` item, at least `reminder.intervalSteps` later `assistant/message` events exist, and the calling agent's tool view still exposes `todo_write`. The plugin evaluates this after the downstream `agent/pre-step` listeners accept the step: a rejected step or an aborted signal adds nothing. The reminder never creates a list, changes todo state, blocks a step, or rejects a final answer.

Every `todo/write` resets the count, and a replacement holding only `completed` or `blocked` items (or an empty one) disarms reminders until a later unfinished list is written. A delivered reminder resets the count again, so an unchanged list can produce another reminder only after a full interval.

The session log is the scheduling authority. When reminders are enabled and the registry is composed, the package registers a host-only `todoReminder` projection unit that folds `todo/write`, its own `todo-reminder` messages, and `assistant/message` events. A reopened or checkpoint-restored Session therefore rebuilds the current writer-authored list and the cadence from the log without a second authoritative todo copy or a new session event. The unit is host-only — registered with `registerHost()` and read through that face — so no `session/projection` frame, summary row or snapshot carries it. An unreadable persisted schedule (a corrupt checkpoint row) disarms reminders until the next `todo/write` replaces it. A composition without `ctx.sessionProjections` registers nothing for reminders even when they are enabled.

## Export shape

A function/namespace plugin: it exports `name` / `inject` / `apply` and NO default. A stray `export default` would collapse the module via the Loader's `unwrapExports` and drop `inject` (see [docs/postmortem/0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md)).

## Model Experience

### Tool schema

#### What the model sees

The model sees the generated [`todo_write` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-todo).

#### Token effect

Fixed schema cost on every request where the tool is visible.

#### KV Cache effect

Prefix-stable while the definition and visibility are unchanged. Plugin lifecycle or scoped restrictions may invalidate reuse from this schema.

### Tool-call history and result

#### What the model sees

Each assistant tool call retains the entire replacement list in its arguments. Success returns exactly `Updated todo list: <pending> pending, <inProgress> in progress, <completed> completed, <blocked> blocked.` Stable failures are ``Error: invalid todo: `content` must be a non-empty string``, `Error: invalid todos: duplicate content "<content>"`, `Error: todo_write requires an owning agent session`, and — only where the deployment set `allowParallelInProgress: false` — `Error: invalid todos: at most one task may be in_progress (got <n>)`. The full `todo/write` session event is UI and replay state, not a second model message.

#### Token effect

Token growth scales with every full list the model submits, and those call arguments remain until compaction. The result itself is small and fixed-shape.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Automatic continuation

#### What the model sees

When enabled, an unfinished list causes a system-injected continuation at the natural turn-stopping boundary. The durable message remains user-role for protocol compatibility, but its source distinguishes it from a human request. It is queued for the next turn rather than steering another step in the current turn, and stops after the configured consecutive-turn cap. The message names itself a system reminder and says how to end the continuation: every item `completed` or `blocked`. A list already in that state receives none. A session on a tool plan that disables `todo_write` is never auto-continued: it cannot act on the list, so an open list does not restart it, while the list stays readable.

#### Token effect

Each automatic continuation adds its configured message to the next request until the list changes, another user-role message arrives, or the cap is reached.

#### KV Cache effect

Append-only; the continuation message follows the reusable request prefix and does not rewrite earlier history.

### Stale-list reminder

#### What the model sees

Only when `reminder.enabled` is `true` and the interval has elapsed: the next accepted request receives one retained user-role message. `<items>` holds one line per item of the latest list, numbered from one, with the status in brackets and JSON-quoted content. When the complete message would exceed `reminder.maxReminderChars`, the excerpt is a contiguous run centered on the transition from completed work to the first unfinished item — that item, its immediately preceding completed item, and the following work, then spare characters for earlier completed items — and the exact marker `[todo items outside this excerpt omitted; rebuild or clear the list instead of guessing their contents]` replaces the rest.

##### Reminder template

```markdown
<system-reminder>
A system reminder, not a user message: an open task list has remained unchanged while the work continued. Reconcile it with actual progress before proceeding when the list is still useful. Invoke `todo_write` with `todos` set to the entire replacement array: move finished work to `completed` as soon as it finishes, mark work currently underway `in_progress`, mark work that cannot proceed now `blocked`, and leave later work `pending`. Rebuild the array when its items no longer match the task. If tracking adds no value, clear the recorded list with `todos: []`. Keep this maintenance note out of the response to the user.

Current todo list:
<items>
</system-reminder>
```

#### Token effect

Zero while `reminder.enabled` is `false` (the default) or before a reminder is due. When due, each delivered reminder adds the fixed guidance plus a bounded excerpt of the current list to retained history until compaction shadows it; `reminder.intervalSteps` bounds the frequency and `reminder.maxReminderChars` bounds each reminder.

#### KV Cache effect

Append-only; the reminder follows the reusable request prefix. A later reminder adds another suffix, while compaction may replace an older visible span.

## Known Limitations and Deferred Work

- **Single-owner scope only** — the list belongs to the one calling agent session; subagent/shared/swarm scopes are a deliberate cut (see § Single owner), and a non-agent caller is rejected.
- **The item shape is deliberately minimal** — `content` plus four-state `status`; whole-list replacement needs no stable id, priority, or active-form fields.
- **Whole-list replacement is the only operation** — no partial updates, no read-back tool; the model must resend the entire list each call.
- **Automatic continuation is bounded and opt-in** — it does not run after an aborted or errored turn, suppresses itself when another next-turn message is queued, and stops after `maxAutoContinueTurns` consecutive turns or once every item is `completed` or `blocked`.
- **Reminders are advisory and opt-in** — disabled by default; when enabled, they only suggest an update after an unfinished `todo/write` and `intervalSteps` assistant messages, never force a first list, block a final answer, or certify completion, may omit items outside the active excerpt, and stay inert in a composition without `ctx.sessionProjections`.
