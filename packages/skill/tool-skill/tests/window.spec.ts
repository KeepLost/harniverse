import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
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
import AgentRegistry, { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as SkillFileSystem from '@deepseek-ai/dsh-skill-filesystem'
import * as toolSkill from '@deepseek-ai/dsh-tool-skill'

const signal = new AbortController().signal

/** The plugin beside a skill filesystem, a store, and the services its listeners resolve. */
async function setup(): Promise<{ ctx: Context; home: string }> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-tool-skill-window-'))
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(SkillFileSystem, { dshHome: join(home, '.dsh'), agentsHome: join(home, '.agents'), watch: false })
  await ctx.plugin(toolSkill)
  return { ctx, home }
}

async function release(world: { ctx: Context; home: string }): Promise<void> {
  await world.ctx.fiber.dispose()
  await rm(world.home, { recursive: true, force: true })
}

function skill(name: string, description: string) {
  return { name, description, source: 'runtime' as const, content: `${name} body.` }
}

/** An agent reduced to the session and scope the plugin reads; it carries no inbox to replay one. */
function agentFor(session: Session, id: string): Agent {
  return { id: SessionId(id), options: {}, session, ctx: new Context() } as unknown as Agent
}

/** A contribution as the model and the log see it: its payload, not its identity. */
/** The skill names a catalog contribution carries. */
function entries(source: unknown): string[] {
  return (source as { entries: { name: string }[] } | undefined)?.entries.map(entry => entry.name) ?? []
}

function payload(message: UserMessage) {
  return { content: message.content, source: message.source }
}

function user(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** The plugin's pre-step contribution for one entering step. */
async function propose(ctx: Context, agent: Agent): Promise<UserMessage[]> {
  const decision = await agentEvents(ctx, agent).waterfall(
    'agent/pre-step',
    { messages: [], turn: 2, step: 1, signal },
    () => Promise.resolve({ kind: 'enter' as const, messages: [] as UserMessage[] }),
  )
  if (decision.kind === 'reject') throw new Error('expected an entering step')
  return decision.messages
}

function request(ctx: Context, agent: Agent): Promise<{ provider: string; model: string }> {
  return agentEvents(ctx, agent).waterfall(
    'agent/request',
    { turn: 2, step: 1, signal },
    () => Promise.resolve({ provider: 'mock', model: 'mock' }),
  )
}

/** The newest resident catalog of one session. */
function newestCatalog(session: Session) {
  const newest = session.eventsFrom(session.firstResidentSeq).findLast((event: SessionEvent) =>
    event.type === 'user/message' && event.data.source.kind === 'skill-catalog')
  return newest?.type === 'user/message' ? payload(newest.data) : undefined
}

/** A completed turn whose step published whatever catalog the plugin owed. */
async function publishTurn(ctx: Context, session: Session): Promise<SessionTurnBoundary> {
  session.append('turn/start', { turn: 1 })
  session.append('user/message', user('first'), { surfaceOp: 'append' })
  for (const message of await propose(ctx, agentFor(session, 'catalog-source-agent'))) {
    session.append('user/message', message, { surfaceOp: 'append' })
  }
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return session.turnBoundaryState() as SessionTurnBoundary
}

/** One compaction replacement shadowing the whole current surface. */
function shadowSurface(session: Session): void {
  const nodes = [...session.surface.nodes]
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'compacted history' }],
    source: { kind: 'plugin', plugin: 'compact' },
  }), {
    surfaceOp: { op: 'replace', start: nodes[0]!, end: nodes.at(-1)! },
    sourceEventSeqs: nodes,
  })
}

/** The boundary a complete replay derives at the same completed turn, with no service state. */
function healedBoundary(id: string, source: Session, boundary: SessionTurnBoundary): SessionTurnBoundary {
  const healed = Session.create(SessionId(id), structuredClone(source.events)).boundaryStateAt(boundary.baseSeq)
  expect(healed?.contributors).toBeUndefined()
  return healed as SessionTurnBoundary
}

