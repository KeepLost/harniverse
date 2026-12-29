# Scheduler

English | [中文](schedule.zh.md)

The host-level scheduler owns durable scheduled prompts and delivers them into ordinary sessions as later conversation turns. One central `storage-domain` store is the only durable scheduler state; a session log records only the log-only `schedule/dispatch` provenance event and the delivered plugin-source `user/message`. The [package README](../../packages/schedule/scheduler/README.md) owns composition and behavior details; this page records the durable and model-facing shapes from [`packages/schedule/scheduler/src/types.ts`](../../packages/schedule/scheduler/src/types.ts).

## Durable records

`ScheduleRecord` lives in the host-level `schedules` table, keyed by an opaque id that is never reused. Creation validates the rule grammar and stores the first due moment; every prompt mutation records monotonic provenance.

```ts type-equiv
/** One durable scheduled prompt. */
interface ScheduleRecord {
  readonly name?: string
  readonly id: string
  readonly prompt: string
  readonly rule: SchedulerRule
  readonly target: ScheduleTarget
  readonly contextMode: ScheduleContextMode
  readonly createdBy: ScheduleCreator
  readonly status: ScheduleStatus
  /** Historical binding only. A new job never resumes it. */
  readonly jobSessionId?: SessionId
  readonly createdAt: number
  /** Monotonic prompt revision, including the creation revision. */
  readonly promptRevision?: number
  /** The latest prompt mutation, if this record predates provenance support. */
  readonly lastPromptEdit?: SchedulePromptEdit
  readonly nextDue?: number
  readonly lastRunAt?: number
  readonly lastDue?: number
  readonly lastError?: string
}
```

`every` uses a fixed interval of five minutes to thirty days. `after` accepts up to thirty days. `at` stores a UTC instant and can retain its editing zone. `weekly` uses local `HH:mm`, a named time zone, and unique ISO weekdays (Monday 1 to Sunday 7); selecting all seven runs daily. Choose one standard rule, five numeric Cron fields or an RRULE. Expressions are limited to 1,024 characters. RRULE takes a single rule body such as `FREQ=DAILY;COUNT=3`, a named zone and a separate whole-second start with offset. The Host previews up to three future occurrences with the same evaluator.

```ts type-equiv
/** When one schedule fires. */
type SchedulerRule =
  | { readonly kind: 'cron'; readonly expression: string; readonly timeZone: string }
  | { readonly kind: 'rrule'; readonly expression: string; readonly timeZone: string; readonly start: string }
  | { readonly kind: 'after'; readonly delayMs: number }
  | { readonly kind: 'at'; readonly at: string; readonly timeZone?: string }
  | { readonly kind: 'every'; readonly intervalMs: number; readonly anchor: string }
  | { readonly kind: 'weekly'; readonly weekdays: readonly number[]; readonly time: string; readonly timeZone: string }
```

`current` delivers to the creating session and `session` to a named one. Both continue or reset context with `fresh` before delivery. Every `job` starts a new ordinary session, including jobs with a legacy `jobSessionId`. Creation pins the directory and Agent preset and either pins the model or follows the deployment default. Defaults come from the effective creating session or the Host for global creation. Only jobs allow manual delivery, which leaves the plan unchanged.

## Session-log provenance

Dispatch appends one log-only event immediately before the scheduled prompt enters the target session's inbox; `turn` is always `null` because delivery claims the idle maintenance phase between turns.

```ts type-equiv
/**
 * Durable provenance of one scheduler delivery — log-only, no surfaceOp.
 * Appended to the target session immediately before the scheduled prompt
 * enters the inbox, so a transcript can explain why the following
 * `user/message` (plugin source `schedule`) exists. `turn` is always
 * `null`: delivery claims the idle maintenance phase between turns.
 */
interface ScheduleDispatchEventData {
  readonly scheduleId: string
  readonly dueAt: number
  readonly targetSessionId: SessionId
  readonly turn: null
}
```

At startup the Host skips occurrences missed while offline. A delayed live timer serves only the latest due occurrence. Busy targets get up to two more claims after idle. Once queued, the message is never retried. Its matching `user/message` entering a step confirms delivery and the actual turn. The session owns subsequent outcomes and notifications.

## Delivery envelope

The envelope carries the rule, planned and actual times, next occurrence and prompt. Cold sessions recycle once idle.

## Model-facing tools

