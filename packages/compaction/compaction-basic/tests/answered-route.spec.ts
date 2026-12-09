/**
 * The `compactionAnsweredRoute` host-only projection: the provider and model
 * of the latest `assistant/message`, kept across requests that end without a
 * reply, folded lazily from a log that predates its registration.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { answeredRouteProjectionDefinition } from '@deepseek-ai/dsh-compaction-basic/src/answered-route.ts'
import type { AnsweredRoute } from '@deepseek-ai/dsh-compaction-basic/src/answered-route.ts'

interface Bench {
  readonly ctx: Context
  readonly session: Session
  readonly route: { stateOf(session: Session): AnsweredRoute }
}

async function bench(): Promise<Bench> {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  const route = ctx.sessionProjections.registerHost(answeredRouteProjectionDefinition)
  return { ctx, session: Session.create(SessionId('answered')), route }
}

function answer(session: Session, provider: string, model: string): void {
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: `${provider}/${model}` }],
      source: { kind: 'model', provider, model },
    }),
  }, { surfaceOp: 'append' })
}

describe('compactionAnsweredRoute projection', () => {
  it('starts empty and records the route of the latest assistant message', async () => {
    const { session, route } = await bench()
    expect(route.stateOf(session)).toBeNull()
    answer(session, 'deepseek', 'chat')
    answer(session, 'deepseek', 'reasoner')
    expect(route.stateOf(session)).toEqual({ provider: 'deepseek', model: 'reasoner' })
  })

  it('keeps the answering route across events that carry no assistant message', async () => {
    const { session, route } = await bench()
    answer(session, 'deepseek', 'chat')
    const recorded = route.stateOf(session)
    session.append('request/header', { header: { config: { provider: 'switched', model: 'small' } }, reason: 'initial' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(route.stateOf(session)).toBe(recorded)
  })

  it('folds a log that predates its registration and advances on later events', async () => {
    const ctx = new Context()
    const session = Session.create(SessionId('late'))
    answer(session, 'deepseek', 'chat')
    await ctx.plugin(SessionProjectionRegistry)
    const route = ctx.sessionProjections.registerHost(answeredRouteProjectionDefinition)
    expect(route.stateOf(session)).toEqual({ provider: 'deepseek', model: 'chat' })
    answer(session, 'other', 'vision')
    expect(route.stateOf(session)).toEqual({ provider: 'other', model: 'vision' })
  })
})