/** A resolver over `source` that serves surface nodes alone, records every request, and refuses anything else. */
function resolver(source: Session, boundary: SessionTurnBoundary, reads: number[]): SessionHistorySource {
  const nodes = boundary.surface.nodes
  return {
    firstSeq: boundary.baseSeq,
    eventAt: (seq) => {
      reads.push(seq)
      if (!nodes.includes(seq)) throw new Error(`stored read of event ${String(seq)} outside the surface`)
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

describe('dsh-tool-skill on a windowed session', () => {
  it('stores the published fact while each completed turn is published', async () => {
    const world = await setup()
    const { ctx } = world
    const source = ctx.sessions.create(SessionId('catalog-fact-source'))
    const empty = await publishTurn(ctx, source)
    expect(empty.contributors).toEqual({ 'tool-skill': false })
    ctx.skills.register(skill('late-skill', 'Late skill'))
    source.append('turn/start', { turn: 2 })
    source.append('turn/end', { turn: 2, reason: { kind: 'blocked' } })
    expect(source.turnBoundaryState()?.contributors).toEqual({ 'tool-skill': false })
    for (const message of await propose(ctx, agentFor(source, 'catalog-fact-agent'))) {
      source.append('user/message', message, { surfaceOp: 'append' })
    }
    source.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    expect(source.turnBoundaryState()?.contributors).toEqual({ 'tool-skill': true })
    await release(world)
  })

  it('publishes a first catalog after a boundary that published none, reading nothing but the surface', async () => {
    const world = await setup()
    const { ctx } = world
    const source = ctx.sessions.create(SessionId('catalog-quiet-source'))
    const boundary = await publishTurn(ctx, source)
    expect(boundary.contributors).toEqual({ 'tool-skill': false })
    ctx.skills.register(skill('first-skill', 'First skill'))
    const reads: number[] = []
    const window = restoreWindow(ctx, 'catalog-quiet', boundary, resolver(source, boundary, reads))
    const twin = twinOf(ctx, 'catalog-quiet-twin', source)
    expect(window.checkpointState('tool-skill')).toBe(false)

    const owed = await propose(ctx, agentFor(window, 'catalog-quiet-agent'))

    expect(owed.map(payload)).toEqual((await propose(ctx, agentFor(twin, 'catalog-quiet-twin-agent'))).map(payload))
    expect(owed[0]?.source).toMatchObject({ kind: 'skill-catalog', form: 'catalog' })
    expect(entries(owed[0]?.source)).toEqual(['first-skill'])
    expect(owed[0]?.source).not.toHaveProperty('update')
    expect(reads.every(seq => boundary.surface.nodes.includes(seq))).toBe(true)
    await release(world)
  })

  it('serves the step and request boundaries from the boundary state and the surface alone', async () => {
    const world = await setup()
    const { ctx } = world
    ctx.skills.register(skill('first-skill', 'First skill'))
    const source = ctx.sessions.create(SessionId('catalog-source'))
    const boundary = await publishTurn(ctx, source)
    expect(boundary.contributors).toEqual({ 'tool-skill': true })
    const reads: number[] = []
    const window = restoreWindow(ctx, 'catalog-window', boundary, resolver(source, boundary, reads))
    const twin = twinOf(ctx, 'catalog-twin', source)
    const windowAgent = agentFor(window, 'catalog-window-agent')
    const twinAgent = agentFor(twin, 'catalog-twin-agent')

    // The visible catalog still matches the registry: the step owes nothing.
    const windowOwed = await propose(ctx, windowAgent)
    expect(windowOwed.map(payload)).toEqual((await propose(ctx, twinAgent)).map(payload))
    expect(windowOwed).toEqual([])
    expect(reads.length).toBe(boundary.surface.nodes.length)
    const settled = reads.length

    // A changed registry owes the same replacement catalog on both sessions.
    ctx.skills.register(skill('second-skill', 'Second skill'))
    const [update, ...rest] = await propose(ctx, windowAgent)
    expect(rest).toEqual([])
    expect(payload(update!)).toEqual(payload((await propose(ctx, twinAgent))[0]!))
    expect(update?.source).toMatchObject({ kind: 'skill-catalog', update: true })
    expect(entries(update?.source))
      .toEqual(['first-skill', 'second-skill'])
    for (const session of [window, twin]) session.append('user/message', update!, { surfaceOp: 'append' })

    // Once compaction shadows every catalog, the request boundary republishes the same one.
    shadowSurface(window)
    shadowSurface(twin)
    await request(ctx, windowAgent)
    await request(ctx, twinAgent)
    expect(newestCatalog(window)).toEqual(newestCatalog(twin))
    expect(newestCatalog(window)?.source).toMatchObject({ kind: 'skill-catalog', update: true })
    expect(entries(newestCatalog(window)?.source))
      .toEqual(['first-skill', 'second-skill'])

    // No boundary read a stored event beyond the surface.
    expect(reads).toHaveLength(settled)
    expect(window.historicalReadCount).toBe(settled)
    expect(twin.historicalReadCount).toBe(0)
    await release(world)
  })

  it('folds the stored prefix when the boundary captured no state', async () => {
    const world = await setup()
    const { ctx } = world
    ctx.skills.register(skill('first-skill', 'First skill'))
    const source = ctx.sessions.create(SessionId('catalog-unstored-source'))
    const live = await publishTurn(ctx, source)
    const boundary = healedBoundary('catalog-healed', source, live)
    const window = restoreWindow(ctx, 'catalog-unstored', boundary, {
      firstSeq: boundary.baseSeq,
      eventAt: seq => source.eventAt(seq),
    })
    const twin = twinOf(ctx, 'catalog-unstored-twin', source)
    const agent = agentFor(window, 'catalog-unstored-agent')
    expect(await propose(ctx, agent)).toEqual([])

    shadowSurface(window)
    shadowSurface(twin)
    await request(ctx, agent)
    await request(ctx, agentFor(twin, 'catalog-unstored-twin-agent'))

    expect(newestCatalog(window)).toEqual(newestCatalog(twin))
    expect(newestCatalog(window)?.source).toMatchObject({ update: true })
    // The published fact was folded from the stored prefix, not carried by the boundary.
    expect(window.checkpointState('tool-skill')).toBeUndefined()
    expect(window.historicalReadCount).toBeGreaterThanOrEqual(boundary.baseSeq)
    await release(world)
  })
})
