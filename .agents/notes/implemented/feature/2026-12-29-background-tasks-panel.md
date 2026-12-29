# Agent Note: Consolidating per-session activity into the background-tasks panel

Status: implemented

English | [中文](2026-12-29-background-tasks-panel.zh.md)

## Problem

Per-session activity in the Web client had three unrelated homes. Background shell and terminal jobs lived behind the always-present 后台任务 entry of the session header, with its popover and its pinnable column ([Web background-job display](2026-08-08-web-background-job-display.md)). The subagent catalog was a second header entry, a count trigger beside the session title with its own popover tree ([Web subagent conversations](2026-07-27-web-subagent-conversations.md)). Schedules were a third header entry, a count trigger with its own popover list that only appeared once a schedule existed ([schedule surfaces follow Host changes](../bug-fix/2026-12-11-schedule-surfaces-follow-host-changes.md)). Two small controls sat next to the title for capabilities most conversations never use, and a person watching one session had to know which of three doors hid the thing they were looking for.

The schedule list also answered the wrong question. `listForSession` filtered the store by the creating session, so a plan another session or the dashboard aimed at this one — the one that actually fires here — was invisible here, while a plan this session aimed elsewhere was listed as if it were this session's business. The creator is an attribution fact, not where the work lands.

## Decision

The 后台任务 button, its popover, and its pinnable column stay as they are, including the narrow-screen overlay and the phone's full-frame page. Their body becomes the background-task surface: one grouped body with three groups — 子代理, 后台作业, 定时任务. The two header entries beside the session title are removed; the header keeps session navigation, the mode label, and the global dashboard. No standalone session panel and no further groups exist.

### The surface is a factory with one group slot

The popover belongs to the header entry and the column to the `jobs` slot occupant, and a child slot may be declared by exactly one entry ([slot system standard](../architecture/2026-07-22-slot-type-chain-implementation.md)), so a plain child slot cannot feed both. [`ui-jobs`](../../../../packages/client/ui-jobs/README.md) therefore registers a `SlotFactoryMap` definition, `jobs.surface`: session-scoped, no inject face, one child slot `jobs.group` (a session-scoped list), and one optional occurrence prop, `dismiss`. Both the popover and the panel render the factory, so the two never diverge; the popover passes its own close as `dismiss`, the column passes nothing because it is not a transient surface.

Each owning package registers its group into `jobs.group` through `ctx.slots.inject`, so activation order never matters ([slot declaration injection](../architecture/2026-08-05-slot-declaration-injection.md)). Entries render by ascending `order`: `ui-jobs` seats the built-in 后台作业 group at 20, `ui-subagent` registers 子代理 at 10, `ui-scheduler` registers 定时任务 at 30. The slot-level inject face carries the group chrome — the classes of the built-in group's root and heading — so a contributed group reads like the built-in one without copying a stylesheet across packages. A group renders nothing when it has nothing to show, so an ordinary conversation sees the jobs group alone and a composition without a contributor simply lacks its group.

### 后台作业 stays flat

Bash, PowerShell, PTY, and workflow jobs remain rows of the one list the entry always showed, now under a heading, with no further layering and no change to ordering, the output viewer, or the stop verb. Foreground top-level workflows keep their in-chat stage and member progress card ([`ui-workflow-run`](../../../../packages/client/ui-workflow-run/README.md)); a background workflow keeps appearing as one job named after the workflow.

### 子代理 keeps the tree and its held-while-shown rule

`SubagentCatalogAction` becomes `SubagentCatalogGroup`: the same lazily expanded tree with mode, activity, token usage, and duration, under a heading. The trigger, its count labels, the popover, and the Escape-to-trigger close leave with the header entry. The group renders nothing until a direct catalog, the session summaries, or a failed load gives evidence of children, and consumes the root catalog — reporting it to the runtime and refreshing it — only while it is shown. A shown group is held across evidence dips and withdraws only when the catalog settles empty with the summaries concurring, which is the [open-catalog hysteresis](../architecture/2026-09-18-open-catalog-evidence-hysteresis.md) decision carried from the open menu to the shown group. Selecting a row calls `dismiss` when the surface hands one, so navigating into a child closes the popover as the old menu closed itself.

### 定时任务 lists by delivery target

