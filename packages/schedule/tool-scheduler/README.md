# @deepseek-ai/dsh-tool-scheduler

English | [中文](README.zh.md)

Preset-selected model-facing scheduler tools: `schedule_create`, `schedule_list`, `schedule_update`, and `schedule_delete` over the host `ctx.scheduler` service. The service stays on the host plane; a preset row for this package decides whether its agent can call the tools, mirroring `@deepseek-ai/dsh-tool-goal`. The design decisions live in the [scheduled delivery Agent Note](../../../.agents/notes/implemented/feature/2026-09-08-host-scheduler.md).

## Tools

| Tool | Contract |
|---|---|
| `schedule_create` | Supply a `prompt`, one timing rule and optionally a `name` (up to 120 characters). To copy a task, reuse its prompt and supported settings in a new call. The copy has its own id and history. |
| `schedule_list` | Lists tasks across sessions, earliest first. Optional `name` matches a substring, ignoring case. |
| `schedule_update` | Supply `schedule_id` and edit the name, prompt, status (`paused`/`active`) or timing in place, preserving id and history. Target, job settings and context are fixed. For immediate job delivery, pass only `schedule_id` and `run_now: true`. |
| `schedule_delete` | Cancels a task by `schedule_id` across sessions. |

Creation and rescheduling require exactly one selector. `run_at` sets the first instant; `after_minutes` delays it. Add `every_minutes` (minimum 5) to repeat from that first run. `local_time` sets a daily clock time, optionally restricted by ISO `weekdays`. Alternatively use five numeric `cron` fields or an `rrule` body such as `FREQ=DAILY` with a whole-second ISO `start` including Z or an offset. `time_zone` applies to `local_time`, `cron` and `rrule`, defaulting to the host zone.

`target: "current"` (default) delivers into the creating session. `context` defaults to `continue`; `fresh` resets context before delivery. Neither mode permits immediate runs into an existing session. `target: "job"` starts a new ordinary session every time, without chat history, temporary grants or prior approvals. The creator's effective directory, preset and model supply defaults. Override them with an absolute `cwd`, `preset` and `model` (`{"provider":"…","model":"…"}` to pin one or `"default"` to follow the deployment default). Admission and permission checks still apply.

## Composition

| Aspect | Behavior |
|---|---|
| Injection | Requires `scheduler`; stays pending on compositions without the service. |
| Scope | Registers on the mounting preset scope, so the `minimal` profile keeps its two-tool contract. |
| Access | Each call requires an agent. Built-in tool and session permissions govern cross-session management. Creation records `{kind: 'model', sessionId}`. |

## Model Experience

### Scheduled-task tools

#### What the model sees

Creation reports the first UTC instant and any calendar zone. Lists show ids, names, prompts, settings, destinations and next runs. A copied `current` target refers to the caller. Paused tasks have no next run; resuming reports the first future run if one remains. Manual runs report delivery status and run id. The destination session owns subsequent results.

#### Token effect

Tool schemas add a fixed cost per request that lists tools. List results grow with matching tasks and prompt lengths. Delivered prompts cost their own tokens as ordinary user messages.

#### KV Cache effect

Tool schemas and rendered results are static text; repeated calls add no KV-cache growth beyond the logged values themselves.


## Known Limitations and Deferred Work

- **No arbitrary `session` target through `schedule_create`** — binding a schedule to any named session is a human-side decision made through the management view's Remote surface.
