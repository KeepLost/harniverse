# Agent Note: Automatic reminders that let the agent stop — a blocked todo state, the context window in the pressure notice, and a model-made goal pause

Status: implemented

English | [中文](2026-12-10-stop-friendly-automatic-reminders.zh.md)

## Problem

Three automatic messages pushed the model without giving it a clean way to stop, and none of them said where it came from. The todo continuation fired whenever any item was not `completed`, so a model that could not finish everything had no honest state for the stuck items and no way to end the injections short of clearing the list ([continuation note](2026-08-19-todo-turn-continuation.md)). The context pressure notice named the occupancy but not the capacity, so the model could not tell how much room remained and tended to compact as soon as the notice arrived ([context suite note](2026-09-16-context-management-suite.md)). The goal round prompt told the model to continue and to leave the goal active, and inside an autonomous round the only exits were `complete` and `blocked` — the latter behind a minimum round count and a concrete blocker — because `pause` required a human turn ([goal tools note](2026-07-19-model-facing-goal-tools.md)). Each message also read like an instruction without stating that the system, not the user, had sent it.

## Decision

- **`blocked` is the fourth todo status.** It belongs to the durable `todo/write` payload through `TodoItem` and names a task that cannot proceed now. Open work means `pending` or `in_progress`; one predicate, `hasOpenWork` in [reminder.ts](../../../../packages/todo/tool-todo/src/reminder.ts), decides it for both automatic messages about the list, so a list whose every item is `completed` or `blocked` triggers neither the turn continuation nor the stale-list reminder.
- **The continuation message says what it is and how to end it.** The default `autoContinueMessage` names itself a system reminder, not a user message, and states that marking the remaining items `completed` or `blocked` ends the continuation. While `autoContinueIncomplete` is on, the `todo_write` description states the injection, its consecutive-turn cap, and its end condition; while it is off, the description says nothing about a continuation.
- **The pressure notice states the capacity.** [context-nudge](../../../../packages/context/context-nudge/src/index.ts) reads the `contextWindow` of the latest `request/context` event and writes it beside the measured occupancy; a route that advertised no capacity yields an explicit unknown rather than a silent omission. The notice names itself a system notice and says there is no need to compact right away.
- **A goal round may pause the goal.** `pause` joins `complete` and `blocked` as an update the exact current goal round may perform; `edit` and `resume` stay human-only, so a model can stop a goal but cannot rearm or rewrite one. The round prompt names itself a system injection, states that another round follows each stop up to the round limit, and names the three ways to end the rounds. A round that pauses gets a `<goal_paused>` wrap-up beside the existing complete and blocked ones, and every wrap-up states that it is a system notice. The `create_goal` description states the automatic rounds and when they end; the `update_goal` description and the goal guidance state the authority and the pause.

## Alternatives considered

- **Dropping or clearing stuck items instead of a new status** — hides why the work stopped and loses the record a reader of the list needs.
- **Wording alone, keeping pause human-only** — leaves a model that stops for any reason other than achievement or a persistent blocker with no honest exit.
- **Stating the remaining room as one number** — occupancy is an estimate; the estimate and the advertised capacity are both honest, where their difference is not.
- **A durable pause reason on the goal** — the closing message already carries the explanation, and a new field would move the durable goal format for nothing.

## Consequences

- The model-visible texts moved: both tool descriptions, the `tool:goal` prompt section, the continuation message, the pressure notice, the round prompt, and the three wrap-ups. Sessions recorded earlier replay unchanged, because no earlier log carries `blocked`; a binary from before this change rejects a newer log's `blocked` item at its invariant, which the pre-release stance accepts because no compatibility commitment exists. The session contract digest did not move: the `todo/write` payload text is unchanged.
- A composition that sets `autoContinueMessage` replaces the continuation text only; the trigger rule follows the list.
- A model can pause a goal on its own judgment. The user sees a paused goal and resumes it by asking; nothing resumes it without a human turn.
- The capacity sentence depends on the adapter advertising `contextWindow`. A provider configured without one reads the unknown sentence, which is still more than the earlier notice said.
- The tool result gained `counts.blocked`, the plan strip shows a blocked item with a pause-bar glyph and its own count, and the cordis inspect catalog carries the widened `TodoItem` declaration.

## Testing

- Unit, each new case red before its change: `tool-todo` accepts `blocked` at the tool and the durable invariant, reports its count, skips the continuation for a completed-or-blocked list and resumes it when a blocked item returns to work, keeps the stale-list reminder silent for such a list, and states the continuation in the description only while it is enabled; `context-nudge` names an advertised capacity and an unknown one; `tool-goal` lets an exact goal round pause with one wrap-up while `edit` and `resume` stay rejected; `goal-round-driver` renders the origin and the ways to stop; the `TodoPanel` renders the blocked glyph and count.
- Keyless snapshots through the shipped applications: the new `goal-pause` scenario pauses in its first round with three rounds left, receives one `<goal_paused>` wrap-up and a closing message, and admits no second round; `goal-wrapup` and `goal-round-driver` were refreshed for the new prompt and wrap-up; the prompt and tool-schema sidecars of the scenarios that show `todo_write` or the goal tools were refreshed, with only the intended sentences differing; the Web composition's system-prompt golden was refreshed for the guidance sentence.
- Real instance: the shipped Web composition in Standard mode, driven through an authenticated browser against a scripted model. A list that went from two `in_progress` items to one `completed` and one `blocked` drew exactly one todo continuation and then none — two turns, four steps — and the plan strip read `1 completed · 1 blocked` with the pause-bar glyph. A goal paused from inside its first round, with 255 rounds left, received one `<goal_paused>` wrap-up, showed the closing message and a `Paused Goal` bar with Resume, and drew no second round. The pressure notice arrived naming the capacity the route advertised (`1000000` tokens), and the unknown sentence before any capacity had been recorded.
