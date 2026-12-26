import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as workspaceContext from '@deepseek-ai/dsh-agent-instructions'
import AgentRegistry, { Inbox, agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { CallId, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  SessionStore,
  type SessionEvent,
  type SessionHistorySource,
  type SessionTurnBoundary,
} from '@deepseek-ai/dsh-session'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'

const RULE = 'window rule'
const CHANGED = 'window rule changed'
const signal = new AbortController().signal
const acceptedResult = { content: [{ type: 'text' as const, text: 'ok' }], isError: false as const, value: null }

/** A project with one optional root instruction file, beside the plugin and a local filesystem. */
async function project(rule?: string): Promise<{ ctx: Context; root: string; home: string }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-window-context-'))
  const home = await mkdtemp(join(tmpdir(), 'dsh-window-context-home-'))
  await mkdir(join(root, '.git'), { recursive: true })
  if (rule !== undefined) await writeFile(join(root, 'AGENTS.md'), rule)
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: '/' })
  await ctx.plugin(workspaceContext, { dshHome: home, maxBytes: 65536 })
  return { ctx, root, home }
}

async function release(project: { ctx: Context; root: string; home: string }): Promise<void> {
  await project.ctx.fiber.dispose()
  await rm(project.root, { recursive: true, force: true })
  await rm(project.home, { recursive: true, force: true })
}

/** An agent carrying a real inbox over one exact session. */
function agentFor(session: Session, id: string): Agent {
  return {
    ctx: new Context(),
    id: SessionId(id),
    options: {},
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle',
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

/** A contribution as the model and the log see it: its payload, not its identity. */
function payload(message: UserMessage) {
  return { content: message.content, source: message.source }
}

function text(message: UserMessage | undefined): string {
  return message?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
}

/** The newest resident baseline of one session. */
function newestBaseline(session: Session): UserMessage | undefined {
  const newest = session.eventsFrom(session.firstResidentSeq).findLast((event: SessionEvent) =>
    event.type === 'user/message' && event.data.source.kind === 'agent-instructions' && event.data.source.baseline)
  return newest?.type === 'user/message' ? newest.data : undefined
}

function request(ctx: Context, agent: Agent): Promise<{ provider: string; model: string }> {
  return agentEvents(ctx, agent).waterfall(
    'agent/request',
    { turn: 2, step: 1, signal },
    () => Promise.resolve({ provider: 'mock', model: 'mock' }),
  )
}

/** The plugin's first entering pre-step of `turn`, which keeps its context pending. */
async function firstPreStep(ctx: Context, agent: Agent, turn: number): Promise<void> {
  await agentEvents(ctx, agent).waterfall(
    'agent/pre-step',
    { messages: [], turn, step: 1, signal },
    () => Promise.resolve({ kind: 'enter' as const, messages: [] as UserMessage[] }),
  )
}

/** One compaction replacement shadowing the published message at `seq`. */
function shadow(session: Session, seq: number): void {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'compacted history' }],
    source: { kind: 'plugin', plugin: 'compact' },
  }), {
    surfaceOp: { op: 'replace', start: seq, end: seq },
    sourceEventSeqs: [seq],
  })
}

/** Report one successful read of `path` the way the tool executor does. */
function touch(ctx: Context, agent: Agent, path: string): void {
  ctx.emit('tools/result', {
    token: Symbol('window-touch') as ToolExecutionToken,
    callId: CallId('window-touch'),
    rootCallId: CallId('window-touch'),
    name: 'read',
    arguments: { file_path: path },
    agent,
    signal,
  }, acceptedResult)
}

/**
 * Complete one turn whose step entered the baseline the plugin owed. The
 * agent's inbox stores its boundary state the way the agent machine does.
 */
