/**
 * SessionTitleService over a windowed resume. The latest title, the first-prompt decision, the fallback, and the
 * messages handed to a provider read nothing before the window once the service's checkpoint state came back with
 * it; without that state the stored prefix folds once. A completed turn stores the state again for the next resume.
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import LlmRuntime, { createUserMessage, deepFreeze, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionHistorySource, SessionTurnBoundary } from '@deepseek-ai/dsh-session'
import SessionTitleService, { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title'
import type { SessionTitleProvider, SessionTitleProviderRequest } from '@deepseek-ai/dsh-session-title'

const CONFIG = { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 } as const

/** First sequence after the completed turn of a {@link source} log. */
const BASE_SEQ = 4

/** The stored side of a resumed session: its header and a complete log by absolute sequence. */
interface StoredLog {
  readonly header: SessionHeader
  eventAt(seq: number): SessionEvent | undefined
}

/** Reads a resumed session made of its stored prefix: `ranges` stream, `singles` resolve one event at a time. */
interface StoredReads {
  readonly ranges: [number, number][]
  readonly singles: number[]
}

/** A window a test resumes into: where it opens, the surface it opens at, and the boundary state it carries. */
interface Window {
  readonly baseSeq: number
  readonly surface: SessionTurnBoundary['surface']
  readonly boundary?: SessionTurnBoundary
}

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

async function world(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionTitleService, CONFIG)
  return ctx
}

