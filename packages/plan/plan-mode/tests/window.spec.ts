import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  SessionStore,
  type SessionEvent,
  type SessionHistorySource,
  type SessionTurnBoundary,
} from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'

const SECTION = 'Window plan mode instructions.'
const TO_DEFAULT = 'The user switched this session back to the default mode.'

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PlanModeController, { section: SECTION })
  return ctx
}

/** A real scoped agent context over one exact session, as the registry builds for a live agent. */
async function agentFor(ctx: Context, session: Session, id: string): Promise<Agent & { session: Session }> {
  const agent = {
    id: SessionId(id),
    session,
    options: {},
    inject(message: UserMessage) {
      session.append('user/message', message, { surfaceOp: 'append' })
    },
  } as unknown as Agent & { session: Session }
  let scoped!: Context
  await ctx.plugin(Object.assign((inner: Context) => { scoped = createScope(inner, agent).ctx }, {
    inject: ['tools'],
  }))
  ;(agent as { ctx?: Context }).ctx = scoped
  return agent
}

/** The plan guidance the system-prompt plane renders for `agent`. */
async function sectionFor(ctx: Context, agent: Agent): Promise<string> {
  const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent })
  return assembly.sections.find(section => section.name === 'plan:policy')?.text ?? ''
}

function header(session: Session): void {
  session.append('request/header', { header: { config: { provider: 'test', model: 'test-model' } }, reason: 'initial' })
}

/** The switch notices this plugin appended to the resident events of `session`. */
function notices(session: Session): string[] {
  return session.eventsFrom(session.firstResidentSeq).flatMap((event: SessionEvent) =>
    event.type === 'user/message' && event.data.source.kind === 'plugin' && event.data.source.plugin === 'plan-mode'
      ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : [])
      : [])
}

