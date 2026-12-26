import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  SessionStore,
  type SessionHistorySource,
  type SessionTurnBoundary,
} from '@deepseek-ai/dsh-session'
import GoalService, { GoalId } from '@deepseek-ai/dsh-goal'
import type { GoalRef, GoalSnapshot } from '@deepseek-ai/dsh-goal'
import { emptyGoalFoldState, restoreGoalFoldState, storeGoalFoldState } from '../src/fold.ts'
import type { GoalFoldState } from '../src/fold.ts'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return { ...actual, randomUUID: vi.fn(actual.randomUUID) }
})

const UUID = '00000000-0000-4000-8000-000000000001'
const GOAL_ID = GoalId(`goal-${UUID}`)
const DUPLICATE = 'goal create requires a fresh active revision-one goal with zero rounds'

async function harness(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(GoalService)
  return ctx
}

/** A registered agent reduced to the identity and session the service reads. */
function agentFor(ctx: Context, session: Session): Agent {
  const agent = { id: session.id, options: {}, session, ctx: new Context() } as unknown as Agent
  ctx.agents.register(agent)
  return agent
}

/** One admitted goal round as a balanced turn. */
function appendRound(session: Session, turn: number, ref: GoalRef, round: number): void {
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `round ${round}` }],
    source: { kind: 'goal', goalId: ref.id, revision: ref.revision, round },
  }), { surfaceOp: 'append' })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

/** A boundary with `value` stored for the goal service over the summary a complete replay derives. */
function boundaryWith(id: string, source: Session, boundary: SessionTurnBoundary, value: unknown): SessionTurnBoundary {
  const healed = Session.create(SessionId(id), structuredClone(source.events))
    .boundaryStateAt(boundary.baseSeq) as SessionTurnBoundary
  return { ...healed, contributors: { goal: value } }
}

/** A live session whose window opens at `boundary`. */
function liveWindow(ctx: Context, id: string, boundary: SessionTurnBoundary, history: SessionHistorySource): Session {
  const sessionId = SessionId(id)
  const session = ctx.sessions.prepare(sessionId, {
    seed: [],
    meta: { id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: 1 },
    seedSource: 'persistence',
    history,
    surface: boundary.surface,
    boundary,
  })
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return session
}

/** A live unpublished session whose window opens at `boundary`: nothing is validated or projected for it. */
function unannouncedWindow(ctx: Context, id: string, boundary: SessionTurnBoundary, history: SessionHistorySource): Session {
  const sessionId = SessionId(id)
  const window = ctx.sessions.prepare(sessionId, {
    seed: [],
    meta: { id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: 1 },
    seedSource: 'persistence',
    history,
    surface: boundary.surface,
    boundary,
  })
  ctx.sessions.enter(window)
  return window
}

/** A resolver that refuses every stored read, proving the window needs none. */
function sealedResolver(boundary: SessionTurnBoundary, reads: { count: number }): SessionHistorySource {
  return {
    firstSeq: boundary.baseSeq,
    eventAt: () => {
      reads.count += 1
      throw new Error('stored read')
    },
  }
}

/**
 * A resolver over `source` that serves and records every request until
 * {@link seal} is called, and refuses them all afterwards.
 */
function sealableResolver(
  source: Session,
  boundary: SessionTurnBoundary,
): { history: SessionHistorySource; seal: () => void; reads: number[] } {
  const reads: number[] = []
  let sealed = false
  return {
    reads,
    history: {
      firstSeq: boundary.baseSeq,
      eventAt: (seq) => {
        reads.push(seq)
        if (sealed) throw new Error('stored read')
        return source.eventAt(seq)
      },
    },
    seal: () => {
      sealed = true
      reads.length = 0
    },
  }
}

/** A session holding a created goal with one admitted round, and its completed-turn boundary. */
function sourceWithGoal(ctx: Context, later: number): { source: Session; boundary: SessionTurnBoundary; created: GoalRef } {
  vi.mocked(randomUUID).mockReturnValueOnce(UUID)
  const source = ctx.sessions.create(SessionId('goal-source'))
  const agent = agentFor(ctx, source)
  const now = vi.spyOn(Date, 'now').mockReturnValue(later)
  const created = ctx.goals.create(agent, { objective: 'ship it', maxGoalRounds: 3 })
  appendRound(source, 1, created, 1)
  now.mockRestore()
  return { source, boundary: source.turnBoundaryState() as SessionTurnBoundary, created }
}

/** A non-windowed twin holding the complete log of `source`. */
function twinOf(ctx: Context, id: string, source: Session): Session {
  return ctx.sessions.create(SessionId(id), { seed: structuredClone(source.events) })
}