function prompt(session: Session, text: string): void {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

function appendRoute(session: Session): void {
  session.append('request/header', {
    header: { config: { provider: 'main-route', model: 'chat-model' } },
    reason: 'initial',
  })
}

function endTurn(session: Session, turn: number): void {
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

let sources = 0

/** A live session whose first turn completed over `prompts`, left inside its second turn. */
function source(ctx: Context, prompts: readonly string[], beforeTurnEnd: (session: Session) => void = () => {}): Session {
  const session = ctx.sessions.create(SessionId(`title-source-${++sources}`))
  session.append('turn/start', { turn: 1 })
  for (const text of prompts) prompt(session, text)
  beforeTurnEnd(session)
  endTurn(session, 1)
  session.append('turn/start', { turn: 2 })
  return session
}

/** The completed turn of `session` with the service state its `turn/end` stored. */
function captured(session: Session): SessionTurnBoundary {
  const boundary = session.turnBoundaryState()
  if (boundary === undefined || boundary.contributors === undefined) throw new Error('expected a completed turn with service state')
  return structuredClone(boundary)
}

/** The completed turn of `session` with every service state removed. */
function stateFree(session: Session): SessionTurnBoundary {
  const { baseSeq, summary, surface, projectionOverrides } = captured(session)
  return { baseSeq, summary, surface, ...projectionOverrides === undefined ? {} : { projectionOverrides } }
}

/** The completed turn of `session` with `state` stored under the title service's key. */
function stateWith(session: Session, state: unknown): SessionTurnBoundary {
  return { ...stateFree(session), contributors: { 'session-title': state } }
}

/** The window a recorded boundary opens. */
function windowAt(boundary: SessionTurnBoundary): Window {
  return { baseSeq: boundary.baseSeq, surface: boundary.surface, boundary }
}

/** The window after the completed turn of `session` when its backend recorded no boundary state. */
function windowWithoutState(session: Session): Window {
  const { baseSeq, surface } = stateFree(session)
  return { baseSeq, surface }
}

/** A resolver over `log` on which every stored read is recorded; a seek-capable backend streams ranges. */
function resolver(log: StoredLog, baseSeq: number, reads: StoredReads, streaming: boolean): SessionHistorySource {
  return {
    firstSeq: baseSeq,
    eventAt: (seq) => {
      reads.singles.push(seq)
      return log.eventAt(seq)
    },
    ...streaming ? {
      readRange: (from, to, visit) => {
        reads.ranges.push([from, to])
        for (let seq = from; seq < to; seq += 1) visit(log.eventAt(seq)!)
      },
    } : {},
  }
}

/** Publish the window of `log` as live session `id`. */
function resume(ctx: Context, id: string, log: StoredLog, window: Window, reads: StoredReads, streaming = true): Session {
  const { baseSeq, surface, boundary } = window
  const session = ctx.sessions.prepare(SessionId(id), {
    seed: [structuredClone(log.eventAt(baseSeq)!)],
    meta: { ...structuredClone(log.header), id: SessionId(id) },
    seedSource: 'persistence',
    history: resolver(log, baseSeq, reads, streaming),
    surface,
    ...boundary === undefined ? {} : { boundary },
  })
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return session
}

function allPrompts(id: string): { provider: SessionTitleProvider; requests: SessionTitleProviderRequest[] } {
  const requests: SessionTitleProviderRequest[] = []
  return {
    requests,
    provider: {
      id: SessionTitleProviderId(id),
      automatic: 'all-prompts',
      async generate(request) {
        requests.push(request)
        return { title: `Revision ${requests.length}`, messageSeqs: request.messages.map(message => message.seq) }
      },
    },
  }
}

/** A fresh record of stored reads for one resumed session. */
function readLog(): StoredReads {
  return { ranges: [], singles: [] }
}

describe('SessionTitleService windowed resume', () => {
  it('reads a stored title with one read and a resident title with none', async () => {
    const ctx = await world()
    const log = source(ctx, ['First stored prompt'], (session) => {
      session.append('session/title', { title: 'Stored title', messageSeqs: [1], source: { kind: 'fallback' } })
    })
    const reads = readLog()
    const resumed = resume(ctx, 'stored-title', log, windowAt(captured(log)), reads)
    expect(ctx.sessionTitle.get(resumed)).toMatchObject({ title: 'Stored title', messageSeqs: [1], eventSeq: 2 })
    expect(resumed.historicalReadCount).toBe(1)
    const renamed = ctx.sessionTitle.rename(resumed, 'Renamed')
    expect(ctx.sessionTitle.get(resumed)).toEqual(renamed)
    expect(resumed.historicalReadCount).toBe(1)
    expect(reads.singles).toEqual([2])
  })

  it('keeps the first-prompt decision and the fallback title of a resumed session on its checkpoint state alone', async () => {
    const ctx = await world()
    const log = source(ctx, ['First stored prompt', 'Second stored prompt'])
    const generate = vi.fn(async (request: SessionTitleProviderRequest) => ({ title: 'Unused', messageSeqs: [request.messages[0]!.seq] }))
    ctx.sessionTitle.register({ id: SessionTitleProviderId('first-prompt'), automatic: 'first-prompt', generate })
    const resumed = resume(ctx, 'first-prompt', log, windowAt(captured(log)), readLog())

    // Two stored prompts already answered "first prompt": a third schedules nothing, exactly as on a complete log.
    prompt(resumed, 'Third prompt')
    appendRoute(resumed)
    await settle()

    const expected = { title: 'First stored prompt', messageSeqs: [1], source: { kind: 'fallback' } }
    expect(generate).not.toHaveBeenCalled()
    expect(ctx.sessionTitle.get(resumed)).toMatchObject(expected)
    expect(resumed.historicalReadCount).toBe(0)

    // The complete log the window came from answers its third prompt the same way.
    prompt(log, 'Third prompt')
    appendRoute(log)
    await settle()
    expect(generate).not.toHaveBeenCalled()
    expect(ctx.sessionTitle.get(log)).toMatchObject(expected)
  })

  it('hands every stored and resident human message to an all-prompts provider in log order without a stored read', async () => {
    const ctx = await world()
    const log = source(ctx, ['First stored prompt', 'Second stored prompt'])
    const { provider, requests } = allPrompts('all-prompts')
    ctx.sessionTitle.register(provider)
    const resumed = resume(ctx, 'all-prompts', log, windowAt(captured(log)), readLog())

    prompt(resumed, 'Third prompt')
    appendRoute(resumed)
    await settle()

    expect(requests).toHaveLength(1)
    expect(requests[0]?.messages).toEqual([
      { seq: 1, text: 'First stored prompt' },
      { seq: 2, text: 'Second stored prompt' },
      { seq: BASE_SEQ + 2, text: 'Third prompt' },
    ])
    expect(ctx.sessionTitle.get(resumed)).toMatchObject({
      title: 'Revision 1',
      messageSeqs: [1, 2, BASE_SEQ + 2],
      source: { kind: 'provider', provider: SessionTitleProviderId('all-prompts') },
    })
    expect(resumed.historicalReadCount).toBe(0)

    // The completed turn stores the whole list again, stored and new messages alike.
    endTurn(resumed, 2)
    expect(resumed.turnBoundaryState()?.contributors?.['session-title']).toEqual({
      messages: [
        { seq: 1, text: 'First stored prompt' },
        { seq: 2, text: 'Second stored prompt' },
        { seq: BASE_SEQ + 2, text: 'Third prompt' },
      ],
    })
  })

  it('resumes again from the state a completed turn stored without streaming either stored prefix', async () => {
    const ctx = await world()
    const log = source(ctx, ['First stored prompt', 'Second stored prompt'])
    const { provider, requests } = allPrompts('all-prompts')
    ctx.sessionTitle.register(provider)
    const first = resume(ctx, 'first-resume', log, windowAt(captured(log)), readLog())
    prompt(first, 'Third prompt')
    appendRoute(first)
    await settle()
    endTurn(first, 2)
    first.append('turn/start', { turn: 3 })

    const reads = readLog()
    const second = resume(ctx, 'second-resume', first, windowAt(captured(first)), reads)
    prompt(second, 'Fourth prompt')
    appendRoute(second)
    await settle()

    expect(requests[1]?.messages.map(message => message.text)).toEqual([
      'First stored prompt',
      'Second stored prompt',
      'Third prompt',
      'Fourth prompt',
    ])
    // The standing title is the one stored event the second resume resolves; no prefix streams.
    expect(reads.ranges).toEqual([])
    expect(second.historicalReadCount).toBeLessThanOrEqual(1)
  })

  it('folds the stored prefix once when the restored boundary carries no service state', async () => {
    const ctx = await world()
    const log = source(ctx, ['First stored prompt', 'Second stored prompt'])
    const reads = readLog()
    const resumed = resume(ctx, 'no-state', log, windowAt(stateFree(log)), reads)

    expect(await ctx.sessionTitle.refresh(resumed)).toMatchObject({
      title: 'First stored prompt',
      messageSeqs: [1],
      source: { kind: 'fallback' },
    })
    // Later reads continue from the folded messages: the prefix streams once for the session.
    expect(await ctx.sessionTitle.refresh(resumed)).toMatchObject({ title: 'First stored prompt' })
    expect(reads).toEqual({ ranges: [[0, BASE_SEQ]], singles: [] })
    expect(resumed.historicalReadCount).toBe(BASE_SEQ)
  })

  it.each([
    ['an absent state', undefined],
    ['a non-object state', 'titles'],
    ['a state without a message list', { messages: 'none' }],
    ['a non-record message', { messages: ['first'] }],
    ['a message without a sequence', { messages: [{ text: 'first' }] }],
    ['a fractional sequence', { messages: [{ seq: 1.5, text: 'first' }] }],
    ['a negative sequence', { messages: [{ seq: -1, text: 'first' }] }],
    ['a repeated sequence', { messages: [{ seq: 0, text: 'first' }, { seq: 0, text: 'again' }] }],
    ['a sequence inside the window', { messages: [{ seq: BASE_SEQ, text: 'first' }] }],
    ['a message without text', { messages: [{ seq: 0 }] }],
    ['a non-string text', { messages: [{ seq: 0, text: 7 }] }],
  ] as const)('folds the stored prefix when the restored state is %s', async (_case, state) => {
    const ctx = await world()
    const log = source(ctx, ['First stored prompt', 'Second stored prompt'])
    const reads = readLog()
    const resumed = resume(ctx, 'distrusted', log, windowAt(stateWith(log, state)), reads)

    expect(await ctx.sessionTitle.refresh(resumed)).toMatchObject({ title: 'First stored prompt', messageSeqs: [1] })
    expect(reads).toEqual({ ranges: [[0, BASE_SEQ]], singles: [] })
  })

  it('serves a window whose backend recorded no boundary state through one-event reads', async () => {
    const ctx = await world()
    const titled = source(ctx, ['First stored prompt'], (session) => {
      session.append('session/title', { title: 'Stored title', messageSeqs: [1], source: { kind: 'fallback' } })
    })
    const reads = readLog()
    const retitled = resume(ctx, 'seekless-title', titled, windowWithoutState(titled), reads, false)
    expect(ctx.sessionTitle.get(retitled)).toMatchObject({ title: 'Stored title', eventSeq: 2 })
    expect(reads.singles.slice(0, 2)).toEqual([3, 2])
    expect(ctx.sessionTitle.rename(retitled, 'Renamed').title).toBe('Renamed')

    const untitled = source(ctx, ['First stored prompt'])
    const folds = readLog()
    const fallback = resume(ctx, 'seekless-fallback', untitled, windowWithoutState(untitled), folds, false)
    expect(await ctx.sessionTitle.refresh(fallback)).toMatchObject({ title: 'First stored prompt', messageSeqs: [1] })
    expect(folds.ranges).toEqual([])
    // The stored prefix holds the turn start, the prompt, and the turn end: each resolved once, in order.
    expect(folds.singles.slice(0, 3)).toEqual([0, 1, 2])
  })

  it('stores the messages before a completed turn for a session that keeps its whole log', async () => {
    const ctx = await world()
    const session = ctx.sessions.create(SessionId('complete-log'))
    session.append('turn/start', { turn: 1 })
    prompt(session, 'Only prompt')
    endTurn(session, 1)

    expect(session.firstResidentSeq).toBe(0)
    expect(session.turnBoundaryState()?.contributors?.['session-title']).toEqual({
      messages: [{ seq: 1, text: 'Only prompt' }],
    })
    expect(ctx.sessionTitle.get(session)).toBeUndefined()
    await settle()
    expect(ctx.sessionTitle.get(session)).toMatchObject({ title: 'Only prompt', messageSeqs: [1] })
    expect(session.historicalReadCount).toBe(0)
  })

  it('starts a pending revision from the latest step boundary without streaming the stored prefix', async () => {
    const ctx = await world()
    const log = source(ctx, ['First stored prompt'], (session) => {
      session.append('step/start', { turn: 1, step: 1 })
      appendRoute(session)
      session.append('step/end', { turn: 1, step: 1 })
    })
    const boundary = captured(log)
    const { provider, requests } = allPrompts('unchanged-route')
    ctx.sessionTitle.register(provider)
    const reads = readLog()
    const resumed = resume(ctx, 'step-boundary', log, windowAt(boundary), reads)

    prompt(resumed, 'Next prompt')
    await settle()
    resumed.append('step/start', { turn: 2, step: 1 })
    void ctx.llm.stream(markAgentLoopRequest(deepFreeze({
      provider: 'main-route',
      model: 'chat-model',
      messages: [],
      sessionId: resumed.id,
    })))
    await settle()

    expect(requests).toHaveLength(1)
    expect(requests[0]?.messages.map(message => message.text)).toEqual(['First stored prompt', 'Next prompt'])
    // The logged route the revision needs is the one stored event resolved.
    expect(reads.ranges).toEqual([])
    expect(resumed.historicalReadCount).toBeLessThanOrEqual(1)
  })
})