/** A completed turn that ran no request. */
function idleTurn(session: Session, turn: number): void {
  session.append('turn/start', { turn })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

/**
 * A session whose last selection follows its last request header: plan mode
 * was on when the model was last told, and was switched off in between.
 */
function selectionAfterHeader(ctx: Context, id: string): { source: Session; boundary: SessionTurnBoundary } {
  const source = ctx.sessions.create(SessionId(id))
  source.append('plan/mode', { active: true })
  header(source)
  source.append('plan/mode', { active: false })
  idleTurn(source, 1)
  return { source, boundary: source.turnBoundaryState() as SessionTurnBoundary }
}

/** The boundary a complete replay derives at the same completed turn, with no service state. */
function healedBoundary(id: string, source: Session, boundary: SessionTurnBoundary): SessionTurnBoundary {
  const healed = Session.create(SessionId(id), structuredClone(source.events)).boundaryStateAt(boundary.baseSeq)
  expect(healed?.contributors).toBeUndefined()
  return healed as SessionTurnBoundary
}

/** A resolver over `source` that serves `allowed` alone, records every request, and refuses anything else. */
function resolver(
  source: Session,
  boundary: SessionTurnBoundary,
  allowed: readonly number[],
  reads: number[],
): SessionHistorySource {
  return {
    firstSeq: boundary.baseSeq,
    eventAt: (seq) => {
      reads.push(seq)
      if (!allowed.includes(seq)) throw new Error(`stored read of event ${String(seq)}`)
      return source.eventAt(seq)
    },
  }
}

/** A resolver over `source` that serves everything and records every request. */
function openResolver(source: Session, boundary: SessionTurnBoundary, reads: number[]): SessionHistorySource {
  return {
    firstSeq: boundary.baseSeq,
    eventAt: (seq) => {
      reads.push(seq)
      return source.eventAt(seq)
    },
  }
}

/** Restore the window that opens at `boundary` and enter it unpublished. */
function restoreWindow(
  ctx: Context,
  id: string,
  boundary: SessionTurnBoundary,
  history: SessionHistorySource,
): Session {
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

/** A non-windowed twin holding the complete log of `source`. */
function twinOf(ctx: Context, id: string, source: Session): Session {
  return ctx.sessions.create(SessionId(id), { seed: structuredClone(source.events) })
}

describe('plan mode on a windowed session', () => {
  it('stores the mode its last header described while each completed turn is published', async () => {
    const ctx = await setup()
    const fresh = ctx.sessions.create(SessionId('plan-fresh-source'))
    idleTurn(fresh, 1)
    expect(fresh.turnBoundaryState()?.contributors).toEqual({ 'plan-mode': { atLastHeader: null } })
    const { boundary } = selectionAfterHeader(ctx, 'plan-fact-source')
    expect(boundary.contributors).toEqual({ 'plan-mode': { atLastHeader: true } })
  })

  it('answers a between-turn selection from the boundary state, reading only the latest stored event of each type', async () => {
    const ctx = await setup()
    const { source, boundary } = selectionAfterHeader(ctx, 'plan-source')
    const reads: number[] = []
    // The surface is empty: the header, the selection after it, and the closing turn end are the only reads.
    const window = restoreWindow(ctx, 'plan-window', boundary, resolver(source, boundary, [1, 2, 4], reads))
    const twin = twinOf(ctx, 'plan-twin', source)
    const windowAgent = await agentFor(ctx, window, 'plan-window-agent')
    const twinAgent = await agentFor(ctx, twin, 'plan-twin-agent')

    expect(ctx.planMode.get(windowAgent)).toEqual({ active: false })
    expect(await sectionFor(ctx, windowAgent)).toBe('')
    expect(await sectionFor(ctx, twinAgent)).toBe('')

    // The header described plan mode, so switching back to it narrates nothing.
    expect(ctx.planMode.set(windowAgent, true)).toBe('committed')
    expect(ctx.planMode.set(twinAgent, true)).toBe('committed')
    expect(notices(window)).toEqual(notices(twin))
    expect(await sectionFor(ctx, windowAgent)).toBe(SECTION)

    // Leaving it again is the switch the last header did not describe.
    expect(ctx.planMode.set(windowAgent, false)).toBe('committed')
    expect(ctx.planMode.set(twinAgent, false)).toBe('committed')
    expect(notices(window)).toEqual([TO_DEFAULT])
    expect(notices(twin)).toEqual([TO_DEFAULT])

    expect([...new Set(reads)].sort((left, right) => left - right)).toEqual([1, 2, 4])
    expect(window.historicalReadCount).toBeGreaterThanOrEqual(3)
  })

  it('lets a header logged inside the window see the stored selection before it', async () => {
    const ctx = await setup()
    const source = ctx.sessions.create(SessionId('plan-resident-source'))
    source.append('plan/mode', { active: true })
    idleTurn(source, 1)
    const boundary = source.turnBoundaryState() as SessionTurnBoundary
    const reads: number[] = []
    const window = restoreWindow(ctx, 'plan-resident', boundary, resolver(source, boundary, [0, 2], reads))
    const twin = twinOf(ctx, 'plan-resident-twin', source)
    const agent = await agentFor(ctx, window, 'plan-resident-agent')
    const twinAgent = await agentFor(ctx, twin, 'plan-resident-twin-agent')

    header(window)
    header(twin)
    expect(ctx.planMode.set(agent, false)).toBe('committed')
    expect(ctx.planMode.set(twinAgent, false)).toBe('committed')
    expect(notices(window)).toEqual([TO_DEFAULT])
    expect(notices(twin)).toEqual([TO_DEFAULT])

    // An open turn in the window queues the next selection, and the turn's end stores the header's mode.
    window.append('turn/start', { turn: 2 })
    twin.append('turn/start', { turn: 2 })
    expect(ctx.planMode.set(agent, true)).toBe('queued')
    expect(ctx.planMode.set(twinAgent, true)).toBe('queued')
    idleTurn(window, 3)
    expect(window.turnBoundaryState()?.contributors).toEqual({ 'plan-mode': { atLastHeader: true } })
    expect(reads.every(seq => [0, 2].includes(seq))).toBe(true)
  })

  it('folds the stored prefix when the boundary captured no state', async () => {
    const ctx = await setup()
    const { source, boundary: live } = selectionAfterHeader(ctx, 'plan-unstored-source')
    const boundary = healedBoundary('plan-healed', source, live)
    const reads: number[] = []
    const window = restoreWindow(ctx, 'plan-unstored', boundary, openResolver(source, boundary, reads))
    const twin = twinOf(ctx, 'plan-unstored-twin', source)
    const agent = await agentFor(ctx, window, 'plan-unstored-agent')
    const twinAgent = await agentFor(ctx, twin, 'plan-unstored-twin-agent')

    expect(ctx.planMode.set(agent, true)).toBe('committed')
    expect(ctx.planMode.set(twinAgent, true)).toBe('committed')
    expect(notices(window)).toEqual(notices(twin))
    expect(ctx.planMode.set(agent, false)).toBe('committed')
    expect(ctx.planMode.set(twinAgent, false)).toBe('committed')
    expect(notices(window)).toEqual([TO_DEFAULT])
    expect(notices(twin)).toEqual([TO_DEFAULT])
    // The header's mode was folded from the stored prefix up to that header.
    expect(reads).toContain(0)
    expect(window.checkpointState('plan-mode')).toBeUndefined()
  })

  it('folds the stored prefix when the boundary state names no header', async () => {
    const ctx = await setup()
    const { source, boundary: live } = selectionAfterHeader(ctx, 'plan-null-source')
    const boundary = healedBoundary('plan-null-healed', source, live)
    const reads: number[] = []
    const window = restoreWindow(ctx, 'plan-null', {
      ...boundary,
      contributors: { 'plan-mode': { atLastHeader: null } },
    }, openResolver(source, boundary, reads))
    const agent = await agentFor(ctx, window, 'plan-null-agent')

    expect(ctx.planMode.set(agent, true)).toBe('committed')
    expect(notices(window)).toEqual([])
    expect(ctx.planMode.set(agent, false)).toBe('committed')
    expect(notices(window)).toEqual([TO_DEFAULT])
    expect(reads).toContain(0)
  })
})