describe('goal fold boundary state', () => {
  it('round-trips a current goal, a cleared tombstone, and an empty state', () => {
    const goal: GoalSnapshot = {
      id: GOAL_ID,
      revision: 2,
      objective: 'ship it',
      phase: 'blocked',
      blockedReason: { code: 'policy', message: 'blocked by policy' },
      maxGoalRounds: 5,
    }
    const current: GoalFoldState = {
      goal,
      roundsStarted: 2,
      createdAt: 10,
      updatedAt: 20,
      lastRef: { id: goal.id, revision: 2 },
      seenGoalIds: new Set([goal.id]),
    }
    const cleared: GoalFoldState = {
      goal: undefined,
      roundsStarted: 0,
      createdAt: undefined,
      updatedAt: undefined,
      lastRef: { id: goal.id, revision: 3 },
      seenGoalIds: new Set([goal.id]),
    }
    const stored = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

    expect(restoreGoalFoldState(stored(storeGoalFoldState(current)))).toEqual(current)
    expect(restoreGoalFoldState(stored(storeGoalFoldState(cleared)))).toEqual(cleared)
    expect(restoreGoalFoldState(storeGoalFoldState(emptyGoalFoldState()))).toEqual(emptyGoalFoldState())
  })

  it.each([
    ['a non-record', 42],
    ['an unknown field', { roundsStarted: 0, seenGoalIds: [], extra: true }],
    ['a missing seen-goal list', { roundsStarted: 0 }],
    ['an empty seen goal id', { roundsStarted: 0, seenGoalIds: [''] }],
    ['a fractional round count', { roundsStarted: 1.5, seenGoalIds: [] }],
    ['a malformed goal', { roundsStarted: 0, seenGoalIds: [], goal: { id: GOAL_ID } }],
    ['a malformed tombstone', { roundsStarted: 0, seenGoalIds: [], lastRef: { id: GOAL_ID } }],
    ['a negative creation time', { roundsStarted: 0, seenGoalIds: [], createdAt: -1 }],
    ['a non-numeric update time', { roundsStarted: 0, seenGoalIds: [], updatedAt: 'soon' }],
  ])('rejects %s', (_case, value) => {
    expect(restoreGoalFoldState(value)).toBeUndefined()
  })
})