async function publishTurn(ctx: Context, session: Session): Promise<SessionTurnBoundary> {
  const agent = agentFor(session, 'window-source-agent')
  const storeInbox = ctx.on('session/event', (subject: Session, event: SessionEvent) => {
    if (subject === session && event.type === 'turn/end') agent.inbox.storeCheckpoint()
  })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'first' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  await firstPreStep(ctx, agent, 1)
  const claimed = agent.inbox.claim('next-step', 1)
  const decision = await agentEvents(ctx, agent).waterfall(
    'agent/pre-step',
    { messages: claimed, turn: 1, step: 2, signal },
    () => Promise.resolve({ kind: 'enter' as const, messages: claimed }),
  )
  for (const message of decision.kind === 'enter' ? decision.messages : []) {
    session.append('user/message', message, { surfaceOp: 'append' })
  }
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  storeInbox()
  return session.turnBoundaryState() as SessionTurnBoundary
}

/** The boundary a complete replay derives at the same completed turn, with no service state. */
function healedBoundary(id: string, source: Session, boundary: SessionTurnBoundary): SessionTurnBoundary {
  const healed = Session.create(SessionId(id), structuredClone(source.events)).boundaryStateAt(boundary.baseSeq)
  expect(healed?.contributors).toBeUndefined()
  return healed as SessionTurnBoundary
}

/**
 * A resolver over `source` that serves the surface nodes of `boundary` and
 * the turn end closing it, records every request, and refuses anything else.
 */
function resolver(
  source: Session,
  boundary: SessionTurnBoundary,
  reads: number[],
): SessionHistorySource {
  const allowed = [...boundary.surface.nodes, boundary.baseSeq - 1]
  return {
    firstSeq: boundary.baseSeq,
    eventAt: (seq) => {
      reads.push(seq)
      if (!allowed.includes(seq)) throw new Error(`stored read of event ${String(seq)} beyond the surface`)
      return source.eventAt(seq)
    },
  }
}

/** Restore the window that opens at `boundary` and enter it unpublished. */
function restoreWindow(
  ctx: Context,
  id: string,
  cwd: string,
  boundary: SessionTurnBoundary,
  history: SessionHistorySource,
): Session {
  const sessionId = SessionId(id)
  const window = ctx.sessions.prepare(sessionId, {
    seed: [],
    meta: { id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: 1, cwd },
    seedSource: 'persistence',
    history,
    surface: boundary.surface,
    boundary,
  })
  ctx.sessions.enter(window)
  return window
}

/** A non-windowed twin holding the complete log of `source`. */
function twinOf(ctx: Context, id: string, cwd: string, source: Session): Session {
  return ctx.sessions.create(SessionId(id), { seed: structuredClone(source.events), meta: { cwd } })
}

