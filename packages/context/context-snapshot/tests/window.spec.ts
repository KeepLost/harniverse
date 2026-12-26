import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  SessionStore,
  type SessionHistorySource,
  type SessionTurnBoundary,
} from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ContextSnapshot from '@deepseek-ai/dsh-context-snapshot'

const SOURCE = '@deepseek-ai/dsh-context-snapshot'
const COMPLETE = 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.'
const PARTIAL = 'Current runtime context has some updates.'
const CLEARED = 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.'
const POLICY = 'Mode: read-only.'
const DANGER = 'Mode: danger-full-access.'

/** A store with one switchable runtime-context section and the plugin under test. */
async function harness(): Promise<{ ctx: Context; setPolicy: (text: string) => void }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(AgentRegistry)
  let policy = POLICY
  ctx.systemPrompt.context({ name: 'policy', order: 0, text: () => policy })
  await ctx.plugin(ContextSnapshot)
  return { ctx, setPolicy: (text) => { policy = text } }
}

/** An agent reduced to the session the plugin reads; it carries no inbox to replay one. */
function agentFor(session: Session, id: string): Agent {
  return { id: SessionId(id), options: {}, session } as unknown as Agent
}

/** The plugin's pre-step contribution for one entering step. */
async function preStep(ctx: Context, agent: Agent): Promise<UserMessage[]> {
  const decision = await agentEvents(ctx, agent).waterfall(
    'agent/pre-step',
    { messages: [], turn: 3, step: 1, signal: new AbortController().signal },
    () => Promise.resolve({ kind: 'enter' as const, messages: [] as UserMessage[] }),
  )
  if (decision.kind === 'reject') throw new Error('expected an entering step')
  return decision.messages
}

/** The plugin's request-boundary pass over one request configuration. */
function request(ctx: Context, agent: Agent): Promise<{ provider: string; model: string }> {
  return agentEvents(ctx, agent).waterfall(
    'agent/request',
    { turn: 3, step: 1, signal: new AbortController().signal },
    () => Promise.resolve({ provider: 'mock', model: 'mock' }),
  )
}

/** A contribution as the model and the log see it: its payload, not its identity. */
function payload(message: UserMessage) {
  return { content: message.content, source: message.source }
}

/** The newest resident owned record of one session. */
function newestOwnedRecord(session: Session) {
  const owned = session.eventsFrom(session.firstResidentSeq).flatMap(event =>
    event.type === 'user/message' && event.data.source.kind === 'plugin' && event.data.source.plugin === SOURCE
      ? [event]
      : [])
  const newest = owned.at(-1)
  return newest?.type === 'user/message' ? payload(newest.data) : undefined
}

function user(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** A completed turn whose single step published the snapshot the plugin owed. */
async function publishTurn(ctx: Context, session: Session, turn: number, prompt: string): Promise<void> {
  session.append('turn/start', { turn })
  session.append('user/message', user(prompt), { surfaceOp: 'append' })
  for (const message of await preStep(ctx, agentFor(session, 'snapshot-source-agent'))) {
    session.append('user/message', message, { surfaceOp: 'append' })
  }
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

/** A completed turn with no step, so its boundary carries whatever was published before it. */
function idleTurn(session: Session, turn: number): void {
  session.append('turn/start', { turn })
  session.append('turn/end', { turn, reason: { kind: 'blocked' } })
}

/** A compaction replacement shadowing every surface node from `from` on. */
function shadowTail(session: Session, from: number): void {
  const nodes = session.surface.nodes
  const shadowed = nodes.slice(nodes.indexOf(from))
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'compacted history' }],
    source: { kind: 'plugin', plugin: 'test-compaction' },
  }), {
    surfaceOp: { op: 'replace', start: shadowed[0]!, end: shadowed.at(-1)! },
    sourceEventSeqs: shadowed,
  })
}