describe('goal service on a windowed session', () => {
  it('stores the fold while a completed turn of a session it folded is published', async () => {
    const ctx = await harness()
    const untouched = ctx.sessions.create(SessionId('goal-untouched'))
    untouched.append('turn/start', { turn: 1 })
    untouched.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(untouched.turnBoundaryState()?.contributors?.goal).toBeUndefined()

    const { boundary } = sourceWithGoal(ctx, Date.now())
    expect(boundary.contributors?.goal).toMatchObject({ goal: { id: GOAL_ID }, roundsStarted: 1, seenGoalIds: [GOAL_ID] })
  })

  it('restores the fold from the boundary state, reading nothing stored', async () => {
    const ctx = await harness()
    const later = Date.now() + 60_000
    const { source, boundary } = sourceWithGoal(ctx, later)
    const reads = { count: 0 }
    const window = unannouncedWindow(ctx, 'goal-window', boundary, sealedResolver(boundary, reads))
    const twin = twinOf(ctx, 'goal-twin', source)
    const agent = agentFor(ctx, window)

    expect(ctx.goals.get(agent)).toEqual(ctx.goals.get(agentFor(ctx, twin)))
    expect(ctx.goals.get(agent)).toMatchObject({ roundsStarted: 1, updatedAt: later, activation: 'disarmed' })
    expect(reads.count).toBe(0)
    expect(window.historicalReadCount).toBe(0)
  })

  it('serves later mutations from the resident window alone', async () => {
    const ctx = await harness()
    const later = Date.now() + 60_000
    const { source, boundary, created } = sourceWithGoal(ctx, later)
    const resolver = sealableResolver(source, boundary)
    const window = liveWindow(ctx, 'goal-mutation-window', boundary, resolver.history)
    const twin = twinOf(ctx, 'goal-mutation-twin', source)
    const agent = agentFor(ctx, window)
    const twinAgent = agentFor(ctx, twin)
    // The package invariant validated the whole stream once while the session was created.
    const validated = window.historicalReadCount
    expect(validated).toBeGreaterThanOrEqual(boundary.baseSeq)
    resolver.seal()
    const now = vi.spyOn(Date, 'now').mockReturnValue(later - 60_000)

    expect(ctx.goals.get(agent)).toEqual(ctx.goals.get(twinAgent))

    // The restored budget admits a resume, and a later round counts on from the restored tally.
    const resumed = ctx.goals.resume(agent, created)
    expect(resumed).toEqual(ctx.goals.resume(twinAgent, created))
    appendRound(window, 2, resumed, 2)
    appendRound(twin, 2, resumed, 2)
    expect(ctx.goals.get(agent)).toEqual(ctx.goals.get(twinAgent))
    expect(ctx.goals.get(agent)?.roundsStarted).toBe(2)

    // The restored update time still bounds later mutations, and the restored
    // goal ids still refuse a repeated identity after a clear.
    now.mockReturnValue(later - 30_000)
    const ref = { id: resumed.id, revision: resumed.revision }
    expect(ctx.goals.clear(agent, ref)).toEqual(ctx.goals.clear(twinAgent, ref))
    vi.mocked(randomUUID).mockReturnValueOnce(UUID)
    vi.mocked(randomUUID).mockReturnValueOnce(UUID)
    expect(() => { ctx.goals.create(agent, { objective: 'again' }) }).toThrow(DUPLICATE)
    expect(() => { ctx.goals.create(twinAgent, { objective: 'again' }) }).toThrow(DUPLICATE)
    now.mockRestore()

    expect(resolver.reads).toEqual([])
    expect(window.historicalReadCount).toBe(validated)
  })

  it('carries a cleared state, tombstone included, to the boundary the window completes', async () => {
    const ctx = await harness()
    const { source, boundary, created } = sourceWithGoal(ctx, Date.now())
    const resolver = sealableResolver(source, boundary)
    const window = liveWindow(ctx, 'goal-clear-window', boundary, resolver.history)
    resolver.seal()
    const agent = agentFor(ctx, window)
    ctx.goals.clear(agent, created)
    window.append('turn/start', { turn: 2 })
    window.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const cleared = window.turnBoundaryState() as SessionTurnBoundary
    expect(cleared.contributors?.goal)
      .toMatchObject({ roundsStarted: 0, lastRef: { id: created.id, revision: 2 }, seenGoalIds: [GOAL_ID] })

    const nextReads = { count: 0 }
    const next = unannouncedWindow(ctx, 'goal-next-window', cleared, sealedResolver(cleared, nextReads))
    expect(ctx.goals.get(agentFor(ctx, next))).toBeUndefined()
    expect(resolver.reads).toEqual([])
    expect(nextReads.count).toBe(0)
  })

  it('folds the stored prefix when the boundary captured no state', async () => {
    const ctx = await harness()
    const { source, boundary: live, created } = sourceWithGoal(ctx, Date.now())
    const boundary = boundaryWith('goal-healed', source, live, undefined)
    const reads = { count: 0 }
    const window = liveWindow(ctx, 'goal-unstored', boundary, {
      firstSeq: boundary.baseSeq,
      eventAt: (seq) => {
        reads.count += 1
        return source.eventAt(seq)
      },
    })
    const twin = twinOf(ctx, 'goal-unstored-twin', source)
    const agent = agentFor(ctx, window)
    const twinAgent = agentFor(ctx, twin)
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)

    expect(ctx.goals.get(agent)).toEqual(ctx.goals.get(twinAgent))
    expect(ctx.goals.resume(agent, created)).toEqual(ctx.goals.resume(twinAgent, created))
    now.mockRestore()
    expect(reads.count).toBeGreaterThanOrEqual(boundary.baseSeq)
    // The turn the window completes stores the fold for its own boundary.
    window.append('turn/start', { turn: 2 })
    window.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    expect(window.turnBoundaryState()?.contributors?.goal).toMatchObject({ goal: { id: GOAL_ID } })
  })

  it('folds the stored prefix when the stored state is not one this package wrote', async () => {
    const ctx = await harness()
    const { source, boundary: live } = sourceWithGoal(ctx, Date.now())
    const boundary = boundaryWith('goal-malformed', source, live, { roundsStarted: 'many', seenGoalIds: [GOAL_ID] })
    const reads = { count: 0 }
    const window = liveWindow(ctx, 'goal-malformed-window', boundary, {
      firstSeq: boundary.baseSeq,
      eventAt: (seq) => {
        reads.count += 1
        return source.eventAt(seq)
      },
    })
    const twin = twinOf(ctx, 'goal-malformed-twin', source)

    expect(ctx.goals.get(agentFor(ctx, window))).toEqual(ctx.goals.get(agentFor(ctx, twin)))
    expect(window.historicalReadCount).toBeGreaterThanOrEqual(boundary.baseSeq)
  })
})
