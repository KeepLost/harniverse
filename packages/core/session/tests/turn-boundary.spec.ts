import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId, createToolResultMessage, createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionStore, SESSION_FORMAT_VERSION } from '../src/index.ts'
import type { SessionEvent, SessionHistorySource, SessionTurnBoundary } from '../src/types.ts'
import type { SessionMessageProjection, SessionMessageProjectionContext } from '../src/surface.ts'

const sourceId = SessionId('boundary-source')
const windowId = SessionId('boundary-window')
const header = { id: windowId, version: SESSION_FORMAT_VERSION, createdAt: 1 }

/** One user text message. */
function user(text: string): UserMessage {
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
}

/** One store whose sessions carry one text-rewriting message projection. */
async function world() {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const applications: number[] = []
  ctx.sessions.registerMessageProjection({
    type: 'request/context',
    project(event: SessionEvent<'request/context'>, context: SessionMessageProjectionContext) {
      const seq = context.nodes[0]
      const original = seq === undefined ? undefined : context.messages.get(seq)
      if (seq === undefined || original === undefined) return new Map()
      applications.push(event.seq)
      return new Map([[seq, freezeMessage({ ...original, content: [{ type: 'text', text: String((event.data as { model: unknown }).model) }] })]])
    },
  } satisfies SessionMessageProjection)
  return { ctx, applications }
}

/** A completed source turn: one user message, one projection event, then `turn/end`. */
function completedSource(ctx: Context): Session {
  const source = ctx.sessions.create(sourceId)
  source.append('turn/start', { turn: 1 })
  source.append('user/message', user('original'), { surfaceOp: 'append' })
  source.append('request/context', { provider: 'mock', model: 'projected' })
  source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return source
}

/** Counting resolver over a source log: every stored read is recorded. */
function resolver(source: Session, reads: { count: number }, firstSeq: number): SessionHistorySource {
  return {
    firstSeq,
    eventAt: (seq) => {
      reads.count += 1
      return source.eventAt(seq)
    },
  }
}

/** A source continued past its completed first turn, so its window has a suffix. */
async function continued() {
  const { ctx } = await world()
  const source = completedSource(ctx)
  source.append('turn/start', { turn: 2 })
  return { ctx, source, boundary: source.turnBoundaryState() as SessionTurnBoundary }
}

describe('turn boundaries and stored-history access', () => {
  it('answers the latest, the count, and the existence of an event type from memory', async () => {
    const { ctx } = await world()
    const session = ctx.sessions.create(SessionId('summary'))
    session.append('turn/start', { turn: 1 })
    session.append('user/message', user('one'), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    session.append('user/message', user('two'), { surfaceOp: 'append' })
    expect(session.latestEvent(['turn/end'])?.seq).toBe(2)
    expect(session.latestEvent(['turn/start', 'turn/end'])?.seq).toBe(3)
    expect(session.latestEvent(['user/message'], 3)?.seq).toBe(1)
    expect(session.latestEvent(['request/context'])).toBeUndefined()
    expect(session.countOfEvent('user/message')).toBe(2)
    expect(session.hasEvent('turn/start')).toBe(true)
    expect(session.hasEvent('request/context')).toBe(false)
    expect(session.historySummary.lastSeqByType['turn/start']).toBe(3)
    expect(session.historicalReadCount).toBe(0)
  })

  it('captures the completed turn with its surface, per-type facts, and the rewrites in force', async () => {
    const { ctx, applications } = await world()
    const source = completedSource(ctx)
    const boundary = source.turnBoundaryState()
    expect(boundary?.baseSeq).toBe(4)
    expect(boundary?.surface).toEqual({ nodes: [1], replaceGeneration: 0 })
    expect(boundary?.summary).toEqual({
      countByType: { 'turn/start': 1, 'user/message': 1, 'request/context': 1, 'turn/end': 1 },
      lastSeqByType: { 'turn/start': 0, 'user/message': 1, 'request/context': 2, 'turn/end': 3 },
    })
    expect(boundary?.projectionOverrides?.map(override => override.seq)).toEqual([1])
    expect(boundary?.projectionOverrides?.[0]?.message.content).toEqual([{ type: 'text', text: 'projected' }])
    expect(applications).toEqual([2])
    expect(Object.isFrozen(boundary)).toBe(true)
  })

  it('keeps only the service states stored while the boundary is published', async () => {
    const { ctx } = await world()
    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      if (event.type === 'turn/end') session.setCheckpointState('at-boundary', { through: session.seq })
      if (event.type === 'turn/start') session.setCheckpointState('at-start', { through: session.seq })
    })
    const source = completedSource(ctx)
    expect(source.turnBoundaryState()?.contributors).toEqual({ 'at-boundary': { through: 4 } })
  })

  it('refuses a service state that cannot be stored losslessly', async () => {
    const { ctx } = await world()
    const session = ctx.sessions.create(SessionId('unserializable'))
    expect(() => {
      session.setCheckpointState('svc', { turn: Number.NaN })
    }).toThrow('not losslessly JSON-serializable')
  })
})

