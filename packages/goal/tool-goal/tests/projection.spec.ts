/**
 * The `goalToolTurn` host-only projection: the authority inputs of a Session's
 * open turn, folded lazily from the log and advanced live, reset at `turn/start`
 * and cleared at `turn/end`, checkpointed and restored like any unit.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { GoalId } from '@deepseek-ai/dsh-goal'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { HostProjection } from '@deepseek-ai/dsh-session-projection'
import { goalToolTurnProjectionDefinition } from '@deepseek-ai/dsh-tool-goal/src/projection.ts'
import type { GoalToolTurnState } from '@deepseek-ai/dsh-tool-goal/src/projection.ts'

const HUMAN: MessageSource = { kind: 'user' }
const goal = (id: string, revision: number, round: number): MessageSource =>
  ({ kind: 'goal', goalId: GoalId(id), revision, round })

async function bench(): Promise<{ ctx: Context; session: Session; turn: HostProjection<GoalToolTurnState> }> {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  const turn = ctx.sessionProjections.registerHost(goalToolTurnProjectionDefinition)
  return { ctx, session: Session.create(SessionId('goal-turn')), turn }
}

function start(session: Session, turn: number): SessionEvent {
  return session.append('turn/start', { turn })
}

function end(session: Session, turn: number): SessionEvent {
  return session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function message(session: Session, source: MessageSource): SessionEvent {
  return session.append('user/message', createUserMessage({ content: [], source }), { surfaceOp: 'append' })
}

describe('goalToolTurn projection', () => {
  it('is empty before the first turn, open after turn/start, and cleared by turn/end', async () => {
    const { session, turn } = await bench()
    expect(turn.stateOf(session)).toBeNull()
    start(session, 1)
    expect(turn.stateOf(session)).toEqual({ directHuman: false, goalRounds: [] })
    end(session, 1)
    expect(turn.stateOf(session)).toBeNull()
    // Messages committed between turns are not authority inputs of any turn.
    message(session, HUMAN)
    expect(turn.stateOf(session)).toBeNull()
  })

  it('records direct human input once and the distinct goal rounds in first-commit order', async () => {
    const { session, turn } = await bench()
    start(session, 1)
    const opened = turn.stateOf(session)
    message(session, HUMAN)
    const human = turn.stateOf(session)
    expect(human).toEqual({ directHuman: true, goalRounds: [] })
    message(session, HUMAN)
    expect(turn.stateOf(session)).toBe(human)
    message(session, goal('a', 1, 0))
    message(session, goal('b', 2, 3))
    // The same identity committed again adds nothing.
    const two = turn.stateOf(session)
    message(session, goal('a', 1, 0))
    expect(turn.stateOf(session)).toBe(two)
    expect(two).toEqual({
      directHuman: true,
      goalRounds: [{ goalId: 'a', revision: 1, round: 0 }, { goalId: 'b', revision: 2, round: 3 }],
    })
    expect(opened).not.toBe(human)
  })

  it('ignores other message sources and a malformed goal source', async () => {
    const { session, turn } = await bench()
    start(session, 1)
    const opened = turn.stateOf(session)
    message(session, { kind: 'plugin', plugin: 'goal-driver' })
    // A loaded goal source without a string id matches no goal.
    message(session, { kind: 'goal', revision: 1, round: 0 } as unknown as MessageSource)
    message(session, { kind: 'goal', goalId: 'a', revision: 'x', round: 0 } as unknown as MessageSource)
    expect(turn.stateOf(session)).toBe(opened)
  })

  it('resets the inputs at the next turn/start', async () => {
    const { session, turn } = await bench()
    start(session, 1)
    message(session, goal('a', 1, 0))
    end(session, 1)
    start(session, 2)
    expect(turn.stateOf(session)).toEqual({ directHuman: false, goalRounds: [] })
  })

  it('folds a log that predates its registration and advances on later events', async () => {
    const ctx = new Context()
    const session = Session.create(SessionId('late'))
    start(session, 1)
    message(session, HUMAN)
    await ctx.plugin(SessionProjectionRegistry)
    const turn = ctx.sessionProjections.registerHost(goalToolTurnProjectionDefinition)
    expect(turn.stateOf(session)).toEqual({ directHuman: true, goalRounds: [] })
    message(session, goal('a', 1, 0))
    expect(turn.stateOf(session)).toEqual({ directHuman: true, goalRounds: [{ goalId: 'a', revision: 1, round: 0 }] })
  })

  it('checkpoints its state and serves the same state after a hydrate', async () => {
    const { ctx, session, turn } = await bench()
    start(session, 1)
    const committed = message(session, goal('a', 1, 0))
    expect(turn.stateOf(session)).toEqual({ directHuman: false, goalRounds: [{ goalId: 'a', revision: 1, round: 0 }] })
    const rows = ctx.sessionProjections.checkpoint(session)
    expect(rows['goalToolTurn']).toEqual({
      ver: 1,
      seq: committed.seq,
      val: { directHuman: false, goalRounds: [{ goalId: 'a', revision: 1, round: 0 }] },
    })
    // A host-only unit contributes no client value to a cold read.
    expect(ctx.sessionProjections.restore(rows, [], session.seq).snapshot).toEqual({ asOfSeq: committed.seq, values: {} })
    expect(ctx.sessionProjections.snapshot(session).values).toEqual({})
    ctx.sessionProjections.hydrate(session, rows, [], session.seq)
    expect(turn.stateOf(session)).toEqual(rows['goalToolTurn']?.val)
  })

  it('stops reading once its registration is released', async () => {
    const { session, turn } = await bench()
    start(session, 1)
    turn.dispose()
    expect(() => turn.stateOf(session)).toThrow('session projection "goalToolTurn" is no longer registered')
  })
})
