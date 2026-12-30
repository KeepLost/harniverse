import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SchedulerService, { ScheduleRuleError, type ScheduleRecord, type ScheduleRun } from '../src/index.ts'

/**
 * Await one delivery-path assertion. Dispatch crosses durability barriers and
 * an optional fresh-context reset before a followup lands, which outruns the
 * default one-second budget on loaded Windows and macOS runners.
 */
function waitForDelivery(assertion: () => void | Promise<void>): Promise<void> {
  return vi.waitFor(assertion, { timeout: 10_000, interval: 25 })
}

interface AgentScript {
  readonly session: Session
  followups: UserMessage[]
  maintenance?: { busyOnce?: boolean }
  runMaintenanceError?: Error
  rejectInput?: boolean
  running?: boolean
  /** Idle gate: `whenIdle` resolves only after this promise does. */
  idle?: Promise<void>
  /** Maintenance claims attempted so far. */
  claims?: number
  /** Maintenance jobs executed so far. */
  jobs?: number
}

/** Minimal live-agent stub over a real session. */
function fakeAgent(script: AgentScript, detachedHost?: Context): Agent {
  const signal = new AbortController().signal
  let busy = script.maintenance?.busyOnce === true
  const agent = {
    id: script.session.id,
    session: script.session,
    options: {},
    status: script.running === true ? 'running' : 'idle',
    whenIdle: async (): Promise<void> => {
      await script.idle
      ;(agent as unknown as { status: string }).status = 'idle'
    },
    followup: (message: UserMessage) => {
      script.followups.push(message)
      if (script.rejectInput) return
      const step = script.session.append('step/start', { turn: script.followups.length, step: 1 })
      const input = script.session.append('user/message', message, { surfaceOp: 'append' })
      if (detachedHost !== undefined) {
        detachedHost.emit('session/event', script.session, step)
        detachedHost.emit('session/event', script.session, input)
      }
    },
    runMaintenance: <T>(task: (agentSignal: AbortSignal) => Promise<T>): Promise<T> => {
      script.claims = (script.claims ?? 0) + 1
      if (script.runMaintenanceError !== undefined) throw script.runMaintenanceError
      if (busy) {
        busy = false
        throw new Error('agent already has active work')
      }
      script.jobs = (script.jobs ?? 0) + 1
      return task(signal)
    },
  }
  return agent as unknown as Agent
}

interface AgentsStubState {
  live: Map<string, Agent>
  created: unknown[]
  resumed: unknown[]
  closed: string[]
  createAgent?: (sessionId: SessionId) => Agent
}

/** The agents-service surface the scheduler consumes, as an observable stub. */
function agentsStub(state: AgentsStubState): unknown {
  return {
    get: (id: string) => state.live.get(id),
    roots: () => [...state.live.values()],
    list: () => [...state.live.values()],
    isOwnedBy: () => false,
    create: async (options: unknown) => {
      state.created.push(options)
      const sessionId = (options as { sessionId: SessionId }).sessionId
      if (state.createAgent === undefined) throw new Error('test stub: no createAgent factory')
      const agent = state.createAgent(sessionId)
      return { agent, dispose: async () => state.closed.push(sessionId) }
    },
    resume: async (options: unknown) => {
      state.resumed.push(options)
      const sessionId = (options as { resumeSessionId: SessionId }).resumeSessionId
      const agent = state.live.get(sessionId)
        ?? (state.createAgent === undefined ? undefined : state.createAgent(sessionId))
      if (agent === undefined) throw new Error('test stub: expected a pre-seeded resume agent')
      const setup = (options as { setup?: (agentCtx: { agent: Agent }) => Promise<void> }).setup
      if (setup !== undefined) {
        try {
          await setup({ agent })
        } catch {
          // The stub agentCtx lacks the real model-selection surface; exercising
          // the setup body is enough for coverage.
        }
      }
      return { agent, dispose: async () => state.closed.push(sessionId) }
    },
    closeIfIdle: async (id: string) => {
      state.closed.push(id)
      state.live.delete(id)
      return 'closed'
    },
  }
}

interface Harness {
  readonly ctx: Context
  readonly service: SchedulerService
  readonly agentsState: AgentsStubState
  readonly scripts: Map<SessionId, AgentScript>
  readonly contextsRecorder: { name: string; text: (context: { agent?: Agent }) => string }[]
  readonly resetCalls: { agent: Agent; signal: AbortSignal }[]
  readonly provideReset: () => void
  readonly persistenceCalls: { listed: boolean; inspected: string[] }
}

