/**
 * Exact reads over a windowed live session. A read that needs the latest fact
 * or a bounded range asks the session for exactly that, so the stored prefix
 * before the window stays unread unless the read genuinely needs it, and then
 * streams once. Every read returns what the same read returns for the complete
 * log.
 */

import { createUserMessage, createMessage } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type { SessionQueryErrorCode } from '@deepseek-ai/dsh-session-query'
import { TestSessionQueryEngine } from './test-service.ts'

function storedHeader(id: SessionId): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id, createdAt: 1 }
}

/** Persistence double that serves a fixed stored log per id. */
class StoredPersistence extends SessionPersistence {
  override readonly supportsRawArtifacts = false

  private static readonly logs = new Map<SessionId, SessionEvent[]>()

  /** Store one detached log under `id`. */
  static store(id: SessionId, events: readonly SessionEvent[]): void {
    this.logs.set(id, structuredClone(events) as SessionEvent[])
  }

  locate(): undefined {
    return undefined
  }

  create(): Promise<void> {
    return Promise.resolve()
  }

  append(): Promise<void> {
    return Promise.resolve()
  }

  delete(): Promise<boolean> {
    return Promise.resolve(false)
  }

  load(id: SessionId): Promise<{ meta: SessionHeader; events: readonly SessionEvent[] }> {
    return this.inspect(id)
  }

  inspect(id: SessionId): Promise<{ meta: SessionHeader; events: readonly SessionEvent[] }> {
    const events = StoredPersistence.logs.get(id)
    return events === undefined
      ? Promise.reject(new Error(`session "${id}" not found`))
      : Promise.resolve({ meta: storedHeader(id), events })
  }

  readFrom(id: SessionId, fromSeq: number): Promise<{ meta: SessionHeader; events: SessionEvent[] }> {
    return this.inspect(id).then(whole => ({ meta: whole.meta, events: whole.events.filter(event => event.seq >= fromSeq) }))
  }

  list(): Promise<SessionHeader[]> {
    return Promise.resolve([...StoredPersistence.logs.keys()].map(id => storedHeader(id)))
  }

  listSnapshots(): Promise<[]> {
    return Promise.resolve([])
  }
}

function expectCode(code: SessionQueryErrorCode): Error {
  return expect.objectContaining({ code }) as Error
}

/** Reads of the stored prefix a resumed session makes: `ranges` stream, `singles` resolve one event at a time. */
interface StoredReads {
  readonly ranges: [number, number][]
  readonly singles: number[]
}

function readLog(): StoredReads {
  return { ranges: [], singles: [] }
}

async function live(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(TestSessionQueryEngine)
  return ctx
}

function appendUser(session: Session, text: string): void {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

function appendAssistant(session: Session, text: string): void {
  session.append('assistant/message', {
    turn: 1, step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
}

function endFirstTurn(session: Session): void {
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })
}

/** A first turn whose first user message a checkpoint replaced, with a logged title. */
function replacedSource(ctx: Context): Session {
  const source = ctx.sessions.create(SessionId('window-source'))
  source.append('turn/start', { turn: 1 })
  appendUser(source, 'first')
  appendAssistant(source, 'answer')
  source.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'checkpoint' }],
    source: { kind: 'plugin', plugin: 'compact' },
  }), { surfaceOp: { op: 'replace', start: 1, end: 1 }, sourceEventSeqs: [1] })
  source.append('session/title', { title: 'Stored title', messageSeqs: [1], source: { kind: 'fallback' } })
  endFirstTurn(source)
  return source
}

/** The boundary state of `source`'s completed first turn. */
function boundaryOf(source: Session): NonNullable<ReturnType<Session['turnBoundaryState']>> {
  const boundary = source.turnBoundaryState()
  if (boundary === undefined) throw new Error('expected a completed first turn')
  return boundary
}

/** Publish the window of `source` from its completed turn as live session `id`, recording every stored read. */
function resumeWindow(ctx: Context, id: string, source: Session, reads: StoredReads): Session {
  const boundary = boundaryOf(source)
  const session = ctx.sessions.prepare(SessionId(id), {
    seed: structuredClone(source.events.slice(boundary.baseSeq)),
    meta: { ...structuredClone(source.header), id: SessionId(id) },
    seedSource: 'persistence',
    history: {
      firstSeq: boundary.baseSeq,
      eventAt: (seq) => {
        reads.singles.push(seq)
        return source.eventAt(seq)
      },
      readRange: (from, to, visit) => {
        reads.ranges.push([from, to])
        for (let seq = from; seq < to; seq += 1) visit(source.eventAt(seq)!)
      },
    },
    surface: boundary.surface,
    boundary,
  })
  ctx.sessions.enter(session)
  return session
}

