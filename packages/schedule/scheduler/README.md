# @deepseek-ai/dsh-scheduler

English | [中文](README.zh.md)

Host-level durable scheduler (`ctx.scheduler`). Scheduled prompts live in one central storage-domain store. Fixed and calendar rules drive a segmented wall-clock timer. Delivery reaches live sessions through the idle maintenance phase and cold sessions through `agents.resume`, optionally resetting the surface first, and creates a new session per job run. Each delivered message carries a model-facing progress envelope (schedule id, rule, planned and fired moments, next run) around the verbatim prompt, with the same facts structured on the message source; the model-facing tools live in the preset-scoped `@deepseek-ai/dsh-tool-scheduler`. The [scheduled delivery Agent Note](../../../.agents/notes/implemented/feature/2026-09-08-host-scheduler.md) owns the design decisions.

## Remote surface

Remote reads require `harniverse.observe` (`list`, `listAll`, `preview`, `systemTimeZone`, `runPage`, `runs`, `runsOf`). Writes require `harniverse.operate` (`create`, `createGlobal`, `update`, `updateAny`, `delete`, `deleteAny`, `runNow`). The session-scoped `list` filters by delivery target; creator identity serves attribution only. Tool availability and session gates control cross-session management by models.

Every durable write to the store announces itself: a creation, an owner edit, a removal, a dispatch advancing its record, and a recorded run each emit the payload-free host event `scheduler/change` once the new state is readable. The Host forwards it to the browser as a `host/remote-event` frame, and the Web schedule surfaces re-read through these Remotes on every announcement; a listener that throws is logged and cannot fail the committed write.

## Service contract

| Operation | Result |
|---|---|
| `create({name?, prompt, rule, target, contextMode, createdBy})` | Validate and store one record; the first due moment arms the timer. |
| `list()` / `listForDeliveryTarget(sessionId)` | All records by next due; the subset delivering into one session — its `current` records and the `session` records naming it, whoever created them. `job` records list under no session. The Remote `list` serves this read; it changes no management authority. |
| `runPage({ scheduleId, before? })` | Five runs newest first. Pass the exclusive `cursor` to load older rows. `runs` and `runsOf` return the recent page only. |
| `update(id, patch, by?)` | Edit name, prompt, status or timing while keeping identity and history. |
| `remove(id, by?)` | Delete the schedule. |

`current` delivers to the creating session and `session` to a named one. Both continue or reset context with `fresh` before delivery. Every `job` starts a new ordinary session, including jobs with a legacy `jobSessionId`. Creation pins the directory and Agent preset and either pins the model or follows the deployment default. Defaults come from the effective creating session or the Host for global creation. Only jobs allow manual delivery, which leaves the plan unchanged.

`after` delays once, `at` fires once at a given instant, and `every` repeats at fixed intervals of five minutes to thirty days from its first run. `weekly` selects one or more ISO weekdays (Monday 1 through Sunday 7) at `HH:mm` in a named time zone. All seven days mean daily. `systemTimeZone` (`harniverse.observe`) supplies the Host default. Rules pin the selected zone. Missing local times are skipped for recurrences and rejected for one-shots; overlaps use the earlier instant once. Choose one standard rule, five numeric Cron fields or an RRULE. Expressions are limited to 1,024 characters. RRULE takes a single rule body such as `FREQ=DAILY;COUNT=3`, a named zone and a separate whole-second start with offset. The Host previews up to three future occurrences with the same evaluator.

At startup the Host skips occurrences missed while offline. A delayed live timer serves only the latest due occurrence. Busy targets get up to two more claims after idle. Once queued, the message is never retried. Its matching `user/message` entering a step confirms delivery and the actual turn. The session owns subsequent outcomes and notifications.

An active record delivering into a session reports through the `schedule` family of `workspace/session-activity` (record id plus a truncated prompt label), so archiving that session names the plan; the scheduler registers no stop listener — the plan is kept. A due slot whose delivery session is archived advances like a success and records a run with status `skipped` and no error, so delivery resumes at the next due moment after an unarchive.

## Composition

```yaml
- id: storage
  name: '@deepseek-ai/dsh-storage'
- id: storage-json
  name: '@deepseek-ai/dsh-storage-json'
  config:
    root: !!js dshHomePath('storages')
- id: storage-domain
  name: '@deepseek-ai/dsh-storage-domain'
  config:
    backend: json
- id: scheduler
  name: '@deepseek-ai/dsh-scheduler'
```

The shipped web-app bundle mounts it after the storage rows; the opt-in official `dsh-schedule` (session-local reminders) stays available for compositions that prefer the upstream design — compose one, not both, to avoid duplicate `schedule_*` tools.

## Model Experience

### Scheduled prompts

#### What the model sees

Each delivery carries a `user/message` from `schedule` after the `schedule/dispatch` provenance event. See [scheduler tools](../tool-scheduler/README.md) for parameters.

#### Token effect

Tool schemas and results add a small fixed cost per request that lists tools; delivered prompts cost their own tokens as ordinary user messages.

#### KV Cache effect

The scheduler registers no runtime-context section: creating, running, or deleting a schedule never perturbs the context-snapshot state machine, and schedule facts reach the model only through each delivery's envelope. Run history is central storage metadata and is not injected into model context.

## Known Limitations and Deferred Work

- Calendar rules exclude holiday calendars.
- The storage domain loads records and builds its index at open. Paging bounds individual reads. History has no automatic expiry.
- The Host must be online to deliver a scheduled occurrence.
- **`session` targets validate at dispatch, not at create** — a typo'd or since-deleted target session surfaces as a failed run with `lastError` rather than a create-time rejection; the management view's selector only offers known sessions.
- **Finished schedules cannot be rescheduled** — a `done` record rejects rule patches; recreate instead.