async function harness(prepare?: (ctx: Context) => void): Promise<{ test: Harness; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-scheduler-'))
  const ctx = new Context()
  prepare?.(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root })
  await ctx.plugin(StorageDomain, { backend: 'json' })

  const scripts = new Map<SessionId, AgentScript>()
  const agentsState: AgentsStubState = { live: new Map(), created: [], resumed: [], closed: [] }
  ctx.provide('agents', agentsStub(agentsState) as never)
  const contextsRecorder: Harness['contextsRecorder'] = []
  ctx.provide('systemPrompt', {
    context: (entry: { name: string; text: (context: { agent?: Agent }) => string }) => {
      contextsRecorder.push(entry)
      return () => undefined
    },
  } as never)
  const resetCalls: Harness['resetCalls'] = []
  const provideReset = (): void => {
    ctx.provide('contextReset', {
      resetNow: async (agent: Agent, signal: AbortSignal) => {
        resetCalls.push({ agent, signal })
        return null
      },
    } as never)
  }
  const persistenceCalls = { listed: false, inspected: [] as string[] }
  ctx.provide('sessionPersistence', {
    list: async () => {
      persistenceCalls.listed = true
      return [...scripts.keys()].map(id => ({ id }))
    },
    readRequestHeader: async (id: string) => {
      persistenceCalls.inspected.push(id)
      return undefined
    },
  } as never)

  await ctx.plugin(SchedulerService)
  const service = ctx.scheduler
  if (service === undefined) throw new Error('scheduler service did not start')
  const test: Harness = {
    ctx,
    service,
    agentsState,
    scripts,
    contextsRecorder,
    resetCalls,
    provideReset,
    persistenceCalls,
  }
  return {
    test,
    cleanup: async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** Register one live agent script and expose its session. */
function seedAgent(test: Harness, name: string, script: AgentScript): void {
  test.scripts.set(script.session.id, script)
  test.agentsState.live.set(script.session.id, fakeAgent(script))
  void name
}

/** A live session with one scripted agent. */
function liveScript(test: Harness, name: string): AgentScript {
  const session = test.ctx.sessions.create(SessionId(name))
  const script: AgentScript = { session, followups: [] }
  seedAgent(test, name, script)
  return script
}

/** Await one timer-driven dispatch settling. */
async function settled(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}

afterEach(async () => {
  vi.useRealTimers()
})

describe('scheduler storage and ownership', () => {
  it('previews without writes, validates names and restricts manual runs to job targets', async () => {
    const { test: { service }, cleanup } = await harness()
    try {
      const rule = { kind: 'every', intervalMs: 300_000, anchor: new Date(Date.now() + 60_000).toISOString() } as const
      expect(service.systemTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
      expect(service.preview(rule)).toEqual([0, 1, 2].map(i => Date.parse(rule.anchor) + i * rule.intervalMs))
      expect(service.preview({ kind: 'after', delayMs: 100 })).toHaveLength(1)
      expect(service.list()).toEqual([])
      const input = { name: ' report ', rule, prompt: 'hi', contextMode: 'fresh', target: { kind: 'current' } } as const
      expect(() => service.createGlobal(input)).toThrow(/creating session/)
      const current = await service.createOwned(SessionId('original'), input)
      const named = await service.createGlobal({ ...input, target: { kind: 'session', sessionId: SessionId('existing') } })
      expect(named.name).toBe('report')
      await expect(service.updateAny(named.id, { name: 'x'.repeat(121) })).rejects.toThrow(/120/)
      expect(await service.updateAny(named.id, { name: 'another' })).toMatchObject({ name: 'another' })
      for (const row of [current, named]) {
        await Promise.all([service.runNow(row.id), service.runNow(row.id)].map(async (run) => {
          await expect(run).rejects.toThrow(/job/)
        }))
      }
    } finally {
      await cleanup()
    }
  })

  it('records refusal before the first step without resending an accepted followup', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const script = liveScript(test, 'declined')
      script.rejectInput = true
      const record = await test.service.createOwned(script.session.id, {
        prompt: 'decline', target: { kind: 'current' }, contextMode: 'continue', rule: { kind: 'after', delayMs: 100 },
      })
      await vi.advanceTimersByTimeAsync(100)
      await waitForDelivery(() => { expect(test.service.listRuns(record.id)).toMatchObject([
        { status: 'failed', trigger: 'scheduled', error: 'scheduled message did not enter a step' },
      ]) })
      expect(script.followups).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  it('segments a thirty-day delay without early wake loops or early delivery', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const script = liveScript(test, 'long-wait')
      const start = Date.now()
      const delayMs = 30 * 86_400_000
      await test.service.create({ prompt: 'later', rule: { kind: 'after', delayMs }, target: { kind: 'current' },
        contextMode: 'continue', createdBy: { kind: 'user', sessionId: script.session.id } })
      await vi.advanceTimersToNextTimerAsync()
      expect(Date.now() - start).toBe(2_147_483_647)
      expect(script.followups).toHaveLength(0)
      await vi.advanceTimersToNextTimerAsync()
      expect(Date.now() - start).toBe(delayMs)
      await waitForDelivery(() => { expect(script.followups).toHaveLength(1) })
    } finally {
      await cleanup()
    }
  })
  it('delivers a weekly occurrence, reports its zone, and advances after a failed delivery', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers({ now: Date.parse('2027-01-04T00:59:59Z') })
    try {
      const script = liveScript(test, 'weekly-owner')
      const record = await test.service.create({ prompt: 'digest', target: { kind: 'current' }, contextMode: 'continue',
        rule: { kind: 'weekly', weekdays: [1, 3], time: '09:00', timeZone: 'Asia/Shanghai' },
        createdBy: { kind: 'user', sessionId: script.session.id } })
      await vi.advanceTimersByTimeAsync(1000)
      await waitForDelivery(() => { expect(test.service.listRuns(record.id)[0]?.status).toBe('succeeded') })
      expect((script.followups[0]?.content[0] as { text: string }).text).toContain('ISO weekdays 1,3 at 09:00 Asia/Shanghai')
      expect(test.service.list()[0]?.nextDue).toBe(Date.parse('2027-01-06T01:00Z'))
      script.runMaintenanceError = new Error('busy')
      await vi.advanceTimersByTimeAsync(2 * 86_400_000)
      await waitForDelivery(() => { expect(test.service.listRuns(record.id)[0]?.status).toBe('failed') })
      expect(test.service.list()[0]?.nextDue).toBe(Date.parse('2027-01-11T01:00Z'))
    } finally {
      await cleanup()
    }
  })

  it('registers no runtime context on boot', async () => {
    // The delivery envelope owns schedule facts; lifecycle writes must not
    // perturb the runtime-context snapshot.
    const { test, cleanup } = await harness()
    try {
      expect(test.contextsRecorder).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('creates, lists, and scopes records by owning session', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const script = liveScript(test, 'owner')
      const record = await test.service.create({
        prompt: 'standup summary',
        rule: { kind: 'after', delayMs: 60_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      expect(record.status).toBe('active')
      expect(record.nextDue).toBe(record.createdAt + 60_000)
      const all = test.service.list()
      expect(all.map(row => row.id)).toEqual([record.id])
      const mine = test.service.listForDeliveryTarget(script.session.id)
      expect(mine).toHaveLength(1)
      const other = test.service.listForDeliveryTarget(SessionId('someone-else'))
      expect(other).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('rejects invalid prompts and rules with stable reasons', async () => {
    const { test, cleanup } = await harness()
    try {
      const script = liveScript(test, 'validation')
      await expect(test.service.create({
        prompt: '   ',
        rule: { kind: 'after', delayMs: 60_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })).rejects.toThrow('prompt must not be empty')
      await expect(test.service.create({
        prompt: 'x'.repeat(8_001),
        rule: { kind: 'after', delayMs: 60_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })).rejects.toThrow(ScheduleRuleError)
      await expect(test.service.create({
        prompt: 'ok',
        rule: { kind: 'every', intervalMs: 1, anchor: new Date().toISOString() },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })).rejects.toThrow('at least 5 minutes')
    } finally {
      await cleanup()
    }
  })

  it('allows cross-session edits and removal', async () => {
    const { test, cleanup } = await harness()
    try {
      const script = liveScript(test, 'edit-owner')
      const record = await test.service.create({
        prompt: 'first',
        rule: { kind: 'after', delayMs: 60_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: script.session.id },
      })
      const table = (test.service as unknown as {
        table: { put: (id: string, value: Record<string, unknown>) => Promise<void> }
      }).table
      const legacy = { ...record } as unknown as Record<string, unknown>
      delete legacy.promptRevision
      delete legacy.lastPromptEdit
      await table.put(record.id, legacy)
      const edited = await test.service.update(record.id, { prompt: 'second', status: 'paused' }, script.session.id)
      expect(edited).toMatchObject({
        prompt: 'second',
        status: 'paused',
        promptRevision: 2,
        lastPromptEdit: {
          version: 2,
          prompt: 'second',
          editedBy: { kind: 'user', sessionId: script.session.id },
        },
      })
      expect(await test.service.update(record.id, { prompt: 'third' }, SessionId('stranger')))
        .toMatchObject({ prompt: 'third', promptRevision: 3 })
      expect(await test.service.remove(record.id, SessionId('stranger'))).toBe(true)
      expect(test.service.list()).toEqual([])
      expect(await test.service.remove(record.id)).toBe(false)
    } finally {
      await cleanup()
    }
  })
})

describe('scheduler dispatch', () => {
  it('rechecks the deadline when the clock moves backwards after the timer callback', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers({ now: 0 })
    try {
      const script = liveScript(test, 'rewind')
      await test.service.createOwned(script.session.id, {
        prompt: 'wait', rule: { kind: 'after', delayMs: 1000 }, target: { kind: 'current' }, contextMode: 'continue',
      })
      vi.advanceTimersByTime(1000)
      vi.setSystemTime(0)
      await settled()
      expect(script.claims).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1000)
      expect(script.followups).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  it('envelopes a recurring delivery with its next run', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const script = liveScript(test, 'every-envelope')
      await test.service.create({
        prompt: 'heartbeat',
        rule: { kind: 'every', intervalMs: 300_000, anchor: new Date(0).toISOString() },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      // The epoch anchor itself is the first due moment: the scheduler fires
      // immediately and the envelope names the next interval boundary.
      await vi.advanceTimersByTimeAsync(0)
      await waitForDelivery(() => {
        expect(script.followups).toHaveLength(1)
      })
      const delivered = script.followups[0]!
      const deliveredText = (delivered.content[0] as { text: string }).text
      expect(deliveredText).toMatch(/^Scheduled task .+ fired \(rule: every 300000ms from .+\)\./)
      expect(deliveredText).toContain('the next run is due 1970-01-01T00:05:00.000Z')
      expect(deliveredText.endsWith('\n\nheartbeat')).toBe(true)
      expect(delivered.source).toMatchObject({
        scheduleId: (delivered.source as unknown as { scheduleId: string }).scheduleId,
        rule: { kind: 'every', intervalMs: 300_000 },
        dueAt: 0,
        firedAt: 0,
        nextDue: 300_000,
      })
    } finally {
      await cleanup()
    }
  })

  it('does not re-deliver a slot captured by a stale fire snapshot', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const script = liveScript(test, 'stale-snapshot')
      await test.service.create({
        prompt: 'once is enough',
        rule: { kind: 'every', intervalMs: 300_000, anchor: new Date(0).toISOString() },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      // Two fire passes start before either dispatch advances the record: the
      // queued snapshot of the second pass must not re-deliver the served slot.
      const fire = (): void => { (test.service as unknown as { fire: () => void }).fire() }
      fire()
      fire()
      await waitForDelivery(() => {
        expect(script.followups).toHaveLength(1)
      })
      fire()
      fire()
      await vi.advanceTimersByTimeAsync(0)
      expect(script.followups).toHaveLength(1)
      const dispatches = script.session.events.filter(event => event.type === 'schedule/dispatch')
      expect(dispatches).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  it('delivers a due prompt through the idle maintenance phase', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const script = liveScript(test, 'hot')
      const flush = vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      const record = await test.service.create({
        prompt: 'time to report',
        rule: { kind: 'after', delayMs: 60_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      await vi.advanceTimersByTimeAsync(60_000)
      await waitForDelivery(() => {
        expect(script.followups).toHaveLength(1)
      })
      // The delivery carries a progress envelope around the verbatim prompt.
      const delivered = script.followups[0]!
      const deliveredText = (delivered.content[0] as { text: string }).text
      expect(deliveredText).toContain('time to report')
      expect(deliveredText).toMatch(/^Scheduled task .+ fired \(rule: once, 60000ms after creation\)\./)
      expect(deliveredText).toContain('no further runs are scheduled')
      expect(deliveredText).toContain('Use schedule_list to review or schedule_delete to cancel.')
      expect(delivered.source).toMatchObject({
        kind: 'plugin',
        plugin: 'schedule',
        scheduleId: record.id,
        rule: { kind: 'after', delayMs: 60_000 },
        dueAt: 60_000,
        firedAt: 60_000,
      })
      const dispatch = script.session.events.find(event => event.type === 'schedule/dispatch')
      expect(dispatch).toBeDefined()
      expect(flush).toHaveBeenCalled()
      await waitForDelivery(async () => {
        const after = test.service.list().find(row => row.id === record.id)
        expect(after?.status).toBe('done')
        expect(after?.lastRunAt).toBeTypeOf('number')
        expect(after?.nextDue).toBeUndefined()
        expect(test.service.listRuns(record.id, script.session.id)).toMatchObject([{
          scheduleId: record.id,
          ownerSessionId: script.session.id,
          targetSessionId: script.session.id,
          status: 'succeeded',
          promptRevision: 1,
        }])
      })
      expect(test.service.listRunsOwned(script.session.id, record.id)).toHaveLength(1)
      expect(test.service.listRuns(record.id)).toHaveLength(1)
      await test.service.create({
        prompt: 'still pending',
        rule: { kind: 'after', delayMs: 60_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      expect((test.service.list()).map(row => row.status)).toEqual(['active', 'done'])
    } finally {
      await cleanup()
    }
  })

  it('resets the context before a fresh delivery', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      test.provideReset()
      const script = liveScript(test, 'fresh')
      vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      await test.service.create({
        prompt: 'fresh run',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'fresh',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      await vi.advanceTimersByTimeAsync(30_000)
      await waitForDelivery(() => {
        expect(test.resetCalls).toHaveLength(1)
        expect(script.followups).toHaveLength(1)
      })
    } finally {
      await cleanup()
    }
  })

  it('finishes a one-shot immediately if its required reset service is missing', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const script = liveScript(test, 'fresh-missing')
      const record = await test.service.create({
        prompt: 'needs reset',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'fresh',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      await vi.advanceTimersByTimeAsync(30_000)
      await waitForDelivery(async () => {
        const after = (test.service.list()).find(row => row.id === record.id)
        expect(after?.lastError).toContain('context reset')
        expect(after?.status).toBe('done')
        expect(after?.nextDue).toBeUndefined()
      })
    } finally {
      await cleanup()
    }
  })

  it('creates independent sessions for every scheduled and manual job without shifting the plan', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      test.provideReset()
      test.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test' }) } as never)
      const owner = liveScript(test, 'job-owner')
      const jobScripts: AgentScript[] = []
      test.agentsState.createAgent = (sessionId: SessionId) => {
        const session = test.ctx.sessions.create(sessionId)
        const script: AgentScript = { session, followups: [] }
        jobScripts.push(script)
        const agent = fakeAgent(script)
        test.agentsState.live.set(sessionId, agent)
        return agent
      }
      vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      const record = await test.service.create({
        prompt: 'nightly build',
        rule: { kind: 'every', intervalMs: 300_000, anchor: new Date(Date.now() + 300_000).toISOString() },
        target: { kind: 'job' },
        contextMode: 'fresh',
        createdBy: { kind: 'model', sessionId: owner.session.id },
      })
      await vi.advanceTimersByTimeAsync(300_000)
      await waitForDelivery(() => {
        expect(test.agentsState.created).toHaveLength(1)
      })
      expect(jobScripts).toHaveLength(1)
      await waitForDelivery(() => {
        expect(jobScripts[0]!.followups).toHaveLength(1)
      })
      expect(test.resetCalls).toHaveLength(0)
      await waitForDelivery(async () => {
        const stored = (test.service.list()).find(row => row.id === record.id)
        expect(stored?.jobSessionId).toBeUndefined()
        expect(stored?.nextDue).toBe(stored!.lastDue! + 300_000)
      })
      await vi.advanceTimersByTimeAsync(300_000)
      await waitForDelivery(() => {
        expect(jobScripts[1]?.followups).toHaveLength(1)
      })
      expect(test.agentsState.created).toHaveLength(2)
      await waitForDelivery(() => {
        expect(test.service.listRuns(record.id, owner.session.id)).toHaveLength(2)
      })
      const plan = test.service.list()[0]
      const manual = await test.service.runNow(record.id)
      expect(manual).toMatchObject({ trigger: 'manual', turn: 1, status: 'succeeded', targetSessionId: jobScripts[2]?.session.id })
      expect(test.service.list()[0]).toEqual(plan)
      expect(new Set(test.service.runPage({ scheduleId: record.id }).runs.map(run => run.targetSessionId)).size).toBe(3)
      expect(test.service.listRuns('missing')).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('cold-resumes a persisted session, delivers, and recycles it when idle', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const coldSession = Session.create(SessionId('cold-target'))
      const coldScript: AgentScript = { session: coldSession, followups: [] }
      const coldAgent = fakeAgent(coldScript, test.ctx)
      test.agentsState.resumed.length = 0
      test.agentsState.live.clear()
      test.agentsState.createAgent = (sessionId: SessionId) => {
        test.agentsState.live.set(sessionId, coldAgent)
        return coldAgent
      }
      test.scripts.set(coldSession.id, coldScript)
      test.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test' }) } as never)
      vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      await test.service.create({
        prompt: 'cold wake',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: coldSession.id },
      })
      await vi.advanceTimersByTimeAsync(30_000)
      await waitForDelivery(() => {
        expect(test.persistenceCalls.listed).toBe(true)
        expect(test.persistenceCalls.inspected).toEqual([coldSession.id])
        expect(test.agentsState.resumed).toHaveLength(1)
        expect(coldScript.followups).toHaveLength(1)
      })
      await waitForDelivery(() => {
        expect(test.agentsState.closed).toEqual([coldSession.id])
      })
    } finally {
      await cleanup()
    }
  })

  it('waits out one busy maintenance claim and delivers on the retry', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const session = test.ctx.sessions.create(SessionId('busy-once'))
      const script: AgentScript = { session, followups: [], maintenance: { busyOnce: true }, running: true }
      seedAgent(test, 'busy-once', script)
      vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      await test.service.create({
        prompt: 'after the turn',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: session.id },
      })
      await vi.advanceTimersByTimeAsync(30_000)
      await waitForDelivery(() => {
        expect(script.followups).toHaveLength(1)
      })
    } finally {
      await cleanup()
    }
  })

  it('resumes a paused recurrence at its first future occurrence without catching up', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const owner = liveScript(test, 'resume-owner')
      const anchor = Date.now() + 60_000
      const record = await test.service.create({
        prompt: 'hold then resume',
        rule: { kind: 'every', intervalMs: 300_000, anchor: new Date(anchor).toISOString() },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: owner.session.id },
      })
      await test.service.update(record.id, { status: 'paused' }, owner.session.id)
      await vi.advanceTimersByTimeAsync(12 * 60_000)
      await settled()
      expect(owner.followups).toHaveLength(0)

      const resumed = await test.service.update(record.id, { status: 'active' }, owner.session.id)
      expect(resumed).toMatchObject({ status: 'active', nextDue: anchor + 15 * 60_000 })
      await settled()
      expect(owner.followups).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(3 * 60_000)
      await settled()
      expect(owner.followups).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(60_000)
      await waitForDelivery(() => {
        expect(owner.followups).toHaveLength(1)
        expect(test.service.list()).toMatchObject([
          { id: record.id, lastDue: anchor + 15 * 60_000, nextDue: anchor + 20 * 60_000 },
        ])
      })
    } finally {
      await cleanup()
    }
  })

  it('resumes a paused one-shot ahead of its due moment and finishes one whose time passed', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const owner = liveScript(test, 'resume-once')
      const create = (prompt: string) => test.service.create({
        prompt,
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: owner.session.id },
      })
      const ahead = await create('still ahead')
      const missed = await create('already missed')
      await test.service.update(ahead.id, { status: 'paused' }, owner.session.id)
      await test.service.update(missed.id, { status: 'paused' }, owner.session.id)

      await vi.advanceTimersByTimeAsync(10_000)
      const resumed = await test.service.update(ahead.id, { status: 'active' }, owner.session.id)
      expect(resumed).toMatchObject({ status: 'active', nextDue: ahead.createdAt + 30_000 })

      await vi.advanceTimersByTimeAsync(60_000)
      const finished = await test.service.update(missed.id, { status: 'active' }, owner.session.id)
      expect(finished).toMatchObject({ id: missed.id, status: 'done' })
      expect(finished?.nextDue).toBeUndefined()
      expect(test.service.listRuns(missed.id)).toEqual([])
      await waitForDelivery(() => {
        expect(owner.followups).toHaveLength(1)
      })
      await vi.advanceTimersByTimeAsync(120_000)
      expect(owner.followups).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  it('keeps a finished schedule finished when asked to resume', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const owner = liveScript(test, 'resume-done')
      const record = await test.service.create({
        prompt: 'run once',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: owner.session.id },
      })
      await vi.advanceTimersByTimeAsync(30_000)
      await waitForDelivery(() => {
        expect(owner.followups).toHaveLength(1)
        expect(test.service.list()).toMatchObject([{ id: record.id, status: 'done' }])
      })

      const resumed = await test.service.update(record.id, { status: 'active' }, owner.session.id)
      expect(resumed).toMatchObject({ id: record.id, status: 'done' })
      expect(resumed?.nextDue).toBeUndefined()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(owner.followups).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  it('never fires a paused record and skips an overdue recurrence to its latest slot', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const paused = liveScript(test, 'paused-owner')
      const record = await test.service.create({
        prompt: 'on hold',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: paused.session.id },
      })
      await test.service.update(record.id, { status: 'paused' }, paused.session.id)
      await vi.advanceTimersByTimeAsync(120_000)
      await settled()
      expect(paused.followups).toHaveLength(0)

      const overdue = liveScript(test, 'overdue-owner')
      const start = Date.now()
      const overdueRecord = await test.service.create({
        prompt: 'catch up',
        rule: {
          kind: 'every',
          intervalMs: 300_000,
          anchor: new Date(start - 650_000).toISOString(),
        },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: overdue.session.id },
      })
      await waitForDelivery(async () => {
        expect(overdue.followups).toHaveLength(1)
        const stored = (test.service.list()).find(row => row.id === overdueRecord.id)
        expect(stored?.lastDue).toBe(start - 650_000 + 600_000)
      })
    } finally {
      await cleanup()
    }
  })
})

describe('scheduler dispatch while its record changes', () => {
  it('fires other deadlines while an earlier destination is still busy', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    const { script, release } = waitingAgent(test, 'slow')
    try {
      const other = liveScript(test, 'fast')
      const common = { prompt: 'check', target: { kind: 'current' }, contextMode: 'continue' } as const
      await test.service.createOwned(script.session.id, { ...common, rule: { kind: 'after', delayMs: 30_000 } })
      await test.service.createOwned(other.session.id, { ...common, rule: { kind: 'after', delayMs: 60_000 } })
      await refusedClaim(script)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(other.followups).toHaveLength(1)
      expect(script.followups).toHaveLength(0)
    } finally {
      release()
      await cleanup()
    }
  })

  it('keeps a replacement plan or deletion made as the accepted message is flushed', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const script = liveScript(test, 'concurrent')
      const unrelated = liveScript(test, 'elsewhere')
      const rule = { kind: 'after', delayMs: 300_000 } as const
      for (const edit of ['replace', 'delete']) {
        const row = await test.service.createOwned(script.session.id, {
          prompt: edit, target: { kind: 'current' }, contextMode: 'continue', rule: { kind: 'after', delayMs: 100 },
        })
        vi.spyOn(test.ctx.sessions, 'flush').mockImplementationOnce(async () => {
          if (edit === 'replace') await test.service.updateAny(row.id, { rule })
          else await test.service.removeAny(row.id)
          return true
        })
        await vi.advanceTimersByTimeAsync(100)
        await waitForDelivery(() => { expect(test.service.listRuns(row.id)[0]?.status).toBe('succeeded') })
      }
      expect(test.service.list()).toMatchObject([{ prompt: 'replace', status: 'active', rule }])
      expect(unrelated.followups).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('uses Host defaults and describes both expression formats in a manual delivery', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers({ now: Date.parse('2027-01-01T00:00:00Z') })
    try {
      test.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test' }) } as never)
      const other = liveScript(test, 'unrelated')
      test.agentsState.createAgent = (id) => {
        const script = liveScript(test, id)
        const agent = test.agentsState.live.get(id)!
        const send = agent.followup.bind(agent)
        vi.spyOn(agent, 'followup').mockImplementation((message) => {
          other.session.append('step/start', { turn: 12, step: 1 })
          send(message)
        })
        return test.agentsState.live.get(script.session.id)!
      }
      for (const rule of [
        { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' },
        { kind: 'rrule', expression: 'FREQ=DAILY', start: '2027-01-02T09:00:00Z', timeZone: 'UTC' },
      ] as const) {
        const job = await test.service.createGlobal({ prompt: 'digest', rule, target: { kind: 'job' }, contextMode: 'fresh' })
        const run = await test.service.runNow(job.id)
        expect(run.turn).toBe(1)
        const block = test.scripts.get(run.targetSessionId)?.followups[0]?.content[0]
        expect(block?.type === 'text' && block.text).toContain(rule.expression)
      }
    } finally {
      await cleanup()
    }
  })

  it('cancels manual delivery when the job is deleted during creation', async () => {
    const { test, cleanup } = await harness()
    try {
      test.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test' }) } as never)
      const job = await test.service.createGlobal({ prompt: 'gone', target: { kind: 'job' },
        contextMode: 'continue', rule: { kind: 'after', delayMs: 30_000 } })
      const { script, release } = waitingAgent(test, 'removed')
      test.agentsState.createAgent = () => test.agentsState.live.get(script.session.id)!
      const pending = test.service.runNow(job.id)
      await waitForDelivery(() => { expect(script.claims).toBe(1) })
      await test.service.removeAny(job.id)
      release()
      await expect(pending).rejects.toThrow(/removed/)
      expect(script.followups).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('disposes a pending busy claim even if the existing session stays busy', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    const { script, release } = waitingAgent(test, 'shutdown')
    try {
      await test.service.createOwned(script.session.id, {
        prompt: 'waiting', rule: { kind: 'after', delayMs: 30_000 }, target: { kind: 'current' }, contextMode: 'continue',
      })
      await refusedClaim(script)
      await cleanup()
      expect(script.followups).toEqual([])
    } finally {
      release()
    }
  })

  /** Seed a busy agent whose idle boundary opens only through the returned release. */
  function waitingAgent(test: Harness, name: string): { script: AgentScript; release: () => void } {
    const session = test.ctx.sessions.create(SessionId(name))
    let release!: () => void
    const idle = new Promise<void>((resolve) => { release = resolve })
    const script: AgentScript = { session, followups: [], maintenance: { busyOnce: true }, running: true, idle }
    seedAgent(test, name, script)
    return { script, release }
  }

  /** Let the refused claim settle into its idle wait. */
  async function refusedClaim(script: AgentScript): Promise<void> {
    await vi.advanceTimersByTimeAsync(30_000)
    await waitForDelivery(() => {
      expect(script.claims).toBe(1)
    })
  }

  /** Open the idle boundary and let the retried claim settle. */
  async function releasedClaim(script: AgentScript, release: () => void): Promise<void> {
    release()
    await waitForDelivery(() => {
      expect(script.jobs).toBe(1)
    })
    await settled()
    await settled()
  }

  it('delivers nothing once its record is paused during the idle wait', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const { script, release } = waitingAgent(test, 'paused-mid-wait')
      vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      const record = await test.service.create({
        prompt: 'after the turn',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      await refusedClaim(script)
      await test.service.update(record.id, { status: 'paused' }, script.session.id)
      await releasedClaim(script, release)
      expect(script.followups).toHaveLength(0)
      expect(test.service.listRuns(record.id)).toEqual([])
      expect(test.service.list()).toMatchObject([{ id: record.id, status: 'paused', nextDue: record.nextDue }])
    } finally {
      await cleanup()
    }
  })

  it('delivers nothing once its record is deleted during the idle wait', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const { script, release } = waitingAgent(test, 'deleted-mid-wait')
      vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      const record = await test.service.create({
        prompt: 'gone before delivery',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      await refusedClaim(script)
      await test.service.remove(record.id, script.session.id)
      await releasedClaim(script, release)
      expect(script.followups).toHaveLength(0)
      expect(test.service.list()).toEqual([])
      expect(test.service.listRuns(record.id)).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('keeps the rescheduled slot when the rule changes during the idle wait', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const { script, release } = waitingAgent(test, 'rescheduled-mid-wait')
      vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      const record = await test.service.create({
        prompt: 'moved',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      await refusedClaim(script)
      await test.service.update(record.id, { rule: { kind: 'after', delayMs: 10_000 } }, script.session.id)
      await releasedClaim(script, release)
      expect(script.followups).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(10_000)
      await waitForDelivery(() => {
        expect(script.followups).toHaveLength(1)
        expect(test.service.list()).toMatchObject([{ id: record.id, status: 'done' }])
      })
    } finally {
      await cleanup()
    }
  })

  it('delivers once for the latest missed slot when the idle wait crosses further boundaries', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { script, release } = waitingAgent(test, 'late-recurrence')
      vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      const record = await test.service.create({
        prompt: 'heartbeat',
        rule: { kind: 'every', intervalMs: 300_000, anchor: new Date(0).toISOString() },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      // The epoch anchor is due at once; the agent stays busy through two further slots.
      await vi.advanceTimersByTimeAsync(11 * 60_000)
      await waitForDelivery(() => {
        expect(script.claims).toBe(1)
      })
      await releasedClaim(script, release)
      expect(script.followups).toHaveLength(1)
      const served = script.followups[0]!.source as unknown as { dueAt: number; firedAt: number; nextDue: number }
      expect(served).toMatchObject({ dueAt: 600_000, nextDue: 900_000 })
      expect(served.firedAt).toBeGreaterThanOrEqual(660_000)
      expect(served.firedAt).toBeLessThan(900_000)
      await waitForDelivery(() => {
        expect(test.service.list()).toMatchObject([{ id: record.id, status: 'active', lastDue: 600_000, nextDue: 900_000 }])
      })
      await vi.advanceTimersByTimeAsync(3 * 60_000)
      expect(script.followups).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      await waitForDelivery(() => {
        expect(script.followups).toHaveLength(2)
      })
    } finally {
      await cleanup()
    }
  })
})

describe('scheduler session-scoped Remote surface', () => {
  it('reads by delivery target and allows mutations from other sessions', async () => {
    const { test, cleanup } = await harness()
    try {
      const owner = liveScript(test, 'remote-owner')
      const foreign = liveScript(test, 'remote-foreign')
      const created = await test.service.createOwned(owner.session.id, {
        prompt: 'remote nightly',
        rule: { kind: 'after', delayMs: 60_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
      })
      expect(created.status).toBe('active')
      expect(created.createdBy).toEqual({ kind: 'user', sessionId: owner.session.id })

      expect(test.service.listDeliveringTo(owner.session.id).map(row => row.id)).toEqual([created.id])
      expect(test.service.listDeliveringTo(foreign.session.id)).toEqual([])

      const paused = await test.service.updateOwned(owner.session.id, created.id, { status: 'paused' })
      expect(paused?.status).toBe('paused')
      expect(await test.service.updateOwned(foreign.session.id, created.id, { status: 'active' })).toMatchObject({ status: 'active' })
      expect(await test.service.removeOwned(foreign.session.id, created.id)).toBe(true)
      expect(test.service.listDeliveringTo(owner.session.id)).toEqual([])
    } finally {
      await cleanup()
    }
  })
})

describe('scheduler delivery-target listing', () => {
  const rule = { kind: 'after', delayMs: 60_000 } as const

  /** A session the viewed session may deliver into. */
  function targetSession(test: Harness, name: string): SessionId {
    return liveScript(test, name).session.id
  }

  it('lists a `current` plan under its creator, the session it delivers into, and nowhere else', async () => {
    const { test, cleanup } = await harness()
    try {
      const viewed = targetSession(test, 'current-viewed')
      const other = targetSession(test, 'current-other')
      const created = await test.service.create({
        prompt: 'standup summary',
        rule,
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: viewed },
      })
      expect(test.service.listForDeliveryTarget(viewed).map(row => row.id)).toEqual([created.id])
      expect(test.service.listForDeliveryTarget(other)).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('lists a `session` plan under its named target whoever created it, the target itself included', async () => {
    const { test, cleanup } = await harness()
    try {
      const viewed = targetSession(test, 'session-viewed')
      const creator = targetSession(test, 'session-creator')
      const fromOther = await test.service.create({
        prompt: 'from another session',
        rule,
        target: { kind: 'session', sessionId: viewed },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: creator },
      })
      const fromSelf = await test.service.create({
        prompt: 'from the target itself',
        rule,
        target: { kind: 'session', sessionId: viewed },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: viewed },
      })
      expect(test.service.listForDeliveryTarget(viewed).map(row => row.id)).toEqual([fromOther.id, fromSelf.id])
      // The creator's own view holds neither: both plans deliver into the other session.
      expect(test.service.listForDeliveryTarget(creator)).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('lists a plan the viewed session created for another session under that other session only', async () => {
    const { test, cleanup } = await harness()
    try {
      const viewed = targetSession(test, 'elsewhere-viewed')
      const destination = targetSession(test, 'elsewhere-destination')
      const created = await test.service.create({
        prompt: 'ship it into the other room',
        rule,
        target: { kind: 'session', sessionId: destination },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: viewed },
      })
      expect(test.service.listForDeliveryTarget(viewed)).toEqual([])
      expect(test.service.listForDeliveryTarget(destination).map(row => row.id)).toEqual([created.id])
    } finally {
      await cleanup()
    }
  })

  it('lists a `job` plan under no session, while the global read keeps it', async () => {
    const { test, cleanup } = await harness()
    try {
      const creator = targetSession(test, 'job-creator')
      const created = await test.service.create({
        prompt: 'fresh session each run',
        rule,
        target: { kind: 'job' },
        contextMode: 'fresh',
        createdBy: { kind: 'user', sessionId: creator },
      })
      expect(test.service.listForDeliveryTarget(creator)).toEqual([])
      expect(test.service.listAll().map(row => row.id)).toEqual([created.id])
    } finally {
      await cleanup()
    }
  })

  it('lists earliest due first and keeps a plan whose target is archived under that target', async () => {
    let archived: SessionId[] = []
    const { test, cleanup } = await harness((ctx) => {
      ctx.provide('workspaceRegistry', {
        get archivedSessionIds() { return [...archived] },
      } as never)
    })
    try {
      const viewed = targetSession(test, 'archived-viewed')
      const later = await test.service.create({
        prompt: 'later',
        rule: { kind: 'after', delayMs: 120_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: viewed },
      })
      const sooner = await test.service.create({
        prompt: 'sooner',
        rule,
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: viewed },
      })
      expect(test.service.listForDeliveryTarget(viewed).map(row => row.id)).toEqual([sooner.id, later.id])

      // Archive admission keeps the plan and only skips its dispatch; the read mirrors the store.
      archived = [viewed]
      expect(test.service.listForDeliveryTarget(viewed).map(row => row.id)).toEqual([sooner.id, later.id])
    } finally {
      await cleanup()
    }
  })
})

describe('scheduler global management surface', () => {
  it('lists, edits, reschedules, and removes without session ownership', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const owner = liveScript(test, 'global-owner')
      const created = await test.service.createOwned(owner.session.id, {
        prompt: 'global surface',
        rule: { kind: 'after', delayMs: 60_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
      })

      // The global read carries every record regardless of ownership.
      expect(test.service.listAll().map(row => row.id)).toEqual([created.id])

      // Host-authority edits bypass session ownership entirely.
      const edited = await test.service.updateAny(created.id, { prompt: 'global surface, revised' })
      expect(edited?.prompt).toBe('global surface, revised')
      // Prompt revisions through the global surface attribute to the origin.
      expect(edited?.lastPromptEdit?.editedBy).toEqual(created.createdBy)
      expect(edited?.promptRevision).toBe(2)

      // A rule patch recomputes the next due moment from now.
      const anchor = new Date('2027-01-01T00:00:00Z').toISOString()
      const rescheduled = await test.service.updateAny(created.id, {
        rule: { kind: 'every', intervalMs: 5 * 60_000, anchor },
      })
      expect(rescheduled?.rule).toEqual({ kind: 'every', intervalMs: 5 * 60_000, anchor })
      expect(rescheduled?.nextDue).toBe(Date.parse(anchor))

      expect(await test.service.removeAny(created.id)).toBe(true)
      expect(test.service.listAll()).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('rejects rescheduling a finished schedule and reads any run history', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const owner = liveScript(test, 'global-done')
      const created = await test.service.createOwned(owner.session.id, {
        prompt: 'one and done',
        rule: { kind: 'at', at: '2000-01-01T00:00:00Z' },
        target: { kind: 'current' },
        contextMode: 'continue',
      })
      await vi.advanceTimersByTimeAsync(0)
      await waitForDelivery(() => {
        expect(test.service.listAll().find(row => row.id === created.id)?.status).toBe('done')
        expect(test.service.listRunsOf(created.id)).toHaveLength(1)
      })

      await expect(test.service.updateAny(created.id, {
        rule: { kind: 'after', delayMs: 60_000 },
      })).rejects.toThrow('a finished schedule cannot be rescheduled')

      // The delivered attempt is readable without an owner restriction.
      const runs = test.service.listRunsOf(created.id)
      expect(runs).toHaveLength(1)
      expect(runs[0]?.status).toBe('succeeded')
      expect(runs[0]?.targetSessionId).toBe(owner.session.id)
    } finally {
      await cleanup()
    }
  })
})

describe('scheduler session targets', () => {
  it('delivers a session-bound schedule into the named session only', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const creator = liveScript(test, 'session-target-creator')
      const target = liveScript(test, 'session-target-dest')
      const created = await test.service.create({
        prompt: 'ship it into the other room',
        rule: { kind: 'at', at: '2000-01-01T00:00:00Z' },
        target: { kind: 'session', sessionId: target.session.id },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: creator.session.id },
      })
      await vi.advanceTimersByTimeAsync(0)
      await waitForDelivery(() => {
        expect(target.followups).toHaveLength(1)
      })
      expect((target.followups[0]?.content[0] as { text: string } | undefined)?.text.endsWith('\n\nship it into the other room')).toBe(true)
      expect(creator.followups).toHaveLength(0)
      // The plan delivers into the target, so the target's view lists it and the creator's does not.
      expect(test.service.listForDeliveryTarget(creator.session.id)).toEqual([])
      expect(test.service.listForDeliveryTarget(target.session.id).map(row => row.id)).toEqual([created.id])
      await waitForDelivery(() => {
        expect(test.service.listRunsOf(created.id)[0]?.targetSessionId).toBe(target.session.id)
      })
    } finally {
      await cleanup()
    }
  })

})

describe('scheduler cold-path and edge failures', () => {
  it('deduplicates concurrent cold resumes of one target session', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const coldSession = Session.create(SessionId('dedup-cold'))
      const coldScript: AgentScript = { session: coldSession, followups: [] }
      const coldAgent = fakeAgent(coldScript, test.ctx)
      test.agentsState.createAgent = (sessionId: SessionId) => {
        test.agentsState.live.set(sessionId, coldAgent)
        return coldAgent
      }
      test.scripts.set(coldSession.id, coldScript)
      test.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test' }) } as never)
      for (const prompt of ['first', 'second']) {
        await test.service.create({
          prompt,
          rule: { kind: 'after', delayMs: 30_000 },
          target: { kind: 'current' },
          contextMode: 'continue',
          createdBy: { kind: 'user', sessionId: coldSession.id },
        })
      }
      await vi.advanceTimersByTimeAsync(30_000)
      await waitForDelivery(() => {
        expect(coldScript.followups).toHaveLength(2)
        expect(test.agentsState.resumed).toHaveLength(1)
      })
    } finally {
      await cleanup()
    }
  })

  it('records attached-without-agent, not-found, and no-model failures as lastError', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const attached = test.ctx.sessions.create(SessionId('attached-only'))
      const attachedRecord = await test.service.create({
        prompt: 'attached',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: attached.id },
      })
      const schedulerTable = (test.service as unknown as {
        table: { put: (id: string, value: Record<string, unknown>) => Promise<void> }
      }).table
      const legacyAttached = { ...attachedRecord } as unknown as Record<string, unknown>
      delete legacyAttached.promptRevision
      delete legacyAttached.lastPromptEdit
      await schedulerTable.put(attachedRecord.id, legacyAttached)
      const noModel = Session.create(SessionId('no-model'))
      test.scripts.set(noModel.id, { session: noModel, followups: [] })
      await test.service.create({
        prompt: 'no model',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: noModel.id },
      })
      const missing = liveScript(test, 'missing-owner')
      await test.service.create({
        prompt: 'missing',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: SessionId('never-seen') },
      })
      void missing
      await vi.advanceTimersByTimeAsync(30_000)
      await waitForDelivery(async () => {
        const rows = test.service.list()
        const errors = rows.filter(row => row.lastError !== undefined)
        expect(errors).toHaveLength(3)
        expect(errors.map(row => row.lastError)).toEqual(expect.arrayContaining([
          expect.stringContaining('attached without a live agent'),
          expect.stringContaining('was not found'),
          expect.stringContaining('no recorded model'),
        ]))
        expect(test.service.listRuns(attachedRecord.id)).toHaveLength(1)
      })
    } finally {
      await cleanup()
    }
  })

  it('requires a deployment default model for job sessions', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const owner = liveScript(test, 'job-model-owner')
      const record = await test.service.create({
        prompt: 'job without model',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'job' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: owner.session.id },
      })
      await vi.advanceTimersByTimeAsync(30_000)
      await waitForDelivery(async () => {
        const after = (test.service.list()).find(row => row.id === record.id)
        expect(after?.lastError).toContain('deployment default model')
      })
    } finally {
      await cleanup()
    }
  })

  it('records a busy retry exhaustion and advances an every rule to its next slot', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const session = test.ctx.sessions.create(SessionId('always-busy'))
      const script: AgentScript = { session, followups: [], runMaintenanceError: 'still busy' as unknown as Error }
      seedAgent(test, 'always-busy', script)
      const anchor = new Date(Date.now()).toISOString()
      const record = await test.service.create({
        prompt: 'stuck',
        rule: { kind: 'every', intervalMs: 300_000, anchor },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: session.id },
      })
      await waitForDelivery(async () => {
        const after = (test.service.list()).find(row => row.id === record.id)
        expect(after?.lastError).toContain('still busy')
        expect(after?.nextDue).toBe(record.nextDue! + 300_000)
      })
      expect(script.followups).toHaveLength(0)
      expect(script.claims).toBe(3)
    } finally {
      await cleanup()
    }
  })

  it('does not retry a closed agent that cannot accept a maintenance claim', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const script = liveScript(test, 'closing')
      script.runMaintenanceError = new Error('Agent is closing')
      const record = await test.service.createOwned(script.session.id, {
        prompt: 'check', target: { kind: 'current' }, contextMode: 'continue', rule: { kind: 'after', delayMs: 1 },
      })
      await vi.advanceTimersByTimeAsync(1)
      await waitForDelivery(() => { expect(test.service.listRuns(record.id)[0]?.error).toBe('Agent is closing') })
      expect(script.claims).toBe(1)
    } finally {
      await cleanup()
    }
  })

  it('skips advancing a record deleted while its dispatch was in flight', async () => {
    const { test, cleanup } = await harness()
    vi.useFakeTimers()
    try {
      const script = liveScript(test, 'delete-mid-flight')
      const record = await test.service.create({
        prompt: 'gone before advance',
        rule: { kind: 'after', delayMs: 30_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      await test.service.remove(record.id)
      await vi.advanceTimersByTimeAsync(30_000)
      await settled()
      expect(script.followups).toHaveLength(0)
      expect(test.service.list()).toEqual([])
    } finally {
      await cleanup()
    }
  })
})

describe('scheduler list and pending edge coverage', () => {
  it('orders mixed records, applies host-authority edits, and rejects invalid prompt edits', async () => {
    const { test, cleanup } = await harness()
    try {
      const script = liveScript(test, 'edge-owner')
      const done = await test.service.create({
        prompt: 'already run',
        rule: { kind: 'after', delayMs: 60_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      const active = await test.service.create({
        prompt: 'still waiting',
        rule: { kind: 'after', delayMs: 120_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      const third = await test.service.create({
        prompt: 'much later',
        rule: { kind: 'after', delayMs: 300_000 },
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: script.session.id },
      })
      void third
      const rows = test.service.list()
      expect(rows.map(row => row.id)).toEqual([done.id, active.id, third.id])
      const updated = await test.service.update(done.id, { prompt: 'edited by host' })
      expect(updated?.prompt).toBe('edited by host')
      await expect(test.service.update(done.id, { prompt: '  ' }, script.session.id))
        .rejects.toThrow('prompt must not be empty')
      await expect(test.service.update(done.id, { prompt: 'y'.repeat(8_001) }, script.session.id))
        .rejects.toThrow('at most')
      const missing = await test.service.update('no-such-id', { prompt: 'x' })
      expect(missing).toBeUndefined()
    } finally {
      await cleanup()
    }
  })

})

describe('scheduler archive admission', () => {
  it('skips delivery to an archived target session and resumes at the next due moment', async () => {
    const archived: SessionId[] = []
    const { test, cleanup } = await harness((ctx) => {
      ctx.provide('workspaceRegistry', {
        get archivedSessionIds() { return [...archived] },
      } as never)
    })
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const creator = liveScript(test, 'skip-creator')
      const coldSession = Session.create(SessionId('skip-cold-target'))
      const coldScript: AgentScript = { session: coldSession, followups: [] }
      const coldAgent = fakeAgent(coldScript, test.ctx)
      test.agentsState.createAgent = (sessionId: SessionId) => {
        test.agentsState.live.set(sessionId, coldAgent)
        return coldAgent
      }
      test.scripts.set(coldSession.id, coldScript)
      test.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test' }) } as never)
      vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      const record = await test.service.create({
        prompt: 'archival heartbeat',
        rule: { kind: 'every', intervalMs: 300_000, anchor: new Date(0).toISOString() },
        target: { kind: 'session', sessionId: coldSession.id },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: creator.session.id },
      })
      await vi.advanceTimersByTimeAsync(0)
      await waitForDelivery(() => {
        expect(coldScript.followups).toHaveLength(1)
        expect(test.service.listRunsOf(record.id)).toHaveLength(1)
      })

      archived.push(coldSession.id)
      await vi.advanceTimersByTimeAsync(300_000)
      await waitForDelivery(() => {
        const stored = (test.service.list()).find(row => row.id === record.id)
        expect(stored?.status).toBe('active')
        expect(stored?.nextDue).toBe(600_000)
        expect(stored?.lastError).toBeUndefined()
        expect(test.service.listRunsOf(record.id)[0]).toMatchObject({
          status: 'skipped',
          targetSessionId: coldSession.id,
          dueAt: 300_000,
        })
      })
      // The archived slot attempted no delivery, resume, or session inspection.
      expect(coldScript.followups).toHaveLength(1)
      expect(test.agentsState.resumed).toHaveLength(1)
      expect(test.agentsState.created).toEqual([])
      expect(test.persistenceCalls.inspected).toEqual([coldSession.id])

      archived.length = 0
      await vi.advanceTimersByTimeAsync(300_000)
      await waitForDelivery(() => {
        expect(coldScript.followups).toHaveLength(2)
        expect(test.service.listRunsOf(record.id).map(run => run.status))
          .toEqual(['succeeded', 'skipped', 'succeeded'])
      })
    } finally {
      await cleanup()
    }
  })

  it('reports active records delivering into the asked session, with truncated labels', async () => {
    const { test, cleanup } = await harness()
    try {
      const creator = liveScript(test, 'activity-creator')
      const target = liveScript(test, 'activity-target')
      const jobOwner = liveScript(test, 'activity-job-owner')
      const currentOwner = liveScript(test, 'activity-current-owner')
      const rule = { kind: 'after', delayMs: 60_000 } as const
      const longRecord = await test.service.create({
        prompt: 'x'.repeat(90),
        rule,
        target: { kind: 'session', sessionId: target.session.id },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: creator.session.id },
      })
      const shortRecord = await test.service.create({
        prompt: 'short one',
        rule,
        target: { kind: 'session', sessionId: target.session.id },
        contextMode: 'continue',
        createdBy: { kind: 'user', sessionId: creator.session.id },
      })
      const currentRecord = await test.service.create({
        prompt: 'current prompt',
        rule,
        target: { kind: 'current' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: currentOwner.session.id },
      })
      await test.service.create({
        prompt: 'job prompt',
        rule,
        target: { kind: 'job' },
        contextMode: 'continue',
        createdBy: { kind: 'model', sessionId: jobOwner.session.id },
      })

      const ask = async (sessionId: SessionId) => await test.ctx.waterfall(
        'workspace/session-activity', { sessionId }, () => Promise.resolve([]),
      )
      // The asked session is the delivery target, never the record's creator.
      expect(await ask(target.session.id)).toEqual([{
        kind: 'schedule',
        items: [
          { id: longRecord.id, label: `${'x'.repeat(79)}…` },
          { id: shortRecord.id, label: 'short one' },
        ],
      }])
      expect(await ask(creator.session.id)).toEqual([])
      expect(await ask(currentOwner.session.id)).toEqual([{
        kind: 'schedule',
        items: [{ id: currentRecord.id, label: 'current prompt' }],
      }])
      expect(await ask(jobOwner.session.id)).toEqual([])

      // Paused plans deliver nothing and are not activity.
      await test.service.update(longRecord.id, { status: 'paused' }, creator.session.id)
      expect(await ask(target.session.id)).toEqual([{
        kind: 'schedule',
        items: [{ id: shortRecord.id, label: 'short one' }],
      }])
    } finally {
      await cleanup()
    }
  })
})

describe('scheduler/change announcements', () => {
  /** One store snapshot an observer read at emission time. */
  interface Observed {
    records: ScheduleRecord[]
    runs: ScheduleRun[]
  }

  /** The service under test, bound after the harness starts so a listener registered earlier can read it. */
  interface LateService {
    service: SchedulerService | undefined
  }

  /** The creation input every announcement test stores. */
  function input(sessionId: SessionId, prompt: string): Parameters<SchedulerService['create']>[0] {
    return {
      prompt,
      rule: { kind: 'after', delayMs: 60_000 },
      target: { kind: 'current' },
      contextMode: 'continue',
      createdBy: { kind: 'model', sessionId },
    }
  }

  it('announces create, update, and remove once the new state is readable, and nothing for a no-op', async () => {
    const late: LateService = { service: undefined }
    let tracked = ''
    const observed: Observed[] = []
    const { test, cleanup } = await harness((ctx) => {
      ctx.on('scheduler/change', () => {
        const { service } = late
        observed.push({ records: service?.list() ?? [], runs: service?.listRuns(tracked) ?? [] })
      })
    })
    late.service = test.service
    try {
      const script = liveScript(test, 'announce-owner')
      const record = await test.service.create(input(script.session.id, 'tracked'))
      tracked = record.id
      expect(observed).toHaveLength(1)
      expect(observed[0]?.records.map(row => [row.id, row.status])).toEqual([[record.id, 'active']])

      await test.service.update(record.id, { status: 'paused' })
      expect(observed).toHaveLength(2)
      expect(observed[1]?.records.map(row => row.status)).toEqual(['paused'])

      // Nothing was written, so nothing was announced.
      await test.service.update('missing', { status: 'active' })
      await test.service.remove('missing')
      expect(observed).toHaveLength(2)

      await test.service.remove(record.id)
      expect(observed).toHaveLength(3)
      expect(observed[2]?.records).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('announces the dispatch advance, the recorded run, and no job-session binding', async () => {
    const late: LateService = { service: undefined }
    let ids: string[] = []
    const observed: Observed[] = []
    const { test, cleanup } = await harness((ctx) => {
      ctx.on('scheduler/change', () => {
        const { service } = late
        observed.push({
          records: service?.list() ?? [],
          runs: ids.flatMap(id => service?.listRuns(id) ?? []),
        })
      })
    })
    late.service = test.service
    vi.useFakeTimers()
    try {
      test.provideReset()
      test.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test' }) } as never)
      const owner = liveScript(test, 'announce-owner')
      const jobScripts: AgentScript[] = []
      test.agentsState.createAgent = (sessionId: SessionId) => {
        const session = test.ctx.sessions.create(sessionId)
        const script: AgentScript = { session, followups: [] }
        jobScripts.push(script)
        const agent = fakeAgent(script)
        test.agentsState.live.set(sessionId, agent)
        return agent
      }
      vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      const oneShot = await test.service.create(input(owner.session.id, 'once'))
      const job = await test.service.create({
        prompt: 'nightly build',
        rule: { kind: 'every', intervalMs: 300_000, anchor: new Date(Date.now() + 300_000).toISOString() },
        target: { kind: 'job' },
        contextMode: 'fresh',
        createdBy: { kind: 'model', sessionId: owner.session.id },
      })
      ids = [oneShot.id, job.id]
      const before = observed.length
      await vi.advanceTimersByTimeAsync(300_000)
      await waitForDelivery(() => {
        expect(owner.followups).toHaveLength(1)
        expect(jobScripts[0]?.followups).toHaveLength(1)
      })
      await waitForDelivery(() => {
        const last = observed.at(-1)
        expect(last?.records.find(row => row.id === oneShot.id)?.status).toBe('done')
        expect(last?.records.find(row => row.id === job.id)?.jobSessionId).toBeUndefined()
        expect(last?.runs.filter(run => run.scheduleId === oneShot.id)).toHaveLength(1)
        expect(last?.runs.filter(run => run.scheduleId === job.id)).toHaveLength(1)
      })
      // One-shot: the advance and the recorded run. Job: the advance and the run.
      expect(observed.length).toBeGreaterThanOrEqual(before + 4)
      const during = observed.slice(before)
      // The one-shot's advance is announced before its run exists.
      expect(during.some(snapshot => snapshot.records.find(row => row.id === oneShot.id)?.status === 'done'
        && snapshot.runs.every(run => run.scheduleId !== oneShot.id))).toBe(true)
    } finally {
      await cleanup()
    }
  }, 15_000)

  it('keeps every committed write and its delivery when an observer throws', async () => {
    const { test, cleanup } = await harness((ctx) => {
      ctx.on('scheduler/change', () => { throw new Error('observer broke') })
    })
    vi.useFakeTimers()
    try {
      const script = liveScript(test, 'announce-resilient')
      vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(true)
      const paused = await test.service.create(input(script.session.id, 'paused one'))
      expect(test.service.list().map(row => row.id)).toEqual([paused.id])
      await expect(test.service.update(paused.id, { status: 'paused' })).resolves.toMatchObject({ status: 'paused' })

      const fired = await test.service.create(input(script.session.id, 'fired one'))
      await vi.advanceTimersByTimeAsync(60_000)
      await waitForDelivery(() => { expect(script.followups).toHaveLength(1) })
      await waitForDelivery(() => {
        const stored = test.service.list().find(row => row.id === fired.id)
        expect(stored?.status).toBe('done')
        expect(stored?.lastError).toBeUndefined()
      })
      await waitForDelivery(() => {
        expect(test.service.listRuns(fired.id).map(run => run.status)).toEqual(['succeeded'])
      })

      await expect(test.service.remove(paused.id)).resolves.toBe(true)
      expect(test.service.list().map(row => row.id)).toEqual([fired.id])
    } finally {
      await cleanup()
    }
  })
})
