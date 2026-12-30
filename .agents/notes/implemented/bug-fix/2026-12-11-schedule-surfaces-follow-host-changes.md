# Agent Note: Schedule surfaces follow Host changes — a forwarded `scheduler/change` tick, a re-read on reconnect, and a finished state that reads as finished

Status: implemented

English | [中文](2026-12-11-schedule-surfaces-follow-host-changes.zh.md)

## Problem

The Web schedule surfaces read the scheduler store only for reasons of their own. The session-header list read on mount, when its popover opened, and after its own mutations; the dashboard 定时任务 tab read on mount, through the Refresh button, and after its own mutations. Nothing else reached them, so a schedule the model stored through `schedule_create`, an edit made in another page, or a dispatch that finished a one-shot stayed invisible or kept its old status until the page reloaded or the person clicked again. The header entry could not even learn that a first schedule had appeared: it renders nothing until the store reports an owned record, and the trigger that re-reads it was not on screen to click. The package README carried this as a known limitation; the owner met it as a page that lagged behind what the scheduler was really doing — a new task never shown, an ended task still shown as running. The [scheduled delivery note](../feature/2026-09-08-host-scheduler.md) had left live updates deferred.

## Decision

- **The scheduler announces every durable write.** `SchedulerService` routes each store write through one `commit` helper in [index.ts](../../../../packages/schedule/scheduler/src/index.ts) that awaits the write and then emits the payload-free host event `scheduler/change` ([types.ts](../../../../packages/schedule/scheduler/src/types.ts)): a creation, an owner edit, a removal, a dispatch advancing its record, the job-session binding, and a recorded run. The new state is readable when the event lands. A listener that throws is logged and contained; it cannot reject the mutation that announced it.
- **The event rides the existing forwarded-event path.** [`api-remotes`](../../../../packages/api/remotes/src/remote-events.ts) lists `scheduler/change` in `API_REMOTE_FORWARDED_EVENTS`, so the api-proxy forwards it verbatim as a `host/remote-event` frame and `ctx.remote.$on('scheduler/change', …)` is the consumer face — the path the [peer governance](../feature/2026-11-21-peer-governance.md) tab already takes for `peer/paired`. No new frame type and no projection.
- **Both surfaces re-read on one shared tick.** `ui-scheduler` owns one observable tick in its `apply` ([index.ts](../../../../packages/client/ui-scheduler/src/client/index.ts)), bumped by the forwarded event and by the connection health returning to `connected`. Each registration passes it through the reserved `hooks` compartment, and each component puts the tick in its read effect's dependencies. The tick carries no data: it only prompts a read, and the scheduler Remote stays the single source of truth, so a change from any writer — the model tools, another page, a dispatch — lands the same way.
- **Only the newest read lands.** Each read takes a generation number and applies its answer only when no later read has started. Overlapping answers, such as a dispatch writing its advance and then its run, cannot roll the view back to an older state.
- **A change-driven read is quiet.** The tab's event- and reconnect-driven reads leave the rendered table in place instead of showing the loading note; the mount read and the explicit Refresh button keep it.
- **A reconnect re-reads.** The Host forwards events only while a host stream is open, so a change during a disconnected gap — a sleeping laptop, a dropped network — arrives as no event. The recovered connection re-reads instead.
- **A finished schedule reads as finished.** A finished row shows its finished caption even when its stored due moment was kept, which is what happens when a person marks a schedule Done in the drawer, and the tab prints an em dash for that next run.

## Alternatives considered

- **Polling** — lag is the reported defect, and a poll only shrinks it while adding a read per interval to every open page.
- **Pushing the changed record in the event and upserting it in the browser** — mirrors store state into a second place and still needs a re-read for run history; the payload-free tick keeps one source of truth.
- **Deriving the tick from `domain/changed`** — would work, but couples the browser plugin and the proxy to the scheduler's storage layout, and that event already carries the whole workspace's write traffic. The owner package naming its own change is the narrower contract.
- **A per-session mux frame like `session/jobs`** — schedules are not session-scoped: the dashboard tab is global and a job target delivers into another session, so the per-session carrier is the wrong home.
- **Relying on a remount after reconnect** — nothing remounts the header on a transport reconnect, so the gap needs its own signal.

## Consequences

- One event per durable write: a dispatch emits two or three within milliseconds (its advance and its recorded run, plus the job-session binding on a job target's first fire). Every open page re-reads per event, and newest-wins coalesces them into a few in-memory reads; the store is small and the read is synchronous.
- A blank session hides its header while its composer is empty, so its header list is not mounted and learns nothing until the header appears — and then reads on mount. That stays as it was.
- A background read that fails shows the tab's error state exactly as a failed explicit refresh does; the next event or reconnect restores the table.
- The header label this fix corrected (one paused and one finished schedule used to read "2 paused tasks" and then read "1 paused task") left with its trigger: the list is the 定时任务 group of the background-task surface, which renders no count ([panel decision](../feature/2026-12-29-background-tasks-panel.md)).
- The new `scheduler` event scope maps to the schedule page through `EVENT_SCOPE_PAGE` in `scripts/gen-cordis-catalog.ts`, so the generated cordis catalogs and the event table carry the event; the [schedule subsystem page](../../../../docs/subsystems/schedule.md) states the announcement beside its Remote surface.

## Testing

- Unit, each new case red before its change. The scheduler announces create, update, and remove once the new state is readable and stays silent for a no-op; announces the dispatch advance, the recorded run, and the job-session binding; and keeps every committed write and its delivery when an observer throws. The api-proxy forwards `scheduler/change` verbatim, with no frame until the allowlist names it. `ui-scheduler` appears once a schedule is stored after mount, names a finished schedule as finished, drops its entry on removal, keeps the newest listing when two reads overlap, adds and drops rows and marks a finished schedule while the tab stays open without a loading flash, ignores a stale read that fails after a newer one answered, and shares one tick between both registrations, moved by the forwarded event and by a finished reconnect.
- Assembled Web: the new [`schedule-list-live`](../../../../apps/web/tests/schedule-list-live.e2e.ts) scenario drives the shipped composition in a real browser. A schedule the Host stores appears in the background-task surface's 定时任务 group without a refresh (the scenario opens the surface through its header entry; the header trigger it once clicked is gone — [panel decision](../feature/2026-12-29-background-tasks-panel.md)); pause, resume, and finish follow while the group stays shown; removal withdraws the group; the dashboard tab re-reads while it stays open. With the announcement disabled, the create, the status, and the tab cases time out on the very control the owner reported missing; with it enabled they pass.