/** A live session that keeps the whole log a resumed window of `source` holds: the stored prefix and its one resident event. */
function completeTwin(ctx: Context, id: string, source: Session): Session {
  return ctx.sessions.create(SessionId(id), { seed: structuredClone(source.events.slice(0, boundaryOf(source).baseSeq + 1)) })
}

const seqs = (events: readonly SessionEvent[]): number[] => events.map(event => event.seq)

/** Events without their timestamps: each session stamps its own end-of-seed marker. */
const untimed = (events: readonly SessionEvent[]): unknown[] => events.map(event => [event.seq, event.type, event.data])

/** An event record or search document without the session it names. */
function unnamed<T extends { sessionId: SessionId }>(entry: T): Omit<T, 'sessionId'> {
  const { sessionId: _sessionId, ...rest } = entry
  return rest
}

/** An event record's position and surface, without the session it names or the time it was logged. */
function placed(entry: { seq: number; type: string; surface: string }): unknown[] {
  return [entry.seq, entry.type, entry.surface]
}

describe('windowed live sessions', () => {
  it('reports the runtime status from memory and the latest stored title with one read', async () => {
    const ctx = await live()
    const source = replacedSource(ctx)
    const reads = readLog()
    const window = resumeWindow(ctx, 'status-window', source, reads)

    await expect(ctx.sessionQuery.readRuntimeStatus(window.id)).resolves.toMatchObject({ loaded: true, lastSeq: 7 })
    expect(reads).toEqual({ ranges: [], singles: [] })

    const expected = await ctx.sessionQuery.readTitle(source.id)
    await expect(ctx.sessionQuery.readTitle(window.id)).resolves.toEqual(expected)
    await expect(ctx.sessionQuery.readTitleSnapshots([window.id])).resolves.toEqual([
      { sessionId: window.id, status: 'fulfilled', value: { session: window.header, title: expected } },
    ])
    // The title event sits in the stored prefix: each title read resolves that one event and nothing else.
    expect(reads.ranges).toEqual([])
    expect(reads.singles.length).toBeGreaterThan(0)
    expect(reads.singles.every(seq => seq === 4)).toBe(true)
  })

  it('reads the current surface and the message tail of a windowed session as the complete log reads them', async () => {
    const ctx = await live()
    const source = replacedSource(ctx)
    const reads = readLog()
    const window = resumeWindow(ctx, 'surface-window', source, reads)
    const whole = completeTwin(ctx, 'surface-whole', source)

    const surface = await ctx.sessionQuery.readSurface(window.id)
    expect(surface.capturedThroughSeq).toBe(7)
    // The checkpoint replaced the first message in place, so it precedes the answer on the surface.
    expect(surface.events.map(event => [event.seq, event.type])).toEqual([[3, 'user/message'], [2, 'assistant/message']])
    expect(surface.events).toEqual((await ctx.sessionQuery.readSurface(whole.id)).events)
    expect(reads).toEqual({ ranges: [[0, 6]], singles: [] })

    const tail = await ctx.sessionQuery.readMessageTail(window.id, 1)
    const twinTail = await ctx.sessionQuery.readMessageTail(whole.id, 1)
    expect(tail.messages.map(message => message.seq)).toEqual([2])
    expect({ ...tail, session: twinTail.session }).toEqual(twinTail)
    // The message tail reads the surface again: one more stream of the prefix.
    expect(reads).toEqual({ ranges: [[0, 6], [0, 6]], singles: [] })
  })

  it('reads a raw tail and an event window of a windowed session from exactly the range they need', async () => {
    const ctx = await live()
    const source = replacedSource(ctx)
    const reads = readLog()
    const window = resumeWindow(ctx, 'range-window', source, reads)
    const whole = completeTwin(ctx, 'range-whole', source)

    const tail = await ctx.sessionQuery.readLogTail(window.id, 3)
    expect(seqs(tail.events)).toEqual([5, 6, 7])
    expect(tail.truncated).toBe(true)
    const twinTail = await ctx.sessionQuery.readLogTail(whole.id, 3)
    expect(untimed(tail.events)).toEqual(untimed(twinTail.events))
    expect([tail.capturedThroughSeq, twinTail.capturedThroughSeq]).toEqual([7, 7])
    // The tail reaches one event before the window: only that one streams.
    expect(reads).toEqual({ ranges: [[5, 6]], singles: [] })

    const read = await ctx.sessionQuery.readEvent({ sessionId: window.id, seq: 3, before: 1, after: 2 })
    expect([read.startSeq, read.endSeq, seqs(read.events)]).toEqual([2, 5, [2, 3, 4, 5]])
    expect(read.events[1]).toBe(read.target)
    expect(read.events).toEqual((await ctx.sessionQuery.readEvent({ sessionId: whole.id, seq: 3, before: 1, after: 2 })).events)
    expect(reads).toEqual({ ranges: [[5, 6], [2, 6]], singles: [3] })

    const resident = await ctx.sessionQuery.readEvent({ sessionId: window.id, seq: 7 })
    expect(seqs(resident.events)).toEqual([7])
    await expect(ctx.sessionQuery.readEvent({ sessionId: window.id, seq: 9 })).rejects.toThrow(expectCode('SESSION_QUERY_EVENT_NOT_FOUND'))
    expect(reads).toEqual({ ranges: [[5, 6], [2, 6]], singles: [3] })
  })

  it('folds the compaction rounds of a windowed session by streaming the stored prefix once', async () => {
    const ctx = await live()
    const source = ctx.sessions.create(SessionId('window-source'))
    source.append('turn/start', { turn: 1 })
    appendUser(source, 'replaced prompt')
    source.append('compaction/start', { compactionId: CompactionId('live'), turn: null })
    const summarized = source.append('compaction/summary', {
      compactionId: CompactionId('live'),
      summary: [{ type: 'text', text: 'summary of the first turn' }],
      shadowedRange: { start: 1, end: 1 },
      shadowedSeqs: [1],
      shadowedTokenCount: 12,
      provider: 'mock',
      model: 'mock-model',
    })
    source.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'summary of the first turn' }],
      source: { kind: 'plugin', plugin: 'compact', compactionId: CompactionId('live') },
    }), {
      surfaceOp: { op: 'replace', start: 1, end: 1 },
      sourceEventSeqs: [1, summarized.seq],
    })
    endFirstTurn(source)
    const baseSeq = boundaryOf(source).baseSeq
    const reads = readLog()
    const window = resumeWindow(ctx, 'rounds-window', source, reads)
    StoredPersistence.store(SessionId('stored-rounds'), source.events.slice(0, baseSeq))
    await ctx.plugin(StoredPersistence)

    const expected = [{
      seq: summarized.seq,
      checkpointSeq: summarized.seq + 1,
      start: 1,
      end: 1,
      replacedEventSeqs: [1],
      tokenCount: 12,
      provider: 'mock',
      model: 'mock-model',
      text: 'summary of the first turn',
      parentSeqs: [],
    }]
    await expect(ctx.sessionQuery.readCompactionRounds(window.id)).resolves.toEqual(expected)
    expect(reads).toEqual({ ranges: [[0, baseSeq]], singles: [] })
    await expect(ctx.sessionQuery.readCompactionRounds(SessionId('stored-rounds'))).resolves.toEqual(expected)
    StoredPersistence.store(SessionId('stored-empty'), [])
    await expect(ctx.sessionQuery.readCompactionRounds(SessionId('stored-empty'))).resolves.toEqual([])
  })

  it('reads a whole-log export, an event list, a trace, and a scan of a windowed session as the complete log reads them', async () => {
    const ctx = await live()
    const source = replacedSource(ctx)
    const reads = readLog()
    const window = resumeWindow(ctx, 'whole-window', source, reads)
    const whole = completeTwin(ctx, 'whole-twin', source)

    const exported = await ctx.sessionQuery.readSession(window.id)
    expect(untimed(exported.events)).toEqual(untimed((await ctx.sessionQuery.readSession(whole.id)).events))
    expect((await ctx.sessionQuery.listEvents(window.id)).map(placed))
      .toEqual((await ctx.sessionQuery.listEvents(whole.id)).map(placed))
    const trace = await ctx.sessionQuery.traceEvent({ sessionId: window.id, seq: 1 })
    const twinTrace = await ctx.sessionQuery.traceEvent({ sessionId: whole.id, seq: 1 })
    expect({
      ...trace,
      session: twinTrace.session,
      target: { ...trace.target, sessionId: whole.id },
    }).toEqual(twinTrace)
    const surfaces = [{ kind: 'surface', values: ['current', 'shadowed'] }] as const
    expect((await ctx.sessionQuery.filterEvents(window.id, surfaces)).map(unnamed))
      .toEqual((await ctx.sessionQuery.filterEvents(whole.id, surfaces)).map(unnamed))
    // Each whole-log read streams the prefix; none resolves it one event at a time.
    expect(reads.singles).toEqual([])
    expect(reads.ranges.every(([from, to]) => from === 0 && to === 6)).toBe(true)
  })

  it('reports a null capture boundary for an empty persisted log', async () => {
    const ctx = await live()
    StoredPersistence.store(SessionId('stored-empty'), [])
    await ctx.plugin(StoredPersistence)

    await expect(ctx.sessionQuery.readSurface(SessionId('stored-empty'))).resolves.toEqual({
      session: storedHeader(SessionId('stored-empty')),
      capturedThroughSeq: null,
      events: [],
    })
  })
})
