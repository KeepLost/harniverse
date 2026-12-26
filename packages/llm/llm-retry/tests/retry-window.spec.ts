/**
 * Retry scheduling over a windowed session: the retries a policy scheduled
 * before are read from the open step's own events, never from the stored prefix.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionBoundaryState, SessionEvent } from '@deepseek-ai/dsh-session'
import * as retry from '../src/index.ts'

/** First sequence a test window holds; everything below it stays in storage. */
const BASE = 5

const POLICY = resolveRetryPolicy({
  mode: 'normal',
  maxRetries: 2,
  retryableCodes: ['SERVER'],
  backoff: { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 },
}, 'window test policy')

async function boot(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(Object.assign((inner: Context) => { retry.apply(inner) }, { inject: retry.inject }))
  return ctx
}

/** A detached windowed session holding `resident` from `BASE` on, refusing every stored read. */
function windowed(resident: readonly SessionEvent[], boundary?: SessionBoundaryState): Session {
  const id = SessionId('window')
  return Session.fromRestore(
    id,
    structuredClone([...resident]),
    { id, version: SESSION_FORMAT_VERSION, createdAt: 1 },
    {
      firstSeq: BASE,
      eventAt: () => {
        throw new Error('stored read')
      },
    },
    { nodes: [], replaceGeneration: 0 },
    undefined,
    boundary,
  )
}

function fail(ctx: Context, session: Session): Promise<RequestErrorAction> {
  return agentEvents(ctx, { session } as Agent).waterfall(
    'agent/request-error',
    { turn: 1, step: 1, provider: 'mock', failure: { message: 'busy', code: 'SERVER' }, retryPolicy: POLICY, signal: new AbortController().signal },
    async () => undefined,
  )
}

const scheduled = (session: Session) => session.eventsFrom(session.firstResidentSeq)
  .filter((event): event is SessionEvent<'llm/retry'> => event.type === 'llm/retry')
  .map(event => event.data)

describe('provider-routed retry over a windowed session', () => {
  it.each([
    ['an open step', [{ type: 'turn/start', seq: BASE, time: 0, data: { turn: 1 } }, { type: 'step/start', seq: BASE + 1, time: 0, data: { turn: 1, step: 1 } }], undefined],
    ['no step boundary', [{ type: 'turn/start', seq: BASE, time: 0, data: { turn: 1 } }], {
      baseSeq: BASE,
      summary: { countByType: { 'turn/end': 1 }, lastSeqByType: { 'turn/end': BASE - 1 } },
    }],
  ] as const)('counts the retries of the step from the window it holds with %s', async (_case, resident, boundary) => {
    const ctx = await boot()
    const session = windowed(resident, boundary)

    expect(await fail(ctx, session)).toEqual({ kind: 'retry' })
    expect(await fail(ctx, session)).toEqual({ kind: 'retry' })
    // The policy's budget is spent: the third failure defers to downstream recovery.
    expect(await fail(ctx, session)).toBeUndefined()

    expect(scheduled(session).map(event => event.retry)).toEqual([1, 2])
    expect(new Set(scheduled(session).map(event => event.retryId)).size).toBe(1)
    expect(session.historicalReadCount).toBe(0)
    await ctx.fiber.dispose()
  })
})
