/**
 * Host-level scheduler service (`ctx.scheduler`): durable scheduled prompts
 * with central storage, fixed and calendar rules, hot and cold delivery into
 * ordinary sessions, optional pre-delivery context reset, and lazily created
 * job sessions. Model-facing tools live in `@deepseek-ai/dsh-tool-scheduler`.
 * Session-scoped Remote methods (list/create/update/remove) expose the same
 * store to the browser UI through the Typert Gateway, beside the
 * capability-gated global surface (listAll/runsOf/updateAny/deleteAny) the
 * schedule management view reads.
 * @module @deepseek-ai/dsh-scheduler
 */

import { randomUUID } from 'node:crypto'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { Service, type Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { installModelSelection, type Agent, type ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { resolveSessionProfile } from '@deepseek-ai/dsh-agent-presets'
import { foldRequestHeader, SessionId, type Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-context-reset'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace'
import { schedulerDomainSpec } from './spec.ts'

declare module '@deepseek-ai/dsh-workspace' {
  interface SessionActivityKindMap {
    /** The scheduler's family: active schedules delivering into the session. */
    schedule: 'schedule'
  }
}
import { scheduledDeliveryMessage } from './envelope.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Durable provenance of one scheduler delivery — log-only, no surfaceOp.
     * Appended to the target session immediately before the scheduled prompt
     * enters the inbox, so a transcript can explain why the following
     * `user/message` (plugin source `schedule`) exists. `turn` is always
     * `null`: delivery claims the idle maintenance phase between turns.
     */
    'schedule/dispatch': ScheduleDispatchEventData
  }
}
import {
  MAX_PROMPT_LENGTH,
  ScheduleRuleError,
  latestMissedDue,
  resumedDue,
  subsequentDue,
  validateRule,
} from './time.ts'
import type {
  ScheduleCreateInput,
  ScheduleCreateRemoteInput,
  ScheduleDispatchEventData,
  ScheduleRecord,
  ScheduleRun,
  ScheduleUpdate,
} from './types.ts'

export { ScheduleRuleError } from './time.ts'
export { MIN_EVERY_INTERVAL_MS, MAX_PROMPT_LENGTH, MAX_DELAY_MS } from './time.ts'
export type {
  SchedulePromptEdit,
  ScheduleRecord,
  ScheduleRun,
  ScheduleUpdate,
  SchedulerRule,
  ScheduleDispatchOutcome,
  ScheduleDispatchEventData,
} from './types.ts'

/** Input accepted by {@link SchedulerService.create}. */
declare module '@deepseek-ai/cordis' {
  interface Context {
    scheduler: SchedulerService
  }
}

/** Retry delay for a failed one-shot dispatch. */
const RETRY_DELAY_MS = 10 * 60_000

/** Await one running agent's idle boundary. */
async function waitForAgentIdle(agent: Agent): Promise<void> {
  if (agent.status !== 'running') return
  await agent.whenIdle()
}

/** The resolved delivery destination for one dispatch. */
interface DeliveryTarget {
  readonly agent: Agent
  readonly sessionId: SessionId
  readonly resumedHere: boolean
}

/** One due slot delivered into its target session. */
interface DispatchedSlot {
  readonly record: ScheduleRecord
  readonly due: number
  readonly at: number
}

/** The session one record currently delivers into: its named target, its job session, or its creator fallback. */
function deliverySessionId(record: ScheduleRecord): SessionId {
  if (record.target.kind === 'session') return record.target.sessionId
  if (record.target.kind === 'job') return record.jobSessionId ?? record.createdBy.sessionId
  return record.createdBy.sessionId
}

/**
 * Durable scheduled prompts over the central scheduler store. One instance
 * owns the timer, per-record dispatch chains, and cold-session recycling.
 */
export class SchedulerService extends TypertRemoteService {
  static inject = ['agents', 'sessions', 'storageDomain']

  private readonly ownerCtx: Context
  private table: KvTable<string, ScheduleRecord> | undefined
  private runs: KvTable<string, ScheduleRun> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly resumes = new Map<SessionId, Promise<Agent>>()

  constructor(ctx: Context) {
    super(ctx, 'scheduler')
    this.ownerCtx = ctx
    // Archive admission, `schedule` family: active records delivering into
    // the session are reported so archiving names them, but never stopped —
    // the plan is kept and the dispatch skip holds it while the target stays
    // archived.
    ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const rest = await next()
      const active = this.records().filter(record => record.status === 'active'
        && deliverySessionId(record) === sessionId)
      if (active.length === 0) return rest
      const own: SessionActivity = {
        kind: 'schedule',
        items: active.map(record => ({
          id: record.id,
          label: record.prompt.length > 80 ? `${record.prompt.slice(0, 79)}…` : record.prompt,
        })),
      }
      return [own, ...rest]
    })
  }

  protected async [Service.init](): Promise<void> {
    const domain = await this.ctx.storageDomain.open(schedulerDomainSpec)
    this.table = domain.table('schedules')
    this.runs = domain.table('runs')
    this.ownerCtx.effect(() => async () => {
      this.closed = true
      this.disarm()
      await Promise.allSettled([...this.chains.values()])
      await domain.close()
    }, 'scheduler lifecycle')
    this.rearm()
  }

  /** Current epoch milliseconds; one seam for tests. */
  protected now(): number {
    return Date.now()
  }

  /**
   * Read the Host operating system's current time zone for new schedules.
   * @returns The zone identifier to pin when saving a local time.
   */
  @Remote({ exportName: 'systemTimeZone', requiredCapability: 'harniverse.observe' })
  systemTimeZone(): string {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone
  }

  /**
   * All records ordered by next due moment.
   * @returns every stored record, earliest due first.
   */
  list(): ScheduleRecord[] {
    // v8 ignore next 1 -- comparator orientation over mixed records is engine-defined
    return this.records().sort((a, b) => (a.nextDue ?? Infinity) - (b.nextDue ?? Infinity))
  }

  /**
   * Records one session owns: created there, or the job session it hosts.
   * @param sessionId - owning session identity.
   * @returns the owned subset, earliest due first.
   */
  listForSession(sessionId: SessionId): ScheduleRecord[] {
    return this.list().filter(record => record.createdBy.sessionId === sessionId
      || record.jobSessionId === sessionId)
  }

  /**
   * Remote-facing read of one session's schedules.
   * @param sessionId - owning session identity.
   * @returns the owned subset, earliest due first.
   */
  @Remote({ exportName: 'list', requiredCapability: 'harniverse.observe' })
  listOwned(sessionId: SessionId): ScheduleRecord[] {
    return this.listForSession(sessionId)
  }

  /**
   * Remote-facing creation attributed to the owning session's human.
   * @param sessionId - owning session identity.
   * @param input - prompt, rule, target, and context mode.
   * @returns the stored record.
   * @throws ScheduleRuleError for an invalid rule or prompt.
   */
  @Remote({ exportName: 'create', requiredCapability: 'harniverse.operate' })
  createOwned(sessionId: SessionId, input: ScheduleCreateRemoteInput): Promise<ScheduleRecord> {
    return this.create({
      ...input,
      createdBy: { kind: 'user', sessionId },
    })
  }

  /**
   * Remote-facing edit under session ownership.
   * @param sessionId - owning session identity.
   * @param id - schedule identity.
   * @param update - prompt and/or status patch.
   * @returns the updated record, or `undefined` when absent or not owned.
   */
  @Remote({ exportName: 'update', requiredCapability: 'harniverse.operate' })
  updateOwned(sessionId: SessionId, id: string, update: ScheduleUpdate): Promise<ScheduleRecord | undefined> {
    return this.update(id, update, sessionId)
  }

  /**
   * Remote-facing removal under session ownership.
   * @param sessionId - owning session identity.
   * @param id - schedule identity.
   * @returns whether a record was removed.
   */
  @Remote({ exportName: 'delete', requiredCapability: 'harniverse.operate' })
  removeOwned(sessionId: SessionId, id: string): Promise<boolean> {
    return this.remove(id, sessionId)
  }

  /**
   * Remote-facing global read of every schedule for the management view.
   * @returns every stored record, earliest due first.
   */
  @Remote({ exportName: 'listAll', requiredCapability: 'harniverse.observe' })
  listAll(): ScheduleRecord[] {
    return this.list()
  }

  /**
   * Remote-facing global edit for the management view; the
   * `harniverse.operate` capability authenticates the human where the
   * session-scoped `update` checks session ownership instead. Prompt edits
   * through this surface attribute their revision to the record origin.
   * @param id - schedule identity.
   * @param update - prompt, status, and/or rule patch.
   * @returns the updated record, or `undefined` when absent.
   */
  @Remote({ exportName: 'updateAny', requiredCapability: 'harniverse.operate' })
  updateAny(id: string, update: ScheduleUpdate): Promise<ScheduleRecord | undefined> {
    return this.update(id, update)
  }

  /**
   * Remote-facing global removal for the management view.
   * @param id - schedule identity.
   * @returns whether a record was removed.
   */
  @Remote({ exportName: 'deleteAny', requiredCapability: 'harniverse.operate' })
  removeAny(id: string): Promise<boolean> {
    return this.remove(id)
  }

  /**
   * Read one schedule's full execution history through the scheduler Remote.
   * @param scheduleId - schedule whose attempts are requested.
   * @returns its durable delivery attempts, newest first.
   */
  @Remote({ exportName: 'runsOf', requiredCapability: 'harniverse.observe' })
  listRunsOf(scheduleId: string): ScheduleRun[] {
    return this.listRuns(scheduleId)
  }

  /**
   * Read execution history through the scheduler Remote.
   * @param sessionId - session requesting the history.
   * @param scheduleId - schedule whose attempts are requested.
   * @returns the requester's durable delivery attempts, newest first.
   */
  @Remote({ exportName: 'runs', requiredCapability: 'harniverse.observe' })
  listRunsOwned(sessionId: SessionId, scheduleId: string): ScheduleRun[] {
    return this.listRuns(scheduleId, sessionId)
  }

  /**
   * Read durable delivery attempts, newest first, under session ownership.
   * @param scheduleId - schedule whose attempts are requested.
   * @param ownerSessionId - optional owner restriction for host-side reads.
   * @returns matching durable delivery attempts, newest first.
   */
  listRuns(scheduleId: string, ownerSessionId?: SessionId): ScheduleRun[] {
    const runs = [...this.requireRuns().entries()]
      .map(([, run]) => run)
      .filter(run => run.scheduleId === scheduleId
        && (ownerSessionId === undefined || run.ownerSessionId === ownerSessionId))
    return runs.sort((a, b) => b.attemptedAt - a.attemptedAt)
  }

  /**
   * Create one durable schedule.
   * @param input - validated prompt, rule candidate, target, and creator.
   * @returns the stored record.
   * @throws {@link ScheduleRuleError} for an invalid rule or prompt.
   */
  async create(input: ScheduleCreateInput): Promise<ScheduleRecord> {
    const prompt = input.prompt.trim()
    if (prompt.length === 0) throw new ScheduleRuleError('prompt must not be empty')
    if (prompt.length > MAX_PROMPT_LENGTH) {
      throw new ScheduleRuleError(`prompt must be at most ${String(MAX_PROMPT_LENGTH)} characters`)
    }
    const createdAt = this.now()
    const { rule, due } = validateRule(input.rule, createdAt)
    const record: ScheduleRecord = {
      id: randomUUID(),
      prompt,
      rule,
      target: input.target,
      contextMode: input.contextMode,
      createdBy: input.createdBy,
      status: 'active',
      createdAt,
      promptRevision: 1,
      lastPromptEdit: {
        version: 1,
        prompt,
        editedBy: input.createdBy,
        editedAt: createdAt,
      },
      nextDue: due,
    }
    await this.commit(this.requireTable().put(record.id, record))
    this.rearmAfterMutation()
    return record
  }

  /**
   * Update editable fields of one record. A rule patch recomputes the next
   * due moment from now and re-arms the timer; resuming moves the next due
   * moment to the first occurrence after now and finishes a record with none
   * left; a finished record rejects rescheduling.
   * @param id - schedule identity.
   * @param update - prompt, status, and/or rule patch.
   * @param by - calling session allowed to edit; omitted for host authority.
   * @returns the updated record, or `undefined` when absent or not owned.
   */
  async update(id: string, update: ScheduleUpdate, by?: SessionId): Promise<ScheduleRecord | undefined> {
    return this.mutate(id, by, (record) => {
      const prompt = update.prompt === undefined ? record.prompt : update.prompt.trim()
      if (prompt.length === 0) throw new ScheduleRuleError('prompt must not be empty')
      if (prompt.length > MAX_PROMPT_LENGTH) {
        throw new ScheduleRuleError(`prompt must be at most ${String(MAX_PROMPT_LENGTH)} characters`)
      }
      if (update.rule !== undefined && record.status === 'done') {
        throw new ScheduleRuleError('a finished schedule cannot be rescheduled')
      }
      const now = this.now()
      const rescheduled = update.rule === undefined ? undefined : validateRule(update.rule, now)
      const resuming = (update.status ?? record.status) === 'active' && record.status !== 'active'
      const nextDue = rescheduled === undefined
        ? resuming ? resumedDue(record.rule, record.nextDue, now) : record.nextDue
        : rescheduled.due
      const promptChanged = prompt !== record.prompt
      const promptRevision = record.promptRevision ?? 1
      const { nextDue: _priorDue, ...rest } = record
      return {
        ...rest,
        prompt,
        rule: rescheduled?.rule ?? record.rule,
        status: resuming && nextDue === undefined ? 'done' : (update.status ?? record.status),
        ...(nextDue === undefined ? {} : { nextDue }),
        ...(promptChanged
          ? {
            promptRevision: promptRevision + 1,
            lastPromptEdit: {
              version: promptRevision + 1,
              prompt,
              editedBy: by === undefined ? record.createdBy : { kind: 'user', sessionId: by },
              editedAt: now,
            },
          }
          : {}),
      }
    })
  }

  /**
   * Remove one record.
   * @param id - schedule identity.
   * @param by - calling session allowed to delete; omitted for host authority.
   * @returns whether a record was removed.
   */
  async remove(id: string, by?: SessionId): Promise<boolean> {
    const current = this.records().find(record => record.id === id)
    if (current === undefined) return false
    if (by !== undefined && !this.owns(current, by)) return false
    await this.commit(this.requireTable().delete(id))
    this.rearmAfterMutation()
    return true
  }

  /** Read the whole table synchronously from the in-memory authoritative state. */
  private records(): ScheduleRecord[] {
    return [...this.requireTable().entries()].map(([, record]) => record)
  }

  private requireTable(): KvTable<string, ScheduleRecord> {
    // v8 ignore next 2 -- only reachable between construction and Service.init
    if (this.table === undefined) throw new Error('scheduler storage is not ready')
    return this.table
  }

  private requireRuns(): KvTable<string, ScheduleRun> {
    // v8 ignore next 2 -- only reachable between construction and Service.init
    if (this.runs === undefined) throw new Error('scheduler run storage is not ready')
    return this.runs
  }

  private owns(record: ScheduleRecord, sessionId: SessionId): boolean {
    return record.createdBy.sessionId === sessionId || record.jobSessionId === sessionId
  }

  /** Apply one guarded mutation under table semantics. */
  private async mutate(
    id: string,
    by: SessionId | undefined,
    apply: (record: ScheduleRecord) => ScheduleRecord,
  ): Promise<ScheduleRecord | undefined> {
    const table = this.requireTable()
    const current = this.records().find(record => record.id === id)
    if (current === undefined) return undefined
    if (by !== undefined && !this.owns(current, by)) return undefined
    const updated = apply(current)
    await this.commit(table.put(id, updated))
    this.rearmAfterMutation()
    return updated
  }

  /** Clear the pending timer, if any. */
  private disarm(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  /** Re-arm the timer for the earliest active due moment. */
  private rearm(): void {
    if (this.closed) return
    this.disarm()
    const due = this.records()
      .filter(record => record.status === 'active' && record.nextDue !== undefined)
      .map(record => record.nextDue)
      .filter((value): value is number => value !== undefined)
      .reduce<number | undefined>((a, b) => a === undefined || b < a ? b : a, undefined)
    if (due === undefined) return
    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(due - this.now(), 0))
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.fire()
    }, delay)
    this.timer.unref()
  }

  private rearmAfterMutation(): void {
    this.rearm()
  }

  /** Await one durable write, then announce it: the announcement follows the commit. */
  private async commit<T>(write: Promise<T>): Promise<T> {
    const result = await write
    this.announce()
    return result
  }

  /** Announce one committed write, containing a failing observer. */
  private announce(): void {
    try {
      this.ctx.emit('scheduler/change')
    } catch (error) {
      // Swallows synchronous observer exceptions only: emit dispatches
      // listeners inline and nothing else runs in the try. The write is
      // already committed, so the listener failure is logged rather than
      // rejecting the mutation that announced it.
      this.ctx.logger.warn(`scheduler/change listener failed: ${String(error)}`)
    }
  }

  /** Dispatch every due record once, then re-arm. */
  private async fire(): Promise<void> {
    /* v8 ignore next 1 -- teardown disarms the timer first; the guard only catches a callback already queued at dispose */
    if (this.closed) return
    const now = this.now()
    const due = this.records().filter(record => record.status === 'active'
      && record.nextDue !== undefined && record.nextDue <= now)
    for (const record of due) {
      void this.enqueue(record.id, () => this.dispatch(record))
    }
    await Promise.allSettled(due
      .map(record => this.chains.get(record.id))
      .filter((chain): chain is Promise<unknown> => chain !== undefined))
    this.rearm()
  }

  /** Serialize per-schedule work on one chain; the tracked tail never rejects. */
  private enqueue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const prior = this.chains.get(id) ?? Promise.resolve()
    const operation = prior.then(work)
    /* v8 ignore next 4 -- overlap between a retired tail and its successor is a benign race; the tracked tail never rejects */
    const retire = (): void => {
      if (this.chains.get(id) === retireChain) this.chains.delete(id)
    }
    /* v8 ignore next 1 -- the tracked tail's rejection arm mirrors its fulfillment arm */
    const retireChain = operation.then(() => undefined, () => undefined).then(retire, retire)
    this.chains.set(id, retireChain)
    return operation
  }

  /** Deliver one due schedule and advance its durable state. */
  private async dispatch(record: ScheduleRecord): Promise<void> {
    const now = this.now()
    // Re-read the durable record: a queued dispatch may carry a snapshot from
    // before an in-flight dispatch of the same slot advanced it, and that
    // already-served slot must not be delivered a second time.
    const fresh = this.records().find(candidate => candidate.id === record.id)
    if (fresh === undefined || fresh.status !== 'active'
      || fresh.nextDue === undefined || fresh.nextDue > now) return
    const planned = fresh.nextDue
    const due = latestMissedDue(fresh.rule, planned, now)
    if (this.targetArchived(fresh)) {
      // An archived target never receives delivery: the slot is skipped and
      // advances like a success, the plan stays active, and an unarchive
      // resumes delivery at the next due moment.
      await this.advance(fresh, { lastDue: due, lastRunAt: now, lastError: undefined })
      await this.recordRun(fresh, due, now, deliverySessionId(fresh), undefined, true)
      return
    }
    let target: DeliveryTarget | undefined
    let delivered: DispatchedSlot | undefined
    let failure: string | undefined
    try {
      target = await this.resolveTarget(record)
      if (record.contextMode === 'fresh') await this.resetTarget(target.agent)
      delivered = await this.deliver(target, fresh.id, planned)
      // The owner paused, deleted, or rescheduled the record while this
      // dispatch waited: that decision stands and no slot was served.
      if (delivered === undefined) return
      await this.advance(delivered.record, {
        lastDue: delivered.due,
        lastRunAt: delivered.at,
        lastError: undefined,
      })

    } catch (error: unknown) {
      failure = error instanceof Error ? error.message : String(error)
      await this.advance(record, {
        lastDue: due,
        lastRunAt: now,
        lastError: failure,
      })
    } finally {
      if (delivered !== undefined || failure !== undefined) {
        const fallbackTarget = record.target.kind === 'session'
          ? record.target.sessionId
          : record.jobSessionId ?? record.createdBy.sessionId
        const served = delivered ?? { record, due, at: now }
        await this.recordRun(served.record, served.due, served.at, target?.sessionId ?? fallbackTarget, failure)
      }
      if (target !== undefined && target.resumedHere) this.recycle(target.sessionId)
    }
  }

  private async recordRun(
    record: ScheduleRecord,
    dueAt: number,
    attemptedAt: number,
    targetSessionId: SessionId,
    error: string | undefined,
    skipped = false,
  ): Promise<void> {
    const id = randomUUID()
    await this.commit(this.requireRuns().put(id, {
      id,
      scheduleId: record.id,
      ownerSessionId: record.createdBy.sessionId,
      targetSessionId,
      dueAt,
      attemptedAt,
      ...(record.promptRevision === undefined ? {} : { promptRevision: record.promptRevision }),
      status: skipped ? 'skipped' : error === undefined ? 'succeeded' : 'failed',
      ...(error === undefined ? {} : { error }),
    }))
  }

  /** Advance durable dispatch state after one attempt. */
  private async advance(
    record: ScheduleRecord,
    outcome: { lastDue: number; lastRunAt: number; lastError: string | undefined },
  ): Promise<void> {
    const current = this.records().find(stored => stored.id === record.id)
    /* v8 ignore next 1 -- a record deleted mid-dispatch settles through its remover's write */
    if (current === undefined) return
    const nextDue = outcome.lastError !== undefined && (current.rule.kind === 'after' || current.rule.kind === 'at')
      ? this.now() + RETRY_DELAY_MS
      : subsequentDue(current.rule, outcome.lastDue)
    const status: ScheduleRecord['status'] = nextDue === undefined && outcome.lastError === undefined
      ? 'done'
      : current.status
    const { nextDue: _priorDue, lastError: _priorError, ...rest } = current
    void _priorDue
    void _priorError
    await this.commit(this.requireTable().put(record.id, {
      ...rest,
      status,
      lastDue: outcome.lastDue,
      lastRunAt: outcome.lastRunAt,
      ...(nextDue === undefined ? {} : { nextDue }),
      ...outcome.lastError === undefined ? {} : { lastError: outcome.lastError },
    }))
  }

  /** Whether the record's delivery target session is currently archived. */
  private targetArchived(record: ScheduleRecord): boolean {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return false
    return registry.archivedSessionIds.includes(deliverySessionId(record))
  }

  /** Resolve (and for job targets create) the delivery destination. */
  private async resolveTarget(record: ScheduleRecord): Promise<DeliveryTarget> {
    if (record.target.kind === 'job') {
      if (record.jobSessionId === undefined) {
        const agent = await this.createJobSession()
        const stored = this.records().find(current => current.id === record.id)
        /* v8 ignore next 2 -- a record deleted mid-creation settles through its remover's write */
        if (stored !== undefined) {
          await this.commit(this.requireTable().put(record.id, { ...stored, jobSessionId: agent.id }))
        }
        return { agent, sessionId: agent.id, resumedHere: false }
      }
      const wasLive = this.ctx.agents.get(record.jobSessionId) !== undefined
      const agent = await this.resolveAgent(record.jobSessionId)
      return { agent, sessionId: record.jobSessionId, resumedHere: !wasLive }
    }
    if (record.target.kind === 'session') {
      const sessionId = record.target.sessionId
      const wasLive = this.ctx.agents.get(sessionId) !== undefined
      const agent = await this.resolveAgent(sessionId)
      return { agent, sessionId, resumedHere: !wasLive }
    }
    const sessionId = record.createdBy.sessionId
    const wasLive = this.ctx.agents.get(sessionId) !== undefined
    const agent = await this.resolveAgent(sessionId)
    return { agent, sessionId, resumedHere: !wasLive }
  }

  /** Create the durable job session for one schedule on first fire. */
  private async createJobSession(): Promise<Agent> {
    const defaultModel = this.ctx.get('agentDefaultModel')
    const agentOptions = defaultModel?.currentSelection()
    if (agentOptions === undefined) {
      throw new Error('job sessions require a deployment default model')
    }
    const handle = await this.ctx.agents.create({
      sessionId: SessionId(randomUUID()),
      agentOptions,
    })
    return handle.agent
  }

  /** Resolve one ordinary session to a live agent, cold-resuming it when needed. */
  private async resolveAgent(sessionId: SessionId): Promise<Agent> {
    const live = this.ctx.agents.get(sessionId)
    if (live !== undefined) return live
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined) throw new Error(`session "${sessionId}" is attached without a live agent`)
    let resume = this.resumes.get(sessionId)
    if (resume !== undefined) return resume
    resume = (async () => {
      try {
        const persistence = this.ctx.get('sessionPersistence')
        // v8 ignore next 2 -- unconfigurable in unit harnesses; the Loader composition covers the configured path
        if (persistence === undefined) throw new Error('session persistence is not configured')
        const listed = (await persistence.list()).find(header => header.id === sessionId)
        if (listed === undefined) throw new Error(`target session "${sessionId}" was not found`)
        const inspected = await persistence.inspect(sessionId)
        const presets = this.ctx.get('agentPresets')
        const presetId = resolveSessionProfile({ header: inspected.meta, events: inspected.events })
        /* v8 ignore next 3 -- a recorded profile without the presets service is a composition error covered by session-delivery parity */
        if (presetId !== undefined && presets === undefined) {
          throw new Error('target session preset is unavailable')
        }
        const defaultModel = this.ctx.get('agentDefaultModel')
        const recordedSelection = foldRequestHeader(inspected.events)?.config
        const resumeSelection = recordedSelection ?? defaultModel?.currentSelection()
        if (resumeSelection === undefined) {
          throw new Error('target session has no recorded model and no deployment default is configured')
        }
        /* v8 ignore next 3 -- a recorded profile mounts through the same path session-delivery-local covers */
        const mountSetup = presets === undefined || presetId === undefined
          ? undefined
          : async (agentCtx: Context) => { await presets.mount(agentCtx, presetId) }
        const handle = await this.ctx.agents.resume({
          resumeSessionId: sessionId,
          agentOptions: resumeSelection,
          // v8 ignore next 17 -- the setup contract is covered by the real resume composition
          setup: async (agentCtx) => {
            const agent = agentCtx.agent
            if (agent === undefined) throw new Error('scheduler resume setup has no scoped agent')
            const selected: ModelSelectionRef = {
              get current() {
                const logged = agent.session.requestHeader()?.config
                if (logged === undefined) return defaultModel?.currentSelection() ?? resumeSelection
                return {
                  provider: logged.provider,
                  model: logged.model,
                  ...logged.reasoningEffort === undefined ? {} : { reasoningEffort: logged.reasoningEffort },
                }
              },
              assembled: undefined,
            }
            installModelSelection(agentCtx, selected)
            await mountSetup?.(agentCtx)
          },
        })
        return handle.agent
      } finally {
        this.resumes.delete(sessionId)
      }
    })()
    this.resumes.set(sessionId, resume)
    return resume
  }

  /** Reset the target surface for one fresh-context delivery. */
  private async resetTarget(agent: Agent): Promise<void> {
    const reset = this.ctx.get('contextReset')
    if (reset === undefined) throw new Error('context reset is not configured for scheduled fresh runs')
    await reset.resetNow(agent, AbortSignal.timeout(30_000))
  }

  /**
   * Deliver the prompt through the idle maintenance phase. The slot is claimed
   * where the prompt is enqueued: a record its owner paused, deleted, or
   * rescheduled while this dispatch waited for the idle phase delivers nothing,
   * and a wait that crossed further `every` boundaries delivers the latest
   * missed slot only.
   * @param target - resolved delivery destination.
   * @param scheduleId - identity of the due record.
   * @param planned - due slot this dispatch was queued for.
   * @returns the delivered slot, or `undefined` when the record no longer plans it.
   */
  private async deliver(
    target: DeliveryTarget,
    scheduleId: string,
    planned: number,
  ): Promise<DispatchedSlot | undefined> {
    const session: Session = target.agent.session
    const send = (): DispatchedSlot | undefined => {
      const current = this.records().find(candidate => candidate.id === scheduleId)
      if (current === undefined || current.status !== 'active' || current.nextDue !== planned) return undefined
      const at = this.now()
      const due = latestMissedDue(current.rule, planned, at)
      // The envelope carries the schedule's progress so the delivered prompt is
      // self-contained; lifecycle writes never touch the runtime context.
      const message = scheduledDeliveryMessage(current, due, at, subsequentDue(current.rule, due))
      session.append('schedule/dispatch', {
        scheduleId,
        dueAt: due,
        targetSessionId: session.id,
        turn: null,
      })
      target.agent.followup(message)
      return { record: current, due, at }
    }
    const claim = (): Promise<DispatchedSlot | undefined> => target.agent.runMaintenance(() => Promise.resolve(send()))
    let delivered: DispatchedSlot | undefined
    try {
      delivered = await claim()
    } catch {
      // The idle phase was claimed by a running activity: wait it out, then claim again.
      await waitForAgentIdle(target.agent)
      delivered = await claim()
    }
    if (delivered === undefined) return undefined
    await this.ctx.sessions.flush(session)
    return delivered
  }

  /** Close one cold-resumed session once it settles back to idle. */
  private recycle(sessionId: SessionId): void {
    const agent = this.ctx.agents.get(sessionId)
    // v8 ignore next 1 -- an already-recycled or externally owned target needs no second recycle
    if (agent === undefined) return
    /* v8 ignore next 3 -- a cancelled idle wait abandons recycling; the session recycles on its next dispatch */
    void agent.whenIdle().then(async () => {
      await this.ctx.agents.closeIfIdle(sessionId)
    }, () => undefined)
  }
}

export default SchedulerService
