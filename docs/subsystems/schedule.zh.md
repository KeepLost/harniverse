# 调度器

[English](schedule.md) | 中文

宿主级调度器拥有持久化的定时提示词，并把它们作为后续对话轮次投递进普通会话。一个中心化 `storage-domain` 存储是唯一的持久化调度器状态；会话日志只记录仅日志的 `schedule/dispatch` 溯源事件和投递的插件来源 `user/message`。[包 README](../../packages/schedule/scheduler/README.md) 拥有组合与行为细节；本页记录来自 [`packages/schedule/scheduler/src/types.ts`](../../packages/schedule/scheduler/src/types.ts) 的持久化与面向模型的形状。

## 持久化记录

`ScheduleRecord` 保存在宿主级 `schedules` 表中，以永不复用的不透明 id 为键。创建时校验规则语法并保存首个到期时刻；每次提示词变更都记录单调的溯源信息。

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

`every` 按五分钟至三十天的固定间隔重复。`after` 最长延迟三十天。`at` 保存 UTC 时刻，可保留编辑时区。`weekly` 保存当地时间 `HH:mm`、命名时区和不重复的 ISO 星期编号（周一为 1，周日为 7）；全选即每日执行。每项任务选择一条常规规则、五字段数字 Cron 或 RRULE。表达式最长 1024 字符。RRULE 使用单行规则体、独立命名时区和带偏移的整秒起点，如 `FREQ=DAILY;COUNT=3`。宿主用相同算法预览未来最多三次。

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

`current` 投递到创建会话，`session` 指向已有会话；两者可选择延续或在投递前用 `fresh` 重置上下文。`job` 每次新建普通会话，旧 `jobSessionId` 仅保留历史意义。创建任务时固定工作目录和 Agent 预设，模型可固定或随部署默认值变化。会话内创建沿用当前有效配置，全局创建使用宿主默认值。只有 `job` 允许立即运行，手动投递不移动下一次计划。

## 会话日志溯源

派发在定时提示词进入目标会话收件箱之前立即追加一条仅日志事件；`turn` 恒为 `null`，因为投递占用的是轮次之间的空闲维护阶段。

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

宿主启动时跳过停机期间错过的时点。在线时定时器延迟只投递最近一个到期时点。目标忙时等待空闲后重试，最多额外两次。消息入队后不重发；对应 `user/message` 进入步骤才记录成功和实际轮次。后续结果和通知归目标会话。

## 投递信封

消息信封携带规则、计划与实际时间、下次运行和提示词。冷会话恢复后在空闲时回收。

## 面向模型的工具

预设中的 [`@deepseek-ai/dsh-tool-scheduler`](../../packages/schedule/tool-scheduler/README.md) 注册 `schedule_create`、`schedule_list`、`schedule_update` 和 `schedule_delete`。模型可命名、筛选、跨会话改期和手动运行新会话任务。改变目标或上下文模式需要重建任务。

## 管理面

Remote 读取需要 `harniverse.observe`（`list`、`listAll`、`preview`、`systemTimeZone`、`runPage`、`runs`、`runsOf`），变更需要 `harniverse.operate`（`create`、`createGlobal`、`update`、`updateAny`、`delete`、`deleteAny`、`runNow`）。创建会话标识用于筛选与溯源。模型能否跨会话管理取决于工具与会话门禁。 变更通过 `scheduler/change` 通知浏览器。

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