The scheduler's session-scoped read becomes `listForDeliveryTarget(sessionId)`, served by the same Remote `list`: the records whose delivery session is the viewed session — its `current` records and the `session` records naming it, whoever created them — and never a `job` record, which has no target session before its first run. The predicate is the one archive admission already uses, `target.kind !== 'job' && deliverySessionId(record) === sessionId`, without its active-only condition. The read consults no archive state: archive admission keeps the plan and skips only its dispatch, so a plan whose target is archived still lists under that target.

| Plan | Shown in the viewed session A |
|---|---|
| A created, `current` | Yes |
| Created anywhere, `session` naming A | Yes, including one A created for itself |
| A created, `session` naming B | No; it shows in B |
| `job`, created from A | No session, before or after runs; the dashboard keeps it |

Listing widens no authority. `update` and `delete` were never creator-bound on the service, and the group's pause, resume, and delete call them exactly as the header list did; models stay bounded by their tools and session gates, and the Remote keeps `observe` for reads and `operate` for writes ([scheduled delivery](2026-12-28-scheduler-delivery.md)). The global dashboard keeps listing and managing every plan.

## Alternatives considered

**A plain child slot on the `jobs` occupant.** The smallest declaration, but only the pinned column could render it; the popover, a different entry, would have kept the bare job list, and since ordinary sidebar rows hide subagent-origin sessions the catalog would have been reachable only by pinning the column first. The factory costs one definition and keeps both surfaces identical.

**Two slots, one per surface.** Contributors would register twice with the same order and face; the two registrations could drift, and every future group pays the duplication. Rejected for the same reason the factory exists.

**Let `ui-jobs` render the subagent tree and the schedule list itself.** One package owning three data models — the registry mirror, the catalog RPC chain, and the scheduler Remote — and gaining dependencies on `ui-subagent`'s and `ui-scheduler`'s services. The slot keeps each package the owner of its group and its refresh chain; the [background-job display note](2026-08-08-web-background-job-display.md) rejected the same folding for the same reason.

**Keep the header entries and add the groups.** Rejected by the product decision: two more controls beside the title for capabilities most conversations never use is the problem, not a compromise.

**A new session panel beside the background tasks.** Rejected: it would add a fourth home and a second pinned column; the existing button, popover, and column already carry the placement work.

**List schedules by creator, or by creator plus explicit target.** Creator-only is the behavior being replaced: it hides the plan that fires here and shows the one that does not. Creator plus target keeps both defects for `current` records created elsewhere and still has nothing to show for a `job` plan. Delivery target alone answers the only question the panel has — what lands in this session.

**A new Remote method for the delivery-target read.** The session-scoped `list` has one consumer, the session surface, and the question it answers changed rather than gained a second one; a parallel method would leave a creator-filtered read with no consumer. The wire name `scheduler.list` is unchanged.

**Hide plans whose target is archived.** The archive admission reports active plans so archiving names them, keeps them, and skips only dispatch; hiding them would make the record unmanageable from the one place it is still explained. The read stays a pure view filter over the store.

## Consequences

Bought: one entry for everything a session has running, scheduled, or delegated; the header loses two controls; a schedule shows where it fires regardless of who created it; each group stays owned by the package that owns its data; and a later group is one `slots.inject` registration with no change to `ui-jobs`.

Cost: the body has one more indirection — a factory inside two entries — and a contributor needs a type-only dependency on `ui-jobs` for the `jobs.group` merge, the way it already needed one on `ui-conversation` for the header slot. The subagent count that the trigger carried (total and running descendants) is no longer summarized anywhere; the tree shows per-row activity only. Opening the popover on a session with children asks the runtime for a fresh root catalog, one `subagents.list` call per show.

The generated client slot catalog (`gen-client-catalog`) and the Cordis surface catalog (`gen-cordis-catalog`) both change with this decision: a slot and a factory are added, two header registrations leave, and the scheduler's method names and JSDoc change. Verification: scheduler specs pin the four table rows, the earliest-due order, and the archived-target read; `ui-jobs` specs drive the real `SlotRegistry` for group order, shared chrome, the flat list under its heading, and `dismiss` closing the popover but never the column; `ui-subagent` and `ui-scheduler` specs pin their group under the slot's chrome, including the held-while-shown rule and the verbs; the web scenarios `background-job-list`, `schedule-list-live`, `subagent-conversation`, `subagent-interrupt-ui`, `sidebar-subagent-activity`, and `agent-preset-selection` drive the shipped composition through the entry and assert the header carries neither trigger.