describe('workspace context on a windowed session', () => {
  it('owes nothing at a request boundary after a turn that published no baseline', async () => {
    const world = await project()
    const { ctx, root } = world
    const source = ctx.sessions.create(SessionId('instructions-quiet-source'), { meta: { cwd: root } })
    const boundary = await publishTurn(ctx, source)
    expect(boundary.contributors).toMatchObject({ 'agent-instructions': false })
    await writeFile(join(root, 'AGENTS.md'), RULE)
    const reads: number[] = []
    const window = restoreWindow(ctx, 'instructions-quiet', root, boundary, resolver(source, boundary, reads))
    const twin = twinOf(ctx, 'instructions-quiet-twin', root, source)
    const windowAgent = agentFor(window, 'instructions-quiet-agent')
    const twinAgent = agentFor(twin, 'instructions-quiet-twin-agent')
    expect(window.checkpointState('agent-instructions')).toBe(false)

    await request(ctx, windowAgent)
    await request(ctx, twinAgent)

    // A session that never published one owes nothing here; its first entering pre-step composes it.
    expect(window.seq).toBe(boundary.baseSeq + 1)
    expect(twin.seq).toBe(boundary.baseSeq + 1)
    await firstPreStep(ctx, windowAgent, 2)
    await firstPreStep(ctx, twinAgent, 2)
    expect(windowAgent.inbox.nextStep.map(payload)).toEqual(twinAgent.inbox.nextStep.map(payload))
    expect(text(windowAgent.inbox.nextStep[0])).toContain(RULE)
    expect(reads.every(seq => boundary.surface.nodes.includes(seq))).toBe(true)
    await release(world)
  })

  it('serves the request boundary and the file-touch projection from the boundary state and the surface', async () => {
    const world = await project(RULE)
    const { ctx, root } = world
    const source = ctx.sessions.create(SessionId('instructions-source'), { meta: { cwd: root } })
    const boundary = await publishTurn(ctx, source)
    expect(boundary.contributors).toMatchObject({ 'agent-instructions': true })
    expect(boundary.contributors).toHaveProperty('agent-inbox')
    const reads: number[] = []
    const window = restoreWindow(ctx, 'instructions-window', root, boundary, resolver(source, boundary, reads))
    const twin = twinOf(ctx, 'instructions-twin', root, source)
    const windowAgent = agentFor(window, 'instructions-window-agent')
    const twinAgent = agentFor(twin, 'instructions-twin-agent')
    const baseline = source.events.find(event => event.type === 'user/message'
      && event.data.source.kind === 'agent-instructions')?.seq

    // A visible baseline owes nothing at the request boundary.
    await request(ctx, windowAgent)
    await request(ctx, twinAgent)
    expect(window.seq).toBe(boundary.baseSeq + 1)
    expect(twin.seq).toBe(boundary.baseSeq + 1)
    const surfaceReads = reads.length
    expect(reads.every(seq => boundary.surface.nodes.includes(seq))).toBe(true)
    expect(surfaceReads).toBeGreaterThan(0)

    // Once compaction shadows it, the same baseline is recovered on both sessions.
    shadow(window, baseline!)
    shadow(twin, baseline!)
    await request(ctx, windowAgent)
    await request(ctx, twinAgent)
    expect(newestBaseline(window)).toBeDefined()
    expect(payload(newestBaseline(window)!)).toEqual(payload(newestBaseline(twin)!))
    expect(text(newestBaseline(window))).toContain(RULE)

    // A file touch outside any step projects the same instruction change into both inboxes.
    await writeFile(join(root, 'AGENTS.md'), CHANGED)
    touch(ctx, windowAgent, join(root, 'AGENTS.md'))
    touch(ctx, twinAgent, join(root, 'AGENTS.md'))
    await vi.waitFor(() => {
      expect(windowAgent.inbox.nextStep.map(payload)).toEqual(twinAgent.inbox.nextStep.map(payload))
      expect(windowAgent.inbox.nextStep).toHaveLength(1)
    })
    expect(text(windowAgent.inbox.nextStep[0])).toContain(CHANGED)

    // Beyond the surface, only the turn end closing the window was read, once.
    expect([...new Set(reads)].sort((left, right) => left - right))
      .toEqual([...new Set([...boundary.surface.nodes, boundary.baseSeq - 1])].sort((left, right) => left - right))
    await release(world)
  })

  it('folds the stored prefix when the boundary captured no state', async () => {
    const world = await project(RULE)
    const { ctx, root } = world
    const source = ctx.sessions.create(SessionId('instructions-unstored-source'), { meta: { cwd: root } })
    const live = await publishTurn(ctx, source)
    const boundary = healedBoundary('instructions-healed', source, live)
    const window = restoreWindow(ctx, 'instructions-unstored', root, boundary, {
      firstSeq: boundary.baseSeq,
      eventAt: seq => source.eventAt(seq),
    })
    const twin = twinOf(ctx, 'instructions-unstored-twin', root, source)
    const agent = agentFor(window, 'instructions-unstored-agent')
    const baseline = source.events.find(event => event.type === 'user/message'
      && event.data.source.kind === 'agent-instructions')?.seq
    await request(ctx, agent)
    expect(window.seq).toBe(boundary.baseSeq + 1)

    shadow(window, baseline!)
    shadow(twin, baseline!)
    await request(ctx, agent)
    await request(ctx, agentFor(twin, 'instructions-unstored-twin-agent'))

    expect(payload(newestBaseline(window)!)).toEqual(payload(newestBaseline(twin)!))
    expect(text(newestBaseline(window))).toContain(RULE)
    // The published fact was folded from the stored prefix, not carried by the boundary.
    expect(window.checkpointState('agent-instructions')).toBeUndefined()
    expect(window.historicalReadCount).toBeGreaterThanOrEqual(boundary.baseSeq)
    await release(world)
  })
})
