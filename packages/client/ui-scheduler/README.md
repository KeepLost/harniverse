# @deepseek-ai/dsh-client-ui-scheduler

English | [中文](README.zh.md)

Scheduled-task management surfaces: the dashboard 定时任务 tab (`dashboard.center.tab`) covering every stored schedule — table with id, prompt, bound session, rule, due moments, status, and the latest delivery's destination session — plus a create/edit drawer (prompt, bound session including any named session, rule, start/interval, context mode, status, run history), and the per-session header list (`conversation.session.header.actions`) with pause/resume/delete verbs. The tab rides the host-authority Remote surface (`listAll`/`runsOf`/`create`/`updateAny`/`deleteAny`); the header entry stays session-owned. Both surfaces re-read on every `scheduler/change` the Host forwards and on a finished reconnect, so a schedule stored, edited, dispatched, or removed elsewhere shows up without a reload.

For a single date, daily time or selected weekdays, the editor defaults to the Host operating system's time zone. Choose the browser zone explicitly or pick a named zone. The saved choice stays fixed. Weekly shortcuts select Monday through Friday or the weekend, without holiday adjustments. Paused rows show that the next run is recalculated on resume. Editing only the prompt keeps the stored instant intact.

## Composition

| Aspect | Behavior |
|---|---|
| Injection | `sessions`, `slots`, `locale`, `remote`, `remote.scheduler`, `connection`. |
| Slot | `conversation.session.header.actions`, id `schedule-list`, order 10 (before the job catalog). |
| Tab slot | `dashboard.center.tab`, id `schedules`, order 10 (the dashboard ring's first tab); the shell (`dsh-client-ui-dashboard`) owns the title, dismissal, and tab ring. |
| Phone form | At the frame's `phone` form factor ([web styling](../../../docs/web-styling.md)) each table row draws as a card of label/value pairs, its header labels supplied per cell through `data-label`. |
| Data | One Remote read per mount, after each mutation, on every forwarded `scheduler/change`, and on a finished reconnect; a change-driven read keeps the rendered rows in place and only the newest answer lands; no business store, the storage-domain table stays authoritative. |
| Header label | Running schedules lead the trigger label, then paused ones; a finished-only list reads as finished. |
| Mutations | The header rides session-owned `update`/`delete`; the view rides global `updateAny`/`deleteAny` (capability-authenticated) and attributes creation to the current session through `create`. |
| Provenance | Central records expose a monotonic `promptRevision` and server-derived `lastPromptEdit` actor/time metadata; view edits through `updateAny` attribute their revision to the record origin. |

## Model Experience

None, as this package renders scheduler Remote state for a human and touches no prompt, message, schema, stream, or tool result. The model's own view of the same schedules stays with [`dsh-tool-scheduler`](../../schedule/tool-scheduler/README.md).

#### KV Cache effect

None; the package never assembles or sends provider requests.


## Known Limitations and Deferred Work

- The edit drawer cannot rebind the target session or context mode (the scheduler update contract has no such fields); creating a new schedule is the workaround.
- The drawer accepts whole minutes for `every` (5–43,200). Creating or changing an interval starts it immediately.
