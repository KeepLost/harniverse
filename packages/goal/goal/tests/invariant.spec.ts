import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  GoalId,
  type GoalSnapshotChangeMeta,
} from '@deepseek-ai/dsh-goal'
import * as GoalInvariantCompanion from '@deepseek-ai/dsh-goal/invariant'
import InvariantRegistry, { InvariantError } from '@deepseek-ai/dsh-invariants'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'

const change: GoalSnapshotChangeMeta = {
  kind: 'goal/change',
  version: 1,
  operation: 'create',
  goal: {
    id: GoalId('goal-invariant'),
    revision: 1,
    objective: 'check the stream',
    phase: 'active',
    maxGoalRounds: 2,
  },
  roundsStarted: 0,
  createdAt: 1,
  updatedAt: 1,
}

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry, { enabled: true })
  await ctx.plugin(GoalInvariantCompanion)
  return ctx
}

describe('goal stream invariants', () => {
  it('accepts canonical goal snapshots and sequential admitted rounds', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create(SessionId('goal-invariant-valid'))
    session.append('goal/change', change)
    session.append('turn/start', { turn: 1 })
    expect(() => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'continue' }],
        source: { kind: 'goal', goalId: change.goal.id, revision: 1, round: 1 },
      }), { surfaceOp: 'append' })
    }).not.toThrow()
  })

  it('rejects a malformed goal change before committing it and keeps the fold reusable', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create(SessionId('goal-invariant-invalid'))
    expect(() => {
      session.append('goal/change', { ...change, extra: true } as never)
    }).toThrow(expect.objectContaining<Partial<InvariantError>>({
      code: 'INVARIANT',
      packageName: '@deepseek-ai/dsh-goal',
    }))
    expect(session.seq).toBe(0)
    expect(() => {
      session.append('goal/change', change)
    }).not.toThrow()
  })

  it('reconstructs an existing durable goal before checking later rounds', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('goal-invariant-late-load'))
    session.append('goal/change', change)

    await ctx.plugin(InvariantRegistry, { enabled: true })
    await ctx.plugin(GoalInvariantCompanion)
    session.append('turn/start', { turn: 1 })
    expect(() => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'continue after load' }],
        source: { kind: 'goal', goalId: change.goal.id, revision: 1, round: 1 },
      }), { surfaceOp: 'append' })
    }).not.toThrow()
  })

  it('folds the stored prefix of a windowed session through one stream and checks resident rounds against it', async () => {
    const plain = new Context()
    await plain.plugin(SessionStore)
    const source = plain.sessions.create(SessionId('goal-invariant-stream-source'))
    source.append('goal/change', change)
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const boundary = source.turnBoundaryState()
    const ranges: [number, number][] = []
    const ctx = await setup()
    const sessionId = SessionId('goal-invariant-window')
    const session = ctx.sessions.prepare(sessionId, {
      seed: [],
      meta: { id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: 1 },
      seedSource: 'persistence',
      history: {
        firstSeq: boundary?.baseSeq ?? 0,
        eventAt: () => { throw new Error('a stream resolves no stored event one by one') },
        readRange: (from: number, to: number, visit: (event: SessionEvent) => void) => {
          ranges.push([from, to])
          for (let seq = from; seq < to; seq += 1) visit(source.eventAt(seq)!)
        },
      },
      surface: boundary?.surface ?? { nodes: [], replaceGeneration: 0 },
      ...boundary === undefined ? {} : { boundary },
    })
    onTestFinished(ctx.sessions.enter(session))
    ctx.sessions.announce(session)
    const round = (round: number) => createUserMessage({
      content: [{ type: 'text', text: 'continue after resume' }],
      source: { kind: 'goal', goalId: change.goal.id, revision: 1, round },
    })
    session.append('turn/start', { turn: 2 })

    // The streamed goal admits its first round only; the second is not next.
    expect(() => { session.append('user/message', round(2), { surfaceOp: 'append' }) })
      .toThrow(/is not the next admitted round/)
    expect(() => { session.append('user/message', round(1), { surfaceOp: 'append' }) }).not.toThrow()
    expect(ranges).toEqual([[0, boundary?.baseSeq ?? 0]])
  })
})
