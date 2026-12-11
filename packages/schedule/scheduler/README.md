# @deepseek-ai/dsh-scheduler

English | [中文](README.zh.md)

Host-level durable scheduler (`ctx.scheduler`). Scheduled prompts live in one central storage-domain store; at/after/every rules drive a wall-clock timer; delivery reaches live sessions through the idle maintenance phase and cold sessions through `agents.resume`, optionally resetting the surface first, and lazily creates dedicated job sessions. Each delivered message carries a model-facing progress envelope (schedule id, rule, planned and fired moments, next run) around the verbatim prompt, with the same facts structured on the message source; the model-facing tools live in the preset-scoped `@deepseek-ai/dsh-tool-scheduler`. The [scheduled delivery Agent Note](../../../.agents/notes/implemented/feature/2026-09-08-host-scheduler.md) owns the design decisions.

## Remote surface

Session-scoped Typert Remote methods (capability-gated) expose the same store to the browser: `list` and `runs` (`harniverse.observe`) plus `create` / `update` / `delete` (`harniverse.operate`). The global management surface adds `listAll` / `runsOf` (`harniverse.observe`) and `updateAny` / `deleteAny` (`harniverse.operate`) for the schedule management view: reads carry every record, and edits trade the session-ownership check for the capability-authenticated human. Prompt revisions through the global surface attribute to the record origin. The generated `@deepseek-ai/dsh-scheduler/remote` client mounts through `dsh-api-remotes`, so the Web UI composes the identical methods the tools use.

Every durable write to the store announces itself: a creation, an owner edit, a removal, a dispatch advancing its record, the job-session binding, and a recorded run each emit the payload-free host event `scheduler/change` once the new state is readable. The Host forwards it to the browser as a `host/remote-event` frame, and the Web schedule surfaces re-read through these Remotes on every announcement; a listener that throws is logged and cannot fail the committed write.

## Service contract

| Operation | Result |
|---|---|
| `create({prompt, rule, target, contextMode, createdBy})` | Validate and store one record; the first due moment arms the timer. |
| `list()` / `listForSession(sessionId)` | All records by next due; the subset one session owns. |
| `listRuns(scheduleId, ownerSessionId?)` | Durable delivery attempts, newest first; the optional owner limits the read. |
| `update(id, {prompt?, status?, rule?}, by?)` | Edit prompt, lifecycle, or rule under session ownership; a rule patch recomputes the next due moment from now and re-arms the timer; resuming moves the next due moment to the first occurrence after now and finishes a record with no occurrence left; omitted `by` is host authority. |
| `remove(id, by?)` | Delete under the same ownership rule. |

Targets follow the official vocabulary plus one downstream extension: `current` (the creator's session), `job` (a lazily created dedicated session), and `session` (any named session — live or cold-resumed — bound explicitly by the human through the management view; ownership stays with the creator).

Rules follow the official vocabulary: `after` (one-shot delay), `at` (one-shot instant, firing late once when overdue), `every` (anchored recurrence, minimum five minutes, skipping missed slots to the latest). A failed one-shot retries after ten minutes with the recorded `lastError`; a failed `every` continues at its next slot. Dispatch claims its slot where the prompt is enqueued: a record paused, deleted, or rescheduled while its dispatch waits for the idle phase delivers nothing, and a wait that crosses further `every` boundaries delivers the latest missed slot only. Resuming a paused record schedules its first occurrence after the resume moment: occurrences missed while paused are never caught up, and a one-shot whose moment passed is finished without a run. `fresh` deliveries reset the target surface through `ctx.contextReset` before the prompt lands. Dispatch appends one log-only `schedule/dispatch` provenance event and one plugin-source `user/message` per run, then flushes.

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

`schedule_create` accepts `prompt` plus one timing parameter (`run_at` or `after_minutes`), an optional `every_minutes` recurrence, and optional `target` (`current`/`job`) and `context` (`continue`/`fresh`). Each delivery arrives as one `user/message` with plugin source `schedule` preceded by the log-only `schedule/dispatch` provenance event.

#### Token effect

Tool schemas and results add a small fixed cost per request that lists tools; delivered prompts cost their own tokens as ordinary user messages.

#### KV Cache effect

The scheduler registers no runtime-context section: creating, running, or deleting a schedule never perturbs the context-snapshot state machine, and schedule facts reach the model only through each delivery's envelope. Run history is central storage metadata and is not injected into model context.

## Known Limitations and Deferred Work

- **No cron expressions or DST-anchored wall-clock recurrences** — `every` is a fixed millisecond interval anchored at its first run; calendar anchors are deferred.
- **Job sessions run with the composition default** — the scheduler does not yet mount a recorded Agent Profile for lazily created job sessions.
- **Missed runs collapse to one delivery** — an overdue `every` fires once for its latest missed slot and continues; per-slot catch-up is not offered.
- **`session` targets validate at dispatch, not at create** — a typo'd or since-deleted target session surfaces as a failed run with `lastError` rather than a create-time rejection; the management view's selector only offers known sessions.
- **Finished schedules cannot be rescheduled** — a `done` record rejects rule patches; recreate instead.
