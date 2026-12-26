/**
 * Route fallback over a windowed session: the fallback a step already made
 * is read from the step's own events, and the target from the one stored
 * event it may live in.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionBoundaryState, SessionEvent, SessionHistorySource } from '@deepseek-ai/dsh-session'
import ModelPolicyService from '@deepseek-ai/dsh-model-policy'
import { apply, inject } from '../src/index.ts'

/** First sequence a test window holds; everything below it stays in storage. */
const BASE = 6

async function boot(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(ModelPolicyService, {
    profiles: {
      routed: {
        models: [],
        routes: ['fallback'],
        defaultTarget: { kind: 'route', route: 'fallback' },
      },
    },
    routes: {
      fallback: {
        targets: [
          { provider: 'primary', model: 'chat' },
          { provider: 'backup', model: 'chat' },
        ],
      },
    },
  })
  await ctx.plugin(Object.assign((inner: Context) => { apply(inner) }, { inject }))
  return ctx
}

/** The policy snapshot and route target of a routed session, as its own log carries them from `seq` on. */
function routed(ctx: Context, seq: number): SessionEvent[] {
  return [
    { type: 'model/profile', seq, time: 0, data: ctx.modelPolicy.snapshotFor('routed') },
    { type: 'model/target', seq: seq + 1, time: 0, data: { kind: 'route', route: 'fallback' } },
  ]
}

const openStep = (seq: number): SessionEvent[] => [
  { type: 'turn/start', seq, time: 0, data: { turn: 1 } },
  { type: 'step/start', seq: seq + 1, time: 0, data: { turn: 1, step: 1 } },
]

/** A detached windowed session holding `resident` from `BASE` on, resolved through `history`. */
function windowed(resident: readonly SessionEvent[], history: SessionHistorySource, boundary?: SessionBoundaryState): Session {
  const id = SessionId('window')
  return Session.fromRestore(
    id,
    structuredClone([...resident]),
    { id, version: SESSION_FORMAT_VERSION, createdAt: 1 },
    history,
    { nodes: [], replaceGeneration: 0 },
    undefined,
    boundary,
  )
}

/** A resolver that refuses every stored read. */
const sealed = (): SessionHistorySource => ({
  firstSeq: BASE,
  eventAt: () => {
    throw new Error('stored read')
  },
})

function fail(ctx: Context, session: Session): Promise<RequestErrorAction> {
  return agentEvents(ctx, { session } as Agent).waterfall(
    'agent/request-error',
    { turn: 1, step: 1, provider: 'primary', failure: { message: 'primary unavailable', code: 'AUTH' }, retryPolicy: undefined, signal: new AbortController().signal },
    async () => undefined,
  )
}

const fallbacks = (session: Session) => session.eventsFrom(session.firstResidentSeq)
  .filter((event): event is Extract<SessionEvent, { type: 'model/fallback' }> => event.type === 'model/fallback')

describe('Model Route fallback over a windowed session', () => {
  it('advances inside the open step from the records of that step alone, without reading the stored prefix', async () => {
    const ctx = await boot()
    const session = windowed([...routed(ctx, BASE), ...openStep(BASE + 2)], sealed())
    const agent = { session } as Agent

    expect(await fail(ctx, session)).toEqual({ kind: 'retry' })
    const redirected = await agentEvents(ctx, agent).waterfall(
      'agent/request',
      { turn: 1, step: 1, signal: new AbortController().signal },
      () => Promise.resolve<LlmCallConfig>({ provider: 'primary', model: 'chat' }),
    )
    expect(redirected).toEqual({ provider: 'backup', model: 'chat' })
    // The route is exhausted: the step's own record advances no further.
    expect(await fail(ctx, session)).toBeUndefined()

    expect(fallbacks(session).map(event => event.data.to)).toEqual([{ provider: 'backup', model: 'chat' }])
    expect(session.historicalReadCount).toBe(0)
    await ctx.fiber.dispose()
  })

  it('reads only the stored profile and target a windowed session still needs', async () => {
    const ctx = await boot()
    const reads: number[] = []
    const stored = routed(ctx, 0)
    const session = windowed(openStep(BASE), {
      firstSeq: BASE,
      eventAt: (seq) => {
        reads.push(seq)
        return stored[seq]
      },
    }, {
      baseSeq: BASE,
      summary: { countByType: { 'model/profile': 1, 'model/target': 1 }, lastSeqByType: { 'model/profile': 0, 'model/target': 1 } },
    })

    expect(await fail(ctx, session)).toEqual({ kind: 'retry' })
    expect(fallbacks(session).map(event => event.data.to)).toEqual([{ provider: 'backup', model: 'chat' }])
    expect([...new Set(reads)].sort()).toEqual([0, 1])
    await ctx.fiber.dispose()
  })

  it('scans the whole window of a session that holds no step boundary', async () => {
    const ctx = await boot()
    const session = windowed(routed(ctx, BASE), sealed(), {
      baseSeq: BASE,
      summary: { countByType: { 'turn/end': 1 }, lastSeqByType: { 'turn/end': BASE - 1 } },
    })

    expect(await fail(ctx, session)).toEqual({ kind: 'retry' })
    expect(await fail(ctx, session)).toBeUndefined()

    expect(fallbacks(session).map(event => event.data.to)).toEqual([{ provider: 'backup', model: 'chat' }])
    expect(session.historicalReadCount).toBe(0)
    await ctx.fiber.dispose()
  })
})