The preset-scoped [`@deepseek-ai/dsh-tool-scheduler`](../../packages/schedule/tool-scheduler/README.md) registers `schedule_create`, `schedule_list`, `schedule_update` and `schedule_delete`. Models can name, filter and reschedule across sessions and manually run jobs. Changing target or context mode requires a new schedule.

## Management surface

Remote reads require `harniverse.observe` (`list`, `listAll`, `preview`, `systemTimeZone`, `runPage`, `runs`, `runsOf`). Writes require `harniverse.operate` (`create`, `createGlobal`, `update`, `updateAny`, `delete`, `deleteAny`, `runNow`). Creator identity supports filtering and attribution. Tool availability and session gates control cross-session management by models. The browser refreshes on `scheduler/change`.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxscheduler--schedulerservice"></a>

### `ctx.scheduler` — `SchedulerService`

Durable scheduled prompts over the central scheduler store. One instance owns the timer, per-record dispatch chains, and cold-session recycling.

```ts cordis-catalog
/**
 * Read the Host operating system's current time zone for new schedules.
 * @returns The zone identifier to pin when saving a local time.
 */
@Remote({ exportName: 'systemTimeZone', requiredCapability: 'harniverse.observe' }) systemTimeZone(): string

/**
 * Preview up to three future occurrences without arming a timer.
 * @param rule - candidate in the same format used by create and update.
 * @returns epoch milliseconds in chronological order.
 */
@Remote({ exportName: 'preview', requiredCapability: 'harniverse.observe' }) preview(rule: SchedulerRule): number[]

/**
 * All records ordered by next due moment.
 * @returns every stored record, earliest due first.
 */
list(): ScheduleRecord[]

/**
 * Records delivering into one existing session, whoever created them: a
 * `current` record created from the session and a `session` record naming
 * it. A `job` record has no target session before a run and never lists.
 * This is a view filter only; it consults no archive state and changes no
 * management authority.
 * @param sessionId - the viewed session's identity.
 * @returns the delivering subset, earliest due first.
 */
listForDeliveryTarget(sessionId: SessionId): ScheduleRecord[]

/**
 * Remote-facing read of the schedules delivering into one session.
 * @param sessionId - the viewed session's identity.
 * @returns the delivering subset, earliest due first.
 */
@Remote({ exportName: 'list', requiredCapability: 'harniverse.observe' }) listDeliveringTo(sessionId: SessionId): ScheduleRecord[]

/**
 * Remote-facing creation attributed to the owning session's human.
 * @param sessionId - owning session identity.
 * @param input - prompt, rule, target, and context mode.
 * @returns the stored record.
 * @throws ScheduleRuleError for an invalid rule or prompt.
 */
@Remote({ exportName: 'create', requiredCapability: 'harniverse.operate' }) createOwned(sessionId: SessionId, input: ScheduleCreateRemoteInput): Promise<ScheduleRecord>

/**
 * Create from the global management view with Host defaults.
 * @param input - job or explicitly named session.
 * @returns the stored schedule.
 */
@Remote({ exportName: 'createGlobal', requiredCapability: 'harniverse.operate' }) createGlobal(input: ScheduleCreateRemoteInput): Promise<ScheduleRecord>

/**
 * Remote-facing edit attributed to the calling session.
 * @param sessionId - owning session identity.
 * @param id - schedule identity.
 * @param update - prompt and/or status patch.
 * @returns the updated record, or `undefined` when absent.
 */
@Remote({ exportName: 'update', requiredCapability: 'harniverse.operate' }) updateOwned(sessionId: SessionId, id: string, update: ScheduleUpdate): Promise<ScheduleRecord | undefined>

/**
 * Remote-facing removal from a session.
 * @param sessionId - owning session identity.
 * @param id - schedule identity.
 * @returns whether a record was removed.
 */
@Remote({ exportName: 'delete', requiredCapability: 'harniverse.operate' }) removeOwned(sessionId: SessionId, id: string): Promise<boolean>

/**
 * Remote-facing global read of every schedule for the management view.
 * @returns every stored record, earliest due first.
 */
@Remote({ exportName: 'listAll', requiredCapability: 'harniverse.observe' }) listAll(): ScheduleRecord[]

/**
 * Remote-facing global edit for the management view; the
 * `harniverse.operate` capability authorizes mutations. Prompt edits
 * through this surface attribute their revision to the record origin.
 * @param id - schedule identity.
 * @param update - prompt, status, and/or rule patch.
 * @returns the updated record, or `undefined` when absent.
 */
@Remote({ exportName: 'updateAny', requiredCapability: 'harniverse.operate' }) updateAny(id: string, update: ScheduleUpdate): Promise<ScheduleRecord | undefined>

/**
 * Remote-facing global removal for the management view.
 * @param id - schedule identity.
 * @returns whether a record was removed.
 */
@Remote({ exportName: 'deleteAny', requiredCapability: 'harniverse.operate' }) removeAny(id: string): Promise<boolean>

/**
 * Read one schedule's recent execution history through the scheduler Remote.
 * @param scheduleId - schedule whose attempts are requested.
 * @returns its durable delivery attempts, newest first.
 */
@Remote({ exportName: 'runsOf', requiredCapability: 'harniverse.observe' }) listRunsOf(scheduleId: string): ScheduleRun[]

/**
 * Read execution history through the scheduler Remote.
 * @param sessionId - session requesting the history.
 * @param scheduleId - schedule whose attempts are requested.
 * @returns the requester's durable delivery attempts, newest first.
 */
@Remote({ exportName: 'runs', requiredCapability: 'harniverse.observe' }) listRunsOwned(sessionId: SessionId, scheduleId: string): ScheduleRun[]

/**
 * Read a page of durable attempts, newest first.
 * @param input - schedule id and optional exclusive position from the previous page.
 * @returns a bounded page with the next cursor if older runs exist.
 */
@Remote({ exportName: 'runPage', requiredCapability: 'harniverse.observe' }) runPage(input: { scheduleId: string; before?: string }): ScheduleRunPage

/**
 * Read the newest page of delivery attempts.
 * @param scheduleId - schedule whose attempts are requested.
 * @param ownerSessionId - optional owner restriction for host-side reads.
 * @returns matching durable delivery attempts, newest first.
 */
listRuns(scheduleId: string, ownerSessionId?: SessionId): ScheduleRun[]

/**
 * Create one durable schedule.
 * @param input - validated prompt, rule candidate, target, and creator.
 * @returns the stored record.
 * @throws {@link ScheduleRuleError} for an invalid rule or prompt.
 */
async create(input: ScheduleCreateInput): Promise<ScheduleRecord>

/**
 * Update editable fields of one record. A rule patch recomputes the next
 * due moment from now and re-arms the timer; resuming moves the next due
 * moment to the first occurrence after now and finishes a record with none
 * left; a finished record rejects rescheduling.
 * @param id - schedule identity.
 * @param update - prompt, status, and/or rule patch.
 * @param by - calling session used for edit attribution.
 * @returns the updated record, or `undefined` when absent.
 */
async update(id: string, update: ScheduleUpdate, by?: SessionId): Promise<ScheduleRecord | undefined>

/**
 * Remove one record.
 * @param id - schedule identity.
 * @param _by - optional invoking session.
 * @returns whether a record was removed.
 */
async remove(id: string, _by?: SessionId): Promise<boolean>

/**
 * Deliver a manual run into its own fresh job session without advancing the plan.
 * @param id - existing job schedule.
 * @returns the committed delivery result.
 */
@Remote({ exportName: 'runNow', requiredCapability: 'harniverse.operate' }) runNow(id: string): Promise<ScheduleRun>
```

Types: [SessionId](core.md)

Source: [`packages/schedule/scheduler/src/index.ts:113`](../../packages/schedule/scheduler/src/index.ts)

<a id="scheduler-events"></a>

### `scheduler/*` events

<a id="schedulerchange--emit"></a>

#### `scheduler/change` — emit

Emitted after one schedule or run record was durably written: creation, an edit, a removal, a dispatch advancing its record, and a recorded run. Carries no payload; a reader re-reads the store for the committed state.

```ts cordis-catalog
/**
 * Emitted after one schedule or run record was durably written: creation,
 * an edit, a removal, a dispatch advancing its record, and a recorded
 * run. Carries no payload; a reader
 * re-reads the store for the committed state.
 * @mode emit
 */
'scheduler/change'(): void
```

Source: [`packages/schedule/scheduler/src/types.ts:159`](../../packages/schedule/scheduler/src/types.ts)
<!-- END GENERATED cordis-surface -->