describe('window restore from a turn boundary', () => {
  function windowOptions(source: Session, boundary: SessionTurnBoundary, reads: { count: number }) {
    return {
      seed: structuredClone(source.events.slice(boundary.baseSeq)),
      meta: header,
      seedSource: 'persistence' as const,
      history: resolver(source, reads, boundary.baseSeq),
      surface: boundary.surface,
      boundary,
    }
  }

  it('restores a window and completes a turn without reading the stored prefix', async () => {
    const { ctx, source, boundary } = await continued()
    const expected = source.deriveMessages()
    const reads = { count: 0 }
    const session = ctx.sessions.prepare(windowId, windowOptions(source, boundary, reads))
    expect(session.firstResidentSeq).toBe(boundary.baseSeq)
    expect(session.deriveMessages()).toEqual(expected)
    // Only the surface nodes before the window are read; nothing else of the prefix.
    expect(reads.count).toBe(boundary.surface.nodes.length)
    session.append('user/message', user('follow-up'), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const next = session.turnBoundaryState()
    // The end-of-seed marker follows the boundary before the two appended events.
    expect(next?.baseSeq).toBe(boundary.baseSeq + 4)
    expect(next?.summary.countByType['user/message']).toBe(2)
    expect(next?.projectionOverrides?.map(override => override.seq)).toEqual([1])
    expect(session.countOfEvent('request/context')).toBe(1)
    expect(reads.count).toBe(boundary.surface.nodes.length)
  })

  it('adopts a window that opens exactly at its boundary', async () => {
    const { ctx } = await world()
    const source = completedSource(ctx)
    const boundary = source.turnBoundaryState() as SessionTurnBoundary
    const reads = { count: 0 }
    const options = windowOptions(source, boundary, reads)
    const session = ctx.sessions.prepare(windowId, { ...options, seed: [] })
    expect(session.firstResidentSeq).toBe(boundary.baseSeq)
    expect(session.eventsFrom(boundary.baseSeq).map(event => event.type)).toEqual(['session/end-seed'])
    expect(session.deriveMessages()).toEqual(source.deriveMessages())
    expect(session.append('turn/start', { turn: 2 }).seq).toBe(boundary.baseSeq + 1)
    expect(reads.count).toBe(boundary.surface.nodes.length)
  })

  it('refuses an empty window whose boundary state describes another sequence', async () => {
    const { ctx, source, boundary } = await continued()
    const options = windowOptions(source, boundary, { count: 0 })
    expect(() => ctx.sessions.prepare(windowId, { ...options, seed: [], boundary: { ...boundary, baseSeq: boundary.baseSeq + 1 } }))
      .toThrow(`restores a window at seq ${String(boundary.baseSeq)}, but its boundary state describes seq ${String(boundary.baseSeq + 1)}`)
  })

  it('reads the stored surface node of an empty window when a rewrite targets it', async () => {
    const { ctx } = await world()
    const source = Session.create(sourceId)
    const original = source.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({ callId: CallId('call-boundary'), content: [{ type: 'text', text: 'original' }], isError: false }),
    }, { surfaceOp: 'append' })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const boundary = source.turnBoundaryState() as SessionTurnBoundary
    const reads = { count: 0 }
    const session = ctx.sessions.prepare(windowId, { ...windowOptions(source, boundary, reads), seed: [] })
    expect(reads.count).toBe(0)
    const block = original.data.message.content[0]
    if (block.type !== 'tool-result') throw new Error('the fixture result is not a tool-result block')
    const rewritten = { ...block, content: [{ type: 'text' as const, text: 'rewritten' }] }
    session.append('tool/result', {
      ...original.data,
      message: freezeMessage({ ...original.data.message, content: [rewritten] }),
    }, { surfaceOp: { op: 'replace', start: 0, end: 0 }, sourceEventSeqs: [0] })
    // The rewrite check reads the one node it targets, and nothing else.
    expect(reads.count).toBe(1)
    expect(session.deriveMessages().map(message => message.content)).toEqual([[rewritten]])
    expect(reads.count).toBeLessThanOrEqual(2)
  })

  it('resolves the latest stored event of a type with that one read', async () => {
    const { ctx, source, boundary } = await continued()
    const reads = { count: 0 }
    const session = ctx.sessions.prepare(windowId, windowOptions(source, boundary, reads))
    expect(session.latestEvent(['request/context'])?.seq).toBe(2)
    expect(reads.count).toBe(1)
    expect(session.latestEvent(['turn/start'])?.seq).toBe(boundary.baseSeq)
    // A bound that excludes every resident match leaves only what the summary knows.
    expect(session.latestEvent(['session/end-seed'], 0)).toBeUndefined()
    expect(session.latestEvent(['turn/end', 'user/message'], 2)?.seq).toBe(1)
    expect(reads.count).toBe(2)
  })

  it('hands a restored window the service states stored at its boundary', async () => {
    const { ctx } = await world()
    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      if (event.type === 'turn/end') session.setCheckpointState('meter', { consumed: session.seq })
    })
    const source = completedSource(ctx)
    source.append('turn/start', { turn: 2 })
    const boundary = source.turnBoundaryState() as SessionTurnBoundary
    const session = ctx.sessions.prepare(windowId, windowOptions(source, boundary, { count: 0 }))
    expect(session.checkpointState('meter')).toEqual({ consumed: boundary.baseSeq })
    expect(session.checkpointState('absent')).toBeUndefined()
  })

  it('refuses boundary state that describes another sequence', async () => {
    const { ctx, source, boundary } = await continued()
    const options = windowOptions(source, boundary, { count: 0 })
    expect(() => ctx.sessions.prepare(windowId, { ...options, boundary: { ...boundary, baseSeq: boundary.baseSeq + 1 } }))
      .toThrow(`restores a window at seq ${String(boundary.baseSeq)}, but its boundary state describes seq ${String(boundary.baseSeq + 1)}`)
  })

  it('streams a stored range in order and refuses a sequence gap', async () => {
    const { ctx, source, boundary } = await continued()
    let gap = false
    const options = windowOptions(source, boundary, { count: 0 })
    const session = ctx.sessions.prepare(windowId, {
      ...options,
      history: {
        firstSeq: boundary.baseSeq,
        eventAt: seq => source.eventAt(seq),
        readRange: (from, to, visit) => {
          for (let seq = from; seq < to; seq += 1) visit(source.eventAt(seq + (gap ? 1 : 0))!)
        },
      },
    })
    const visited: number[] = []
    session.readEvents(2, 5, (event) => { visited.push(event.seq) })
    expect(visited).toEqual([2, 3, 4])
    gap = true
    expect(() => {
      session.readEvents(0, 2, () => {})
    }).toThrow('history event has seq 1, expected 0')
    gap = false
    expect(session.events.map(event => event.seq)).toEqual([0, 1, 2, 3, 4, 5])
  })
})