/** A resolver over `source` that serves only surface nodes and records every requested sequence. */
function surfaceResolver(
  source: Session,
  boundary: SessionTurnBoundary,
  reads: number[],
): SessionHistorySource {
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
function restoreWindow(ctx: Context, id: string, boundary: SessionTurnBoundary, history: SessionHistorySource): Session {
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

/** The boundary a complete replay of `source` derives at its last completed turn, with no service state. */
function healedBoundary(source: Session): SessionTurnBoundary {
  const live = source.turnBoundaryState()
  const boundary = Session.create(SessionId('snapshot-healed'), structuredClone(source.events))
    .boundaryStateAt(live?.baseSeq ?? 0)
  expect(boundary?.contributors).toBeUndefined()
  return boundary as SessionTurnBoundary
}

describe('context-snapshot on a windowed session', () => {
  it('stores the published fact while each completed turn is published', async () => {
    const { ctx } = await harness()
    const source = ctx.sessions.create(SessionId('snapshot-fact-source'))
    idleTurn(source, 1)
    expect(source.turnBoundaryState()?.contributors).toEqual({ 'context-snapshot': false })
    await publishTurn(ctx, source, 2, 'first')
    expect(source.turnBoundaryState()?.contributors).toEqual({ 'context-snapshot': true })
  })

  it('owes a first snapshot after a boundary that published nothing, reading nothing but the surface', async () => {
    const { ctx } = await harness()
    const source = ctx.sessions.create(SessionId('snapshot-quiet-source'))
    source.append('turn/start', { turn: 1 })
    source.append('user/message', user('quiet'), { surfaceOp: 'append' })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const boundary = source.turnBoundaryState() as SessionTurnBoundary
    const reads: number[] = []
    const window = restoreWindow(ctx, 'snapshot-quiet', boundary, surfaceResolver(source, boundary, reads))
    expect(window.checkpointState('context-snapshot')).toBe(false)

    const owed = await preStep(ctx, agentFor(window, 'snapshot-quiet-agent'))

    expect(owed.map(message => (message.content[0] as { text: string }).text)).toEqual([`${COMPLETE}\n\n${POLICY}`])
    expect(reads.every(seq => boundary.surface.nodes.includes(seq))).toBe(true)
  })

  it('serves the step and request boundaries from the boundary state and the surface alone', async () => {
    const { ctx, setPolicy } = await harness()
    const source = ctx.sessions.create(SessionId('snapshot-window-source'))
    await publishTurn(ctx, source, 1, 'first')
    setPolicy(DANGER)
    await publishTurn(ctx, source, 2, 'second')
    const boundary = source.turnBoundaryState() as SessionTurnBoundary
    expect(boundary.contributors).toEqual({ 'context-snapshot': true })
    const reads: number[] = []
    const window = restoreWindow(ctx, 'snapshot-window', boundary, surfaceResolver(source, boundary, reads))
    const twin = twinOf(ctx, 'snapshot-twin', source)
    const windowAgent = agentFor(window, 'snapshot-window-agent')
    const twinAgent = agentFor(twin, 'snapshot-twin-agent')

    // Unchanged sections owe nothing, and the request boundary appends nothing.
    expect(await preStep(ctx, windowAgent)).toEqual([])
    const seqBeforeRequest = window.seq
    await request(ctx, windowAgent)
    expect(window.seq).toBe(seqBeforeRequest)
    expect(reads.length).toBe(boundary.surface.nodes.length)
    const settled = reads.length

    // A changed section text owes the same partial update on both sessions.
    setPolicy('Mode: full-access.')
    const [partial, ...rest] = await preStep(ctx, windowAgent)
    expect(rest).toEqual([])
    expect(payload(partial!)).toEqual(payload((await preStep(ctx, twinAgent))[0]!))
    expect((partial!.content[0] as { text: string }).text).toBe(`${PARTIAL}\n\nMode: full-access.`)
    for (const session of [window, twin]) session.append('user/message', partial!, { surfaceOp: 'append' })

    // Once compaction shadows the whole surface, the request boundary recovers
    // the same complete snapshot on both sessions.
    shadowTail(window, boundary.surface.nodes[0]!)
    shadowTail(twin, boundary.surface.nodes[0]!)
    await request(ctx, windowAgent)
    await request(ctx, twinAgent)
    expect(newestOwnedRecord(window)).toEqual(newestOwnedRecord(twin))
    expect((newestOwnedRecord(window)?.content as { text: string }[])[0]?.text).toBe(`${COMPLETE}\n\nMode: full-access.`)

    // Emptied sections then owe the same cleared marker.
    ctx.systemPrompt.suppressRuntimeContext()
    const [cleared, ...others] = await preStep(ctx, windowAgent)
    expect(others).toEqual([])
    expect((cleared!.content[0] as { text: string }).text).toBe(CLEARED)
    expect(payload(cleared!)).toEqual(payload((await preStep(ctx, twinAgent))[0]!))

    // The surface was derived once; no boundary since read a stored event.
    expect(reads).toHaveLength(settled)
    expect(window.historicalReadCount).toBe(settled)
    expect(twin.historicalReadCount).toBe(0)
  })

  it('folds the stored prefix when the boundary captured no state', async () => {
    const { ctx, setPolicy } = await harness()
    const source = ctx.sessions.create(SessionId('snapshot-unstored-source'))
    await publishTurn(ctx, source, 1, 'first')
    setPolicy(DANGER)
    await publishTurn(ctx, source, 2, 'second')
    const boundary = healedBoundary(source)
    const reads: number[] = []
    const window = restoreWindow(ctx, 'snapshot-unstored', boundary, {
      firstSeq: boundary.baseSeq,
      eventAt: (seq) => {
        reads.push(seq)
        return source.eventAt(seq)
      },
    })
    const twin = twinOf(ctx, 'snapshot-unstored-twin', source)
    const agent = agentFor(window, 'snapshot-unstored-agent')
    expect(window.checkpointState('context-snapshot')).toBeUndefined()
    expect(await preStep(ctx, agent)).toEqual([])
    // The fact came from the stored prefix, turn boundaries included.
    expect(reads).toEqual(expect.arrayContaining([0, boundary.baseSeq - 1]))

    shadowTail(window, source.turnBoundaryState()?.surface.nodes[0]!)
    shadowTail(twin, source.turnBoundaryState()?.surface.nodes[0]!)
    await request(ctx, agent)
    await request(ctx, agentFor(twin, 'snapshot-unstored-twin-agent'))

    expect(newestOwnedRecord(window)).toEqual(newestOwnedRecord(twin))

    // The turn the window completes stores the fact again for its own boundary.
    window.append('turn/start', { turn: 3 })
    window.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    expect(window.turnBoundaryState()?.contributors).toEqual({ 'context-snapshot': true })
  })
})
