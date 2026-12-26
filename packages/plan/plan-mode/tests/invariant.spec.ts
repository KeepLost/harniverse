import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as PlanModeInvariant from '@deepseek-ai/dsh-plan-mode/invariant'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry, { enabled: true })
  await ctx.plugin(PlanModeInvariant)
  return ctx
}

function event(active: unknown): SessionEvent {
  return { type: 'plan/mode', seq: 0, time: 0, data: { active } } as SessionEvent
}

function emitTurnStart(ctx: Context, session: Session): void {
  ctx.emit('session/event', session, {
    type: 'turn/start', seq: 0, time: 0,
    data: { turn: 1 },
  })
}

describe('plan-mode stream invariants', () => {
  it('accepts either boolean state', async () => {
    const ctx = await setup()
    const session = Session.create(SessionId('plan-state'))
    emitTurnStart(ctx, session)
    expect(() => { ctx.emit('session/event', session, event(true)) }).not.toThrow()
    expect(() => { ctx.emit('session/event', session, event(false)) }).not.toThrow()
    ctx.emit('session/event', session, {
      type: 'turn/end', seq: 3, time: 3, data: { turn: 1, reason: { kind: 'completed' } },
    })
  })

  it.each([42, 'plan', undefined])('rejects invalid durable plan state %j', async (active) => {
    const ctx = await setup()
    const session = Session.create(SessionId(`invalid-${String(active)}`))
    emitTurnStart(ctx, session)
    expect(() => { ctx.emit('session/event', session, event(active)) })
      .toThrow(/expected a boolean/)
  })

  it('accepts standalone plan state between turns (the idle immediate commit)', async () => {
    const ctx = await setup()
    expect(() => ctx.sessions.create().append('plan/mode', { active: true }))
      .not.toThrow()
  })

  it('ignores unrelated dispatches and session events', async () => {
    const ctx = await setup()
    const session = Session.create(SessionId('unrelated'))
    expect(() => {
      ctx.emit('tools/change')
      ctx.emit('session/event', session, {
        type: 'turn/start', seq: 0, time: 0, data: { turn: 1 },
      })
    }).not.toThrow()
  })

  it('rejects invalid existing state on late registration', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create()
    session.append('turn/start', { turn: 1 })
    session.append('plan/mode', { active: 'plan' as unknown as boolean })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.plugin(InvariantRegistry, { enabled: true })

    await expect(ctx.plugin(PlanModeInvariant).then(() => undefined)).rejects.toThrow(/expected a boolean/)
  })

  it('replays enclosed existing plan state through its closing boundary', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create()
    session.append('turn/start', { turn: 1 })
    session.append('plan/mode', { active: true })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.plugin(InvariantRegistry, { enabled: true })

    await expect(ctx.plugin(PlanModeInvariant).then(() => undefined)).resolves.toBeUndefined()
  })

  it('accepts standalone existing plan state on late registration', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    ctx.sessions.create().append('plan/mode', { active: true })
    await ctx.plugin(InvariantRegistry, { enabled: true })

    await expect(ctx.plugin(PlanModeInvariant).then(() => undefined)).resolves.toBeUndefined()
  })

  it('streams the stored prefix of a windowed session at creation and rejects an invalid stored state', async () => {
    const plain = new Context()
    await plain.plugin(SessionStore)
    const source = plain.sessions.create()
    source.append('turn/start', { turn: 1 })
    source.append('plan/mode', { active: 'plan' as unknown as boolean })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const boundary = source.turnBoundaryState()
    const ranges: [number, number][] = []
    const ctx = await setup()
    const sessionId = SessionId('plan-window')

    expect(() => {
      const window = ctx.sessions.prepare(sessionId, {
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
      const detach = ctx.sessions.enter(window)
      try {
        ctx.sessions.announce(window)
      } catch (error) {
        // A throwing creation listener rolls the attach back, as the creation effect does.
        detach()
        throw error
      }
    }).toThrow(/expected a boolean/)
    expect(ranges).toEqual([[0, boundary?.baseSeq ?? 0]])
    expect(ctx.sessions.get(sessionId)).toBeUndefined()
  })
})
