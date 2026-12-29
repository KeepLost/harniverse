# @deepseek-ai/dsh-client-ui-scheduler

English | [中文](README.zh.md)

The dashboard lists all schedules. Search by name, prompt or ID and filter by status. Copy opens an unsaved draft with the source settings. Saving creates an independent schedule. Names are optional and limited to 120 characters. The 定时任务 group of the background-task surface (the `jobs.group` slot [`ui-jobs`](../ui-jobs/README.md) declares) shows each schedule delivering into the viewed session — its name or prompt, next run, and pause, resume and delete actions — and renders nothing while none does. The session header carries no schedule trigger of its own. Both lists refresh on scheduler changes and reconnect.

Choose one rule: a delay, a date and time, a fixed interval, selected weekdays (including daily), Cron or RRULE. The interval ranges from 5 minutes to 30 days. Start immediately, after a positive delay of up to 30 days, or at a specified time. Fractional minutes are accepted. RRULE requires a start time. The zone picker starts with the Host system zone. Preview asks the Host for up to three upcoming times and adds the browser clock when the zones differ. A relative delay starts anew at save. Editing only the name or prompt preserves the stored rule.

Each job delivery starts a new session. Only jobs offer **Run now**. Blank directory and preset use Host defaults; the model follows the deployment default or a fixed provider and model. Choosing the current session's model also takes directory and preset defaults from that session. Named and current targets continue in existing sessions, including when their context is reset.

The table reads delivery metadata from the schedule. In the edit drawer, open delivery history to request the newest page and load older pages by cursor. Each entry shows the trigger, destination and available turn number. Delivery does not imply the turn finished; open the destination session for results.

## Composition

| Aspect | Behavior |
|---|---|
| Injection | `sessions`, `slots`, `locale`, `remote`, `remote.scheduler`, `connection`. |
| Slot | `jobs.group`, id `schedule-list`, order 30 (after the built-in background-job group). |
| Tab slot | `dashboard.center.tab`, id `schedules`, order 10 (the dashboard ring's first tab); the shell (`dsh-client-ui-dashboard`) owns the title, dismissal, and tab ring. |
| Phone form | At the frame's `phone` form factor ([web styling](../../../docs/web-styling.md)) each table row draws as a card of label/value pairs, its header labels supplied per cell through `data-label`. |
| Data | One Remote read per mount, after each mutation, on every forwarded `scheduler/change`, and on a finished reconnect; a change-driven read keeps the rendered rows in place and only the newest answer lands; no business store, the storage-domain table stays authoritative. |
| Listing | The session-scoped Remote `list` returns the schedules delivering into the viewed session: its `current` records and the `session` records naming it, whoever created them; a `job` record lists under no session. The dashboard keeps every schedule. |
| Mutations | The group calls session-scoped `update` and `delete`, under the scheduler's existing management rules — listing by delivery target widens no authority. The dashboard uses `updateAny`, `deleteAny` and `runNow`. Creation uses `createGlobal` for jobs and named sessions, or `create` for a current target or explicit session inheritance. |
| Provenance | Central records expose a monotonic `promptRevision` and server-derived `lastPromptEdit` actor/time metadata; view edits through `updateAny` attribute their revision to the record origin. |

## Keyboard shortcuts

Over the optional `shortcuts` edge ([dsh-client-shortcuts](../shortcuts/README.md)) the plugin registers `schedule.open` (Alt+Shift+S; Cmd+Option+S on macOS) on `ctx.layout.setCenterView('dashboard', 'schedules')`: the dashboard opens on this package's tab through its center-view request, which is why the plugin depends on `ui-layout`. The [application shortcuts Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md) records the keys.

## Model Experience

None, as this package renders scheduler Remote state for a human and touches no prompt, message, schema, stream, or tool result. The model's own view of the same schedules stays with [`dsh-tool-scheduler`](../../schedule/tool-scheduler/README.md).

#### KV Cache effect

None; the package never assembles or sends provider requests.


## Known Limitations and Deferred Work

- Use Copy to change a target or context mode. Both are fixed after creation.
