/**
 * The startup scan: one stored marker per session, the latest Turn decides whether the restart interrupted it, and
 * the session's mode chooses between a continuation request, a durable question, and nothing.
 */
import { rm } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import { CONTINUATION_TEXT } from '../src/domain.ts'
import {
  appendLog, COMPLETED, DISPOSED, fakeAgent, harness, INTERRUPTED, seedMarkers, USER_STOPPED,
  type HarnessRun, type LatestTurn, type Script, type Seed, type TurnEndReason,
} from './helpers/harness.ts'

const settled = (assertion: () => void | Promise<void>): Promise<void> => vi.waitFor(assertion, { timeout: 5_000, interval: 20 })

/** One marked session the previous Host process left. */
interface Left {
  readonly latest: LatestTurn
  readonly mode?: 'off' | 'ask' | 'on'
  /** A live Agent's status; the default is an idle live Agent. */
  readonly status?: 'idle' | 'running'
  /** Keep the session cold: the scan restores it through the persistence provider. */
  readonly cold?: true
  /** The restart question already waits for the user. */
  readonly pendingQuestion?: true
  readonly origin?: 'subagent'
  /** The agent Profile the session's header records. */
  readonly profile?: string
  /** A later Turn the user started and that ended with this reason. */
  readonly laterTurn?: TurnEndReason
}

type BootOptions = Omit<NonNullable<Parameters<typeof harness>[0]>, 'prepare'> & {
  prepare?: (ctx: HarnessRun['ctx'], seed: Seed) => Promise<void>
}

interface Booted {
  readonly run: HarnessRun
  readonly sessions: Map<string, Session>
  readonly scripts: Map<string, Script>
}

/** Boot the plugin over stored markers and the previous logs. */
async function boot(logs: Record<string, Left>, options: BootOptions = {}): Promise<Booted> {
  const sessions = new Map<string, Session>()
  const scripts = new Map<string, Script>()
  const run = await harness({
    ...options,
    prepare: async (ctx, _root, seeded) => {
      const seed = seeded
      await seedMarkers(ctx, Object.keys(logs))
      for (const [id, { latest, mode, status, cold, origin, profile, laterTurn, pendingQuestion }] of Object.entries(logs)) {
        const session = ctx.sessions.create(SessionId(id), origin === undefined ? {} : { meta: { origin } })
        appendLog(session, mode, latest)
        if (laterTurn !== undefined) {
          session.append('turn/start', { turn: 2 })
          session.append('turn/end', { turn: 2, reason: laterTurn })
        }
        if (pendingQuestion === true) session.append('resume/asked', { pending: true })
        sessions.set(id, session)
        const script: Script = { session, status: status ?? 'idle', followups: [] }
        scripts.set(id, script)
        const agent = fakeAgent(ctx, script)
        ;(cold === true ? seed.cold : seed.live).set(session.id, agent)
        seed.persistence.headers.push({ id: session.id, cwd: '/tmp', createdAt: 0, version: 0, ...(profile === undefined ? {} : { agentProfile: profile }) })
      }
      await options.prepare?.(ctx, seed)
    },
  })
  return { run, sessions, scripts }
}

/** Let the background scan drain before asserting that nothing happened. */
const quiet = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 40))