describe('window restore without boundary state', () => {
  /** A source continued past a turn whose surface still holds its user message. */
  async function continued() {
    const { ctx } = await world()
    const source = completedSource(ctx)
    source.append('turn/start', { turn: 2 })
    return { ctx, source, baseSeq: source.turnBoundaryState()?.baseSeq ?? 0 }
  }

  /** Restore the window of `source` through a counting resolver and no boundary state. */
  async function restoreWithoutState(source: Session, baseSeq: number, reads: { count: number }) {
    const { ctx } = await world()
    return ctx.sessions.prepare(windowId, {
      seed: structuredClone(source.events.slice(baseSeq)),
      meta: header,
      seedSource: 'persistence',
      history: resolver(source, reads, baseSeq),
      surface: { nodes: [1], replaceGeneration: 0 },
    })
  }

  it('walks back through history for the latest stored event', async () => {
    const { source, baseSeq } = await continued()
    const reads = { count: 0 }
    const session = await restoreWithoutState(source, baseSeq, reads)
    expect(session.latestEvent(['request/context'])?.seq).toBe(2)
    expect(reads.count).toBe(2)
  })

  it('counts the stored prefix event by event', async () => {
    const { source, baseSeq } = await continued()
    const reads = { count: 0 }
    const session = await restoreWithoutState(source, baseSeq, reads)
    expect(session.countOfEvent('user/message')).toBe(1)
    expect(reads.count).toBe(baseSeq)
    expect(session.hasEvent('turn/start')).toBe(true)
  })

  it('replays stored projection events when no boundary state carries their rewrites', async () => {
    const { source, baseSeq } = await continued()
    const reads = { count: 0 }
    const session = await restoreWithoutState(source, baseSeq, reads)
    expect(session.deriveMessages()).toEqual(source.deriveMessages())
    expect(reads.count).toBeGreaterThanOrEqual(4)
  })
})

