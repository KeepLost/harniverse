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
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-context-reset'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace'
import { schedulerDomainSpec } from './spec.ts'
import { captureJob, createJob } from './job.ts'
import { runPage } from './history.ts'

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
  ScheduleRunPage,
  SchedulerRule,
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

/** Global human provenance has no associated chat or delivery destination. */
const globalCreator = SessionId('scheduler:global')

function scheduleName(value: string): string {
  const name = value.trim()
  if (name.length > 120) throw new ScheduleRuleError('name must be at most 120 characters')
  return name
}

/** One due slot delivered into its target session. */
interface DispatchedSlot {
  readonly record: ScheduleRecord
  readonly due: number
  readonly at: number
}

/** Only existing-session targets participate in archive admission and delivery-target listing. */
function deliverySessionId(record: ScheduleRecord): SessionId {
  if (record.target.kind === 'session') return record.target.sessionId
  return record.createdBy.sessionId
}

/**
 * Durable scheduled prompts over the central scheduler store. One instance
 * owns the timer, per-record dispatch chains, and cold-session recycling.
 */
export class SchedulerService extends TypertRemoteService {
  static inject = ['agents', 'sessions', 'storageDomain']

  private readonly ownerCtx: Context
  private readonly hostDirectory = process.cwd()
  private table: KvTable<string, ScheduleRecord> | undefined
  private runs: KvTable<string, ScheduleRun> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private readonly waiting = new Set<() => void>()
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
      const active = this.records().filter(record => record.status === 'active' && record.target.kind !== 'job'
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
      for (const stop of this.waiting) stop()
      this.disarm()
      await Promise.allSettled([...this.chains.values()])
      await domain.close()
    }, 'scheduler lifecycle')
    const now = this.now()
    for (const record of this.records()) {
      if (record.status !== 'active' || record.nextDue === undefined || record.nextDue >= now) continue
      const { nextDue: missed, ...rest } = record
      const nextDue = resumedDue(record.rule, missed, now)
      await this.table.put(record.id, nextDue === undefined ? { ...rest, status: 'done' } : { ...rest, nextDue })
    }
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
   * Preview up to three future occurrences without arming a timer.
   * @param rule - candidate in the same format used by create and update.
   * @returns epoch milliseconds in chronological order.
   */
  @Remote({ exportName: 'preview', requiredCapability: 'harniverse.observe' })
  preview(rule: SchedulerRule): number[] {
    const now = this.now()
    const validated = validateRule(rule, now)
    const result: number[] = []
    let due = resumedDue(validated.rule, validated.due, now)
    while (due !== undefined && result.length < 3) {
      result.push(due)
      due = subsequentDue(validated.rule, due)
    }
    return result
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
   * Records delivering into one existing session, whoever created them: a
   * `current` record created from the session and a `session` record naming
   * it. A `job` record has no target session before a run and never lists.
   * This is a view filter only; it consults no archive state and changes no
   * management authority.
   * @param sessionId - the viewed session's identity.
   * @returns the delivering subset, earliest due first.
   */
  listForDeliveryTarget(sessionId: SessionId): ScheduleRecord[] {
    return this.list().filter(record => record.target.kind !== 'job' && deliverySessionId(record) === sessionId)
  }

  /**
   * Remote-facing read of the schedules delivering into one session.
   * @param sessionId - the viewed session's identity.
   * @returns the delivering subset, earliest due first.
   */
  @Remote({ exportName: 'list', requiredCapability: 'harniverse.observe' })
  listDeliveringTo(sessionId: SessionId): ScheduleRecord[] {
    return this.listForDeliveryTarget(sessionId)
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
   * Create from the global management view with Host defaults.
   * @param input - job or explicitly named session.
   * @returns the stored schedule.
   */
  @Remote({ exportName: 'createGlobal', requiredCapability: 'harniverse.operate' })
  createGlobal(input: ScheduleCreateRemoteInput): Promise<ScheduleRecord> {
    if (input.target.kind === 'current') throw new ScheduleRuleError('current requires a creating session')
    return this.createOwned(globalCreator, input)
  }

  /**
   * Remote-facing edit attributed to the calling session.
   * @param sessionId - owning session identity.
   * @param id - schedule identity.
   * @param update - prompt and/or status patch.
   * @returns the updated record, or `undefined` when absent.
   */
  @Remote({ exportName: 'update', requiredCapability: 'harniverse.operate' })
  updateOwned(sessionId: SessionId, id: string, update: ScheduleUpdate): Promise<ScheduleRecord | undefined> {
    return this.update(id, update, sessionId)
  }

  /**
   * Remote-facing removal from a session.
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
   * `harniverse.operate` capability authorizes mutations. Prompt edits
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
   * Read one schedule's recent execution history through the scheduler Remote.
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
   * Read a page of durable attempts, newest first.
   * @param input - schedule id and optional exclusive position from the previous page.
   * @returns a bounded page with the next cursor if older runs exist.
   */
  @Remote({ exportName: 'runPage', requiredCapability: 'harniverse.observe' })
  runPage(input: { scheduleId: string; before?: string }): ScheduleRunPage {
    return runPage(this.requireRuns(), input.scheduleId, input.before)
  }

  /**
   * Read the newest page of delivery attempts.
   * @param scheduleId - schedule whose attempts are requested.
   * @param ownerSessionId - optional owner restriction for host-side reads.
   * @returns matching durable delivery attempts, newest first.
   */
  listRuns(scheduleId: string, ownerSessionId?: SessionId): ScheduleRun[] {
    return this.runPage({ scheduleId }).runs.filter(run => ownerSessionId === undefined || run.ownerSessionId === ownerSessionId)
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
    const target = input.target.kind === 'job'
      ? await captureJob(this.ctx, input.target, input.createdBy.sessionId === globalCreator ? undefined : input.createdBy.sessionId,
        this.hostDirectory)
      : input.target
    const record: ScheduleRecord = {
      id: randomUUID(),
      ...input.name === undefined ? {} : { name: scheduleName(input.name) },
      prompt,
      rule,
      target,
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
   * @param by - calling session used for edit attribution.
   * @returns the updated record, or `undefined` when absent.
   */
  async update(id: string, update: ScheduleUpdate, by?: SessionId): Promise<ScheduleRecord | undefined> {
    return this.mutate(id, (record) => {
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
        ...update.name === undefined ? {} : { name: scheduleName(update.name) },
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
   * @param _by - optional invoking session.
   * @returns whether a record was removed.
   */
  async remove(id: string, _by?: SessionId): Promise<boolean> {
    if (!await this.requireTable().delete(id)) return false
    this.announce()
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

  /** Apply one guarded mutation under table semantics. */
  private async mutate(
    id: string,
    apply: (record: ScheduleRecord) => ScheduleRecord,
  ): Promise<ScheduleRecord | undefined> {
    const table = this.requireTable()
    if (table.get(id) === undefined) return undefined
    const updated = await this.commit(table.update(id, apply))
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
      .filter(record => record.status === 'active' && record.nextDue !== undefined && !this.chains.has(record.id))
      .map(record => record.nextDue)
      .filter((value): value is number => value !== undefined)
      .reduce<number | undefined>((a, b) => a === undefined || b < a ? b : a, undefined)
    if (due === undefined) return
    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(due - this.now(), 0))
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.fire()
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
  private fire(): void {
    /* v8 ignore next 1 -- teardown disarms the timer first; the guard only catches a callback already queued at dispose */
    if (this.closed) return
    const now = this.now()
    const due = this.records().filter(record => record.status === 'active'
      && record.nextDue !== undefined && record.nextDue <= now && !this.chains.has(record.id))
    for (const record of due) {
      void this.enqueue(record.id, () => this.dispatch(record))
    }
    this.rearm()
  }

  /** Serialize per-schedule work on one chain; the tracked tail never rejects. */
  private enqueue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const prior = this.chains.get(id) ?? Promise.resolve()
    const operation = prior.then(work)
    const retire = (): void => {
      if (this.chains.get(id) === retireChain) {
        this.chains.delete(id)
        this.rearm()
      }
    }
    const retireChain = operation.then(retire, retire)
    this.chains.set(id, retireChain)
    return operation
  }

  /**
   * Deliver a manual run into its own fresh job session without advancing the plan.
   * @param id - existing job schedule.
   * @returns the committed delivery result.
   */
  @Remote({ exportName: 'runNow', requiredCapability: 'harniverse.operate' })
  runNow(id: string): Promise<ScheduleRun> {
    return this.enqueue(id, async () => {
      const record = this.requireTable().get(id)
      if (record?.target.kind !== 'job') throw new ScheduleRuleError('run now requires a job schedule')
      const run = await this.dispatch(record, true)
      if (run === undefined) throw new ScheduleRuleError('schedule removed before delivery')
      return run
    })
  }

  /** Re-read after queueing: earlier work may have consumed or replaced this slot. */
  private async dispatch(snapshot: ScheduleRecord, manual = false): Promise<ScheduleRun | undefined> {
    const now = this.now()
    const record = this.requireTable().get(snapshot.id)
    if (record === undefined || (!manual && (record.status !== 'active'
      || record.nextDue === undefined || record.nextDue > now))) return undefined
    const job = record.target.kind === 'job'
    const sessionId = job ? SessionId(randomUUID()) : deliverySessionId(record)
    const skipped = !job && this.ctx.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId) === true
    const planned = manual ? now : record.nextDue as number
    let slot: DispatchedSlot = { record, at: now, due: manual ? now : latestMissedDue(record.rule, planned, now) }
    let turn: number | undefined
    let failure: string | undefined
    if (!skipped) {
      const recycle = this.ctx.agents.get(sessionId) === undefined
      try {
        const agent = record.target.kind === 'job'
          ? await createJob(this.ctx, record.target, sessionId, this.hostDirectory)
          : await this.resolveAgent(sessionId)
        if (!job && record.contextMode === 'fresh') await this.resetTarget(agent)
        const delivered = await this.deliver(agent, record.id, planned, manual)
        if (delivered === undefined) return undefined
        slot = delivered.slot
        turn = delivered.turn
        await this.ctx.sessions.flush(agent.session)
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
      } finally {
        if (recycle) this.recycle(sessionId)
      }
    }
    if (!manual) await this.advance(slot, failure)
    const run: ScheduleRun = {
      id: randomUUID(),
      scheduleId: record.id,
      ownerSessionId: record.createdBy.sessionId,
      targetSessionId: sessionId,
      trigger: manual ? 'manual' : 'scheduled',
      ...turn === undefined ? {} : { turn },
      dueAt: slot.due,
      attemptedAt: slot.at,
      ...slot.record.promptRevision === undefined ? {} : { promptRevision: slot.record.promptRevision },
      status: skipped ? 'skipped' : failure === undefined ? 'succeeded' : 'failed',
      ...failure === undefined ? {} : { error: failure },
    }
    await this.commit(this.requireRuns().put(run.id, run))
    return run
  }

  /** Advance only the original slot, preserving concurrent edits and pauses. */
  private async advance({ record, due, at }: DispatchedSlot, failure?: string): Promise<void> {
    const table = this.requireTable()
    if (table.get(record.id) === undefined) return
    await this.commit(table.update(record.id, (current) => {
      if (current.nextDue !== record.nextDue) return current
      const nextDue = subsequentDue(current.rule, due)
      const { nextDue: _priorDue, lastError: _priorError, jobSessionId: _binding, ...rest } = current
      return {
        ...rest,
        status: nextDue === undefined ? 'done' : current.status,
        lastDue: due,
        lastRunAt: at,
        ...nextDue === undefined ? {} : { nextDue },
        ...failure === undefined ? {} : { lastError: failure },
      }
    }))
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
        const presets = this.ctx.get('agentPresets')
        const presetId = resolveSessionProfile({ header: listed })
        /* v8 ignore next 3 -- a recorded profile without the presets service is a composition error covered by session-delivery parity */
        if (presetId !== undefined && presets === undefined) {
          throw new Error('target session preset is unavailable')
        }
        const defaultModel = this.ctx.get('agentDefaultModel')
        const recordedSelection = (await persistence.readRequestHeader(sessionId))?.config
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

  /** Retry only transient failures before entering the maintenance callback. */
  private async deliver(agent: Agent, id: string, planned: number, manual: boolean): Promise<{
    slot: DispatchedSlot
    turn: number
  } | undefined> {
    const { session } = agent
    const started = Promise.withResolvers<number>()
    const shutdown = Promise.withResolvers<void>()
    this.waiting.add(shutdown.resolve)
    let dispose: (() => void) | undefined
    const claim = { entered: false }
    const send = (): DispatchedSlot | undefined => {
      claim.entered = true
      const current = this.requireTable().get(id)
      if (current === undefined || (!manual && (current.status !== 'active' || current.nextDue !== planned))) return undefined
      const at = this.now()
      const due = manual ? planned : latestMissedDue(current.rule, planned, at)
      const next = manual ? current.nextDue : subsequentDue(current.rule, due)
      const message = scheduledDeliveryMessage(current, due, at, next, manual)
      session.append('schedule/dispatch', { scheduleId: id, dueAt: due, targetSessionId: session.id, turn: null })
      let turn: number | undefined
      dispose = this.ownerCtx.on('session/event', (source, event) => {
        if (source !== session) return
        if (event.type === 'step/start') turn = event.data.turn
        if (event.type === 'user/message' && event.data.id === message.id && turn !== undefined) started.resolve(turn)
      })
      agent.followup(message)
      return { record: current, due, at }
    }
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          const slot = await agent.runMaintenance(() => Promise.resolve(send()))
          if (slot === undefined) return undefined
          const turn = await Promise.race([started.promise, agent.whenIdle(), shutdown.promise])
          if (turn === undefined) throw new Error('scheduled message did not enter a step')
          return { slot, turn }
        } catch (error) {
          if (claim.entered || attempt >= 3) throw error
          if (agent.status !== 'running' && !/already has active work|busy/i.test(String(error))) throw error
          await Promise.race([agent.whenIdle(), shutdown.promise])
          if (this.closed) throw error
        }
      }
    } finally {
      this.waiting.delete(shutdown.resolve)
      dispose?.()
    }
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