describe('startup scan', () => {
  it('does nothing for a session without an explicit choice', async () => {
    const { run, scripts } = await boot({ a: { latest: 'open', cold: true } })
    await settled(() => { expect(run.markers()).toEqual([]) })
    expect(scripts.get('a')!.followups).toEqual([])
    expect(scripts.get('a')!.session.hasEvent('resume/asked')).toBe(false)
    // The marker carries no mode: the session is restored once to read it.
    expect(run.resumed).toEqual([SessionId('a')])
  })

  it('sends one sourced continuation request to an interrupted idle session under mode on', async () => {
    const { run, scripts, sessions } = await boot({ a: { latest: 'open', mode: 'on', status: 'idle' } })
    await settled(() => { expect(scripts.get('a')!.followups).toHaveLength(1) })
    const session = sessions.get('a')!
    const [message] = scripts.get('a')!.followups
    expect(message!.source).toEqual({ kind: 'session-resume' })
    expect(message!.content).toEqual([{ type: 'text', text: CONTINUATION_TEXT }])
    expect(session.events.filter(event => event.type === 'user/message').map(event => event.data.source))
      .toEqual([{ kind: 'session-resume' }])
    expect(session.hasEvent('resume/asked')).toBe(false)
    expect(run.resumed).toEqual([])
    await settled(() => { expect(run.flushes).toContain(session) })
    // The continuation opened a Turn of its own, which keeps the marker current.
    await settled(() => { expect(run.markers()).toEqual(['a']) })
  })

  it.each([INTERRUPTED, DISPOSED] as const)('continues a session whose latest Turn ended %j', async (reason) => {
    const { scripts } = await boot({ a: { latest: reason, mode: 'on', status: 'idle' } })
    await settled(() => { expect(scripts.get('a')!.followups).toHaveLength(1) })
  })

  it.each([
    ['completed', COMPLETED],
    ['user-stopped', USER_STOPPED],
    ['failed', { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } satisfies TurnEndReason],
  ] as const)('forgets a session whose latest Turn %s and sends nothing', async (_name, reason) => {
    const { run, scripts } = await boot({ a: { latest: reason, mode: 'on', status: 'idle' } })
    await settled(() => { expect(run.markers()).toEqual([]) })
    expect(scripts.get('a')!.followups).toEqual([])
  })

  it('forgets a session where the user already started and finished another Turn', async () => {
    const { run, scripts } = await boot({ a: { latest: INTERRUPTED, mode: 'on', laterTurn: COMPLETED, status: 'idle' } })
    await settled(() => { expect(run.markers()).toEqual([]) })
    expect(scripts.get('a')!.followups).toEqual([])
  })

  it('leaves a session that is already running alone and keeps its marker', async () => {
    const { run, scripts } = await boot({ a: { latest: 'open', mode: 'on', status: 'running' } })
    await quiet()
    expect(run.markers()).toEqual(['a'])
    expect(scripts.get('a')!.followups).toEqual([])
    expect(run.resumed).toEqual([])
  })

  it('keeps the marker of a cold session that is running once restored', async () => {
    const { run, scripts } = await boot({ a: { latest: 'open', mode: 'on', cold: true, status: 'running' } })
    await settled(() => { expect(run.resumed).toEqual([SessionId('a')]) })
    await quiet()
    expect(run.markers()).toEqual(['a'])
    expect(scripts.get('a')!.followups).toEqual([])
  })

  it('never resumes a subagent session and drops its marker', async () => {
    const { run, scripts } = await boot({ child: { latest: 'open', mode: 'on', origin: 'subagent', status: 'idle' } })
    await settled(() => { expect(run.markers()).toEqual([]) })
    expect(scripts.get('child')!.followups).toEqual([])
    expect(run.resumed).toEqual([])
  })

  it('cold-resumes a marked session with its recorded preset and model before continuing it', async () => {
    const mounted: string[] = []
    const { run, scripts, sessions } = await boot({ cold: { latest: 'open', mode: 'on', profile: 'standard', cold: true } }, {
      prepare: async (ctx, seed) => {
        ctx.provide('agentPresets', { mount: async (_agentCtx: unknown, id?: string) => { mounted.push(id!) } })
        seed.persistence.requestConfig = { provider: 'deepseek', model: 'v4' }
      },
    })
    await settled(() => { expect(scripts.get('cold')!.followups).toHaveLength(1) })
    expect(run.resumed).toEqual([sessions.get('cold')!.id])
    expect(run.resumeCalls[0]!.agentOptions).toEqual({ provider: 'deepseek', model: 'v4' })
    expect(mounted).toEqual(['standard'])
    expect(run.flushes).toContain(sessions.get('cold'))
  })

  it('reads the live selection from the latest logged request header', async () => {
    const { run, sessions } = await boot({ cold: { latest: 'open', mode: 'on', cold: true } })
    await settled(() => { expect(run.resumed).toHaveLength(1) })
    const assemble = run.listeners.get('system-prompt/assemble')!
    const next = async (): Promise<{ variables: Record<string, unknown> }> => ({ variables: {} })
    const session = sessions.get('cold')!
    // No logged header: the recorded request model answers.
    expect(await assemble({}, {}, next)).toEqual({ variables: { provider: 'default', model: 'default' } })
    session.append('request/header', { header: { config: { provider: 'p', model: 'm' } }, reason: 'initial' })
    expect(await assemble({}, {}, next)).toEqual({ variables: { provider: 'p', model: 'm' } })
    session.append('request/header', {
      header: { config: { provider: 'p2', model: 'm2', reasoningEffort: ReasoningEffortId('high') } }, reason: 'change',
    })
    expect(await assemble({}, {}, next)).toEqual({ variables: { provider: 'p2', model: 'm2' } })
  })

  it('falls back to the recorded request model when no deployment default exists', async () => {
    const { run } = await boot({ cold: { latest: 'open', mode: 'on', cold: true } }, {
      defaultModel: false,
      prepare: async (_ctx, seed) => { seed.persistence.requestConfig = { provider: 'deepseek', model: 'v4' } },
    })
    await settled(() => { expect(run.resumed).toHaveLength(1) })
    const next = async (): Promise<{ variables: Record<string, unknown> }> => ({ variables: {} })
    expect(await run.listeners.get('system-prompt/assemble')!({}, {}, next)).toEqual({ variables: { provider: 'deepseek', model: 'v4' } })
  })

  it('uses the deployment default model when the session recorded none', async () => {
    const { run, scripts } = await boot({ cold: { latest: 'open', mode: 'on', cold: true } })
    await settled(() => { expect(scripts.get('cold')!.followups).toHaveLength(1) })
    expect(run.resumeCalls[0]!.agentOptions).toEqual({ provider: 'default', model: 'default' })
  })

  it('forgets a session that no longer exists and one whose resume fails, and keeps scanning', async () => {
    const { run, scripts } = await boot(
      {
        gone: { latest: 'open', mode: 'on', cold: true },
        broken: { latest: 'open', mode: 'on', cold: true },
        fine: { latest: 'open', mode: 'on', cold: true },
      },
      {
        prepare: async (_ctx, seed) => {
          seed.persistence.headers = seed.persistence.headers.filter(header => header.id !== SessionId('gone'))
          seed.persistence.resumeError = async (id) => {
            if (id === SessionId('broken')) throw new Error('disk on fire')
          }
        },
      },
    )
    await settled(() => { expect(scripts.get('fine')!.followups).toHaveLength(1) })
    // Only the continued session keeps a marker: its new Turn is open.
    await settled(() => { expect(run.markers()).toEqual(['fine']) })
    expect(scripts.get('gone')!.followups).toEqual([])
    expect(scripts.get('broken')!.followups).toEqual([])
  })

  it('keeps the marker of a session another Host owns and still restores the others', async () => {
    const { run, scripts } = await boot(
      { held: { latest: 'open', mode: 'on', cold: true }, fine: { latest: 'open', mode: 'on', cold: true } },
      {
        prepare: async (_ctx, seed) => {
          seed.persistence.resumeError = async (id) => {
            if (id === SessionId('held')) throw new SessionAlreadyOwnedError(id)
          }
        },
      },
    )
    await settled(() => { expect(scripts.get('fine')!.followups).toHaveLength(1) })
    await quiet()
    expect(run.markers()).toEqual(['held', 'fine'])
    expect(scripts.get('held')!.followups).toEqual([])
  })

  it('keeps the marker when the continuation message could not be flushed', async () => {
    const { run, scripts, sessions } = await boot({ a: { latest: 'open', mode: 'on', status: 'idle' } }, {
      prepare: async (ctx) => {
        ctx.on('session/flush', () => Promise.reject(new Error('flush failed')))
      },
    })
    await settled(() => { expect(scripts.get('a')!.followups).toHaveLength(1) })
    await quiet()
    expect(sessions.get('a')!.hasEvent('resume/asked')).toBe(false)
    expect(run.markers()).toEqual(['a'])
  })

  it('records a durable question under mode ask and sends nothing', async () => {
    const { run, scripts, sessions } = await boot({ a: { latest: 'open', mode: 'ask', status: 'idle' } })
    await settled(() => { expect(sessions.get('a')!.hasEvent('resume/asked')).toBe(true) })
    await settled(() => { expect(run.markers()).toEqual([]) })
    expect(scripts.get('a')!.followups).toEqual([])
    expect(run.ctx.sessionProjections.snapshot(sessions.get('a')!).values.resume).toEqual({ mode: 'ask', pending: true })
    await settled(() => { expect(run.flushes).toContain(sessions.get('a')) })
  })

  it('does not ask twice when the question is already pending', async () => {
    const { run, scripts, sessions } = await boot({ a: { latest: 'open', mode: 'ask', status: 'idle', pendingQuestion: true } })
    await settled(() => { expect(run.markers()).toEqual([]) })
    expect(sessions.get('a')!.events.filter(event => event.type === 'resume/asked')).toHaveLength(1)
    expect(scripts.get('a')!.followups).toEqual([])
  })

  it('forgets the marker when the resume setup finds no scoped Agent', async () => {
    const { run, scripts } = await boot({ a: { latest: 'open', mode: 'on', cold: true } }, {
      prepare: async (_ctx, seed) => { seed.persistence.setupWithoutAgent = true },
    })
    await settled(() => { expect(run.markers()).toEqual([]) })
    expect(scripts.get('a')!.followups).toEqual([])
  })

  it('logs a failed marker write and keeps serving', async () => {
    const { run, scripts } = await boot({ a: { latest: 'open', mode: 'on', status: 'idle' } })
    await settled(() => { expect(scripts.get('a')!.followups).toHaveLength(1) })
    await settled(() => { expect(run.markers()).toEqual(['a']) })
    await rm(run.root, { recursive: true, force: true })
    scripts.get('a')!.session.append('turn/end', { turn: 2, reason: COMPLETED })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(scripts.get('a')!.followups).toHaveLength(1)
  })

  it('forgets the marker when the composition cannot resume the session', async () => {
    const noPersistence = await boot({ a: { latest: 'open', mode: 'on', cold: true } }, { persistence: false })
    await settled(() => { expect(noPersistence.run.markers()).toEqual([]) })
    const noPresets = await boot({ b: { latest: 'open', mode: 'on', profile: 'standard', cold: true } })
    await settled(() => { expect(noPresets.run.markers()).toEqual([]) })
    expect(noPresets.run.resumed).toEqual([])
    const noModel = await boot({ c: { latest: 'open', mode: 'on', cold: true } }, { defaultModel: false })
    await settled(() => { expect(noModel.run.markers()).toEqual([]) })
    expect(noModel.scripts.get('c')!.followups).toEqual([])
  }, 20_000)

  it('stops restoring at disposal, drops late marker writes, and drains the in-flight restore first', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { run, scripts } = await boot({ a: { latest: 'open', cold: true }, b: { latest: 'open', mode: 'on', cold: true } }, {
      prepare: async (_ctx, seed) => {
        seed.persistence.resumeError = async (id) => {
          await gate
          if (id === SessionId('a')) throw new Error('cancelled by the restart')
        }
      },
    })
    let disposed = false
    const disposing = run.fiber.dispose().then(() => { disposed = true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(disposed).toBe(false)
    release()
    await disposing
    expect(scripts.get('b')!.followups).toEqual([])
  })
})