describe('boundary state derived from a resident log', () => {
  it('equals the boundary the same turn captured', async () => {
    const { source } = await continued()
    expect(source.boundaryStateAt(4)).toEqual(source.turnBoundaryState())
  })

  it('describes the start of an empty log', async () => {
    const { ctx } = await world()
    expect(ctx.sessions.create(SessionId('empty')).boundaryStateAt(0)).toEqual({
      baseSeq: 0,
      summary: { countByType: {}, lastSeqByType: {} },
      surface: { nodes: [], replaceGeneration: 0 },
      projectionOverrides: [],
    })
  })

  it('describes the start of a log whose types all come later', async () => {
    const plain = Session.create(SessionId('plain'))
    plain.append('turn/start', { turn: 1 })
    expect(plain.boundaryStateAt(0)).toEqual({
      baseSeq: 0,
      summary: { countByType: {}, lastSeqByType: {} },
      surface: { nodes: [], replaceGeneration: 0 },
      projectionOverrides: [],
    })
  })

  it('finds no stored request state in a log that never recorded one', async () => {
    const { ctx } = await world()
    const source = Session.create(sourceId)
    source.append('turn/start', { turn: 1 })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const boundary = source.turnBoundaryState() as SessionTurnBoundary
    const session = ctx.sessions.prepare(windowId, {
      seed: [], meta: header, seedSource: 'persistence',
      history: resolver(source, { count: 0 }, boundary.baseSeq), surface: boundary.surface, boundary,
    })
    expect(session.requestHeader()).toBeUndefined()
    expect(session.requestContext()).toBeUndefined()
    expect(session.countOfEvent('request/header')).toBe(0)
    expect(session.historicalReadCount).toBe(0)
  })

  it('is undefined wherever it could not be exact', async () => {
    const { ctx, source, boundary } = await continued()
    // Not after a completed turn, past the end, or not a sequence at all.
    expect(source.boundaryStateAt(3)).toBeUndefined()
    expect(source.boundaryStateAt(6)).toBeUndefined()
    expect(source.boundaryStateAt(-1)).toBeUndefined()
    expect(source.boundaryStateAt(1.5)).toBeUndefined()
    // A rewrite produced after the boundary would have replaced the one in force there.
    source.append('request/context', { provider: 'mock', model: 'later' })
    expect(source.boundaryStateAt(4)).toBeUndefined()
    // A windowed session holds no resident history to derive from.
    const session = ctx.sessions.prepare(windowId, {
      seed: structuredClone(source.events.slice(boundary.baseSeq)),
      meta: header,
      seedSource: 'persistence',
      history: resolver(source, { count: 0 }, boundary.baseSeq),
      surface: boundary.surface,
      boundary,
    })
    expect(session.boundaryStateAt(4)).toBeUndefined()
  })
})
