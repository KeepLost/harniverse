/**
 * A windowed session under the token meter: the meter stores its replay state
 * at each turn end, a window resumes from that state without touching the
 * stored prefix, and every other stored state folds the prefix exactly once.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { TokenUsage, UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, Session, SessionId, canonicalHeader } from '@deepseek-ai/dsh-session'
import type { EpochHeader, SessionHistorySource, SessionTurnBoundary } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'

const USAGE: TokenUsage = { inputTokens: 20, cacheReadTokens: 3, cacheWriteTokens: 4, outputTokens: 7, reasoningTokens: 6 }

function header(model: string, extras: Omit<EpochHeader, 'config'> = {}): EpochHeader {
  return canonicalHeader({ config: { provider: 'mock', model }, ...extras })
}

const FULL_REQUEST = header('deepseek-v4-flash', {
  system: 'system context',
  tools: [{ name: 'read', description: 'read', parameters: { type: 'object' } }],
})

function user(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** One successful model call inside `turn`: its step boundaries, chunks with usage, and message; `null` logs no request header. */
function appendCall(session: Session, request: EpochHeader | null, turn: number): void {
  session.append('step/start', { turn, step: 1 })
  if (request !== null) session.append('request/header', { header: request, reason: 'initial' })
  const sources: number[] = []
  for (const chunk of [
    { type: 'block-start' as const, index: 0, blockType: 'text' as const },
    { type: 'text-delta' as const, index: 0, text: 'provider answer' },
    { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: 'provider answer' } },
    { type: 'usage' as const, usage: USAGE },
    { type: 'finish' as const, reason: { kind: 'stop' as const } },
  ]) {
    sources.push(session.append('assistant/chunk', { turn, step: 1, chunk }).seq)
  }
  session.append('assistant/message', {
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'a longer rewritten durable answer' }],
      source: { kind: 'model', provider: 'mock', model: 'deepseek-v4-flash' },
    }),
    usage: USAGE,
  }, { surfaceOp: 'append', sourceEventSeqs: sources })
  session.append('step/end', { turn, step: 1 })
}

interface Completed {
  readonly ctx: Context
  readonly service: TokenMeter
  readonly session: Session
  readonly expected: TokenMeasurement
  readonly boundary: SessionTurnBoundary
  /** Sequences of the chunks the assistant message cites. */
  readonly chunks: readonly number[]
}

/** What the first turn of a metered live session holds when it completes. */
interface FirstTurn {
  /** The request header its model call logs; `null` logs none. */
  readonly request?: EpochHeader | null
  /** Whether the turn makes a model call at all. */
  readonly call?: boolean
  /** Whether a second step is left open when the turn ends. */
  readonly openStep?: boolean
}

/** A metered live session that completed its first turn, with the state that turn's boundary stored. */
async function completed(options: FirstTurn = {}): Promise<Completed> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(TokenMeter)
  const service = ctx.tokenMeter
  const session = ctx.sessions.create(SessionId('metered'))
  // A reader creates the state the listener then keeps storing at each turn end.
  service.measure(session)
  session.append('user/message', user('question'), { surfaceOp: 'append' })
  session.append('turn/start', { turn: 1 })
  if (options.call !== false) appendCall(session, options.request === undefined ? FULL_REQUEST : options.request, 1)
  if (options.openStep) session.append('step/start', { turn: 1, step: 2 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const chunks = session.events.filter(event => event.type === 'assistant/chunk').map(event => event.seq)
  const boundary = session.turnBoundaryState() as SessionTurnBoundary
  return { ctx, service, session, expected: service.measure(session), boundary, chunks }
}

/** The window opening at the completed turn of `source`, resolved through `history` and carrying `contributors`. */
function windowOver(
  source: Completed,
  history: SessionHistorySource,
  contributors: Record<string, unknown> = source.boundary.contributors ?? {},
): Session {
  const id = SessionId('window')
  return source.ctx.sessions.prepare(id, {
    seed: [],
    meta: { id, version: SESSION_FORMAT_VERSION, createdAt: 1 },
    seedSource: 'persistence',
    history,
    surface: source.boundary.surface,
    boundary: { ...source.boundary, contributors },
  })
}

/** A resolver over a source log that records every stored read by sequence. */
function recorded(source: Completed, reads: number[]): SessionHistorySource {
  const events = source.session.events
  return {
    firstSeq: source.boundary.baseSeq,
    eventAt: (seq) => {
      reads.push(seq)
      return events[seq]
    },
  }
}

/** A resolver that refuses every stored read. */
function sealed(source: Completed): SessionHistorySource {
  return {
    firstSeq: source.boundary.baseSeq,
    eventAt: () => {
      throw new Error('stored read')
    },
  }
}

/** The stored prefix of `source`, which exactly one complete replay reads through. */
function storedSequences(source: Completed): number[] {
  return source.session.events.slice(0, source.boundary.baseSeq).map(event => event.seq)
}

/** A window holds the marker its construction appended, one event beyond the session it was cut from. */
function expectWindowMeasurement(actual: TokenMeasurement, expected: TokenMeasurement): void {
  expect({ ...actual, logRevision: 0 }).toEqual({ ...expected, logRevision: 0 })
  expect(actual.logRevision).toBe(expected.logRevision + 1)
}

describe('TokenMeter over a windowed session', () => {
  it('stores its state while a turn ends, and a window over that turn measures the same without a stored read', async () => {
    const source = await completed()
    const state = source.boundary.contributors?.['token-meter'] as Record<string, unknown> | undefined
    expect(state).toMatchObject({
      consumedEvents: source.boundary.baseSeq,
      surfaceTokens: source.expected.surfaceTokens,
      surface: source.expected.nodes,
    })

    const window = windowOver(source, sealed(source))

    expectWindowMeasurement(source.service.measure(window), source.expected)
    expect(window.historicalReadCount).toBe(0)
    await source.ctx.fiber.dispose()
  })

  it('keeps storing the state at every turn the windowed session completes later', async () => {
    const source = await completed()
    const reads: number[] = []
    const window = windowOver(source, recorded(source, reads))
    source.ctx.sessions.enter(window)
    expectWindowMeasurement(source.service.measure(window), source.expected)
    expect(reads).toEqual([])

    window.append('turn/start', { turn: 2 })
    appendCall(window, FULL_REQUEST, 2)
    window.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    const next = window.turnBoundaryState()
    expect(next?.contributors?.['token-meter']).toMatchObject({ consumedEvents: next?.baseSeq })
    expect(source.service.measure(window).logRevision).toBe(window.seq)
    // Capturing that boundary priced the surface nodes the window replaced; the meter itself read nothing.
    expect(reads).toEqual([...source.boundary.surface.nodes])
    await source.ctx.fiber.dispose()
  })

  it('folds the stored prefix once when the boundary stored no state', async () => {
    const source = await completed()
    const reads: number[] = []
    const window = windowOver(source, recorded(source, reads), {})

    expectWindowMeasurement(source.service.measure(window), source.expected)
    expect(reads).toEqual(storedSequences(source))
    expect(window.historicalReadCount).toBe(source.boundary.baseSeq)
    await source.ctx.fiber.dispose()
  })

  it('streams the stored prefix once when the source can seek', async () => {
    const source = await completed()
    const reads: number[] = []
    const ranges: [number, number][] = []
    const events = source.session.events
    const window = windowOver(source, {
      ...recorded(source, reads),
      readRange: (fromSeq, toSeq, visit) => {
        ranges.push([fromSeq, toSeq])
        for (let seq = fromSeq; seq < toSeq; seq += 1) visit(events[seq]!)
      },
    }, {})

    expectWindowMeasurement(source.service.measure(window), source.expected)
    expect(ranges).toEqual([[0, source.boundary.baseSeq]])
    // The usage anchor re-reads only the chunks its assistant message cites.
    expect(reads).toEqual([...source.chunks])
    await source.ctx.fiber.dispose()
  })

  it('resumes a state that carries neither a request envelope nor an anchor', async () => {
    const source = await completed({ call: false })

    // With no anchor, the surface alone is priced heuristically.
    expect(source.expected.baseline).toEqual({ kind: 'estimated', tokens: source.expected.surfaceTokens })
    const window = windowOver(source, sealed(source))
    expectWindowMeasurement(source.service.measure(window), source.expected)
    expect(window.historicalReadCount).toBe(0)
    await source.ctx.fiber.dispose()
  })

  it('resumes an anchor that was priced without a request envelope', async () => {
    const source = await completed({ request: null })

    expect(source.expected.baseline.kind).toBe('estimated')
    const window = windowOver(source, sealed(source))
    expectWindowMeasurement(source.service.measure(window), source.expected)
    expect(window.historicalReadCount).toBe(0)
    await source.ctx.fiber.dispose()
  })

  it('resumes a request envelope without a system prompt or tools', async () => {
    const source = await completed({ request: header('deepseek-v4-flash') })

    expectWindowMeasurement(source.service.measure(windowOver(source, sealed(source))), source.expected)
    await source.ctx.fiber.dispose()
  })

  it('resumes a step left open at the boundary together with the rest of the state', async () => {
    const source = await completed({ openStep: true })
    const reads: number[] = []
    const window = windowOver(source, recorded(source, reads))
    expectWindowMeasurement(source.service.measure(window), source.expected)
    expect(reads).toEqual([])

    for (const session of [window, source.session]) {
      session.append('step/end', { turn: 1, step: 2 })
      session.append('turn/start', { turn: 2 })
      appendCall(session, FULL_REQUEST, 2)
      session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    }

    // Later nodes sit one sequence further on the window, behind its marker.
    const pressure = (measurement: TokenMeasurement): unknown => ({
      ...measurement,
      logRevision: 0,
      nodes: measurement.nodes.map(node => node.tokens),
    })
    expect(pressure(source.service.measure(window))).toEqual(pressure(source.service.measure(source.session)))
    // Only the session's own boundary capture read the surface nodes the window replaced.
    expect(reads).toEqual([...source.boundary.surface.nodes])
    await source.ctx.fiber.dispose()
  })
})

interface State {
  readonly [field: string]: unknown
  readonly header: Record<string, unknown>
  readonly anchor: Record<string, unknown>
}

/** The state a completed source stored, typed by the sections it nests. */
function stateOf(source: Completed): State {
  const state = source.boundary.contributors?.['token-meter'] as Record<string, unknown>
  return { ...state, header: state['header'] as Record<string, unknown>, anchor: state['anchor'] as Record<string, unknown> }
}

describe('TokenMeter over a windowed session whose stored state it cannot use', () => {
  it('folds the stored prefix once when the state did not consume through the first sequence of the window', async () => {
    const source = await completed()
    const state = stateOf(source)
    for (const consumedEvents of [source.boundary.baseSeq - 1, '0', Number.NaN]) {
      const reads: number[] = []
      const window = windowOver(source, recorded(source, reads), { 'token-meter': { ...state, consumedEvents } })

      expectWindowMeasurement(source.service.measure(window), source.expected)
      expect(reads).toEqual(storedSequences(source))
    }
    await source.ctx.fiber.dispose()
  })

  it.each([
    ['a string', (_state: State) => 'state'],
    ['null', () => null],
    ['an array', () => []],
    ['a header that is not a record', (state: State) => ({ ...state, header: 7 })],
    ['a header without config', (state: State) => ({ ...state, header: {} })],
    ['a header without provider', (state: State) => ({ ...state, header: { config: {} } })],
    ['a header without model', (state: State) => ({ ...state, header: { config: { provider: 'mock' } } })],
    ['a header without a model name', (state: State) => ({ ...state, header: { config: { provider: 'mock', model: '' } } })],
    ['a header whose system prompt is not text', (state: State) => ({ ...state, header: { ...state.header, system: 7 } })],
    ['a header whose tools are not a list', (state: State) => ({ ...state, header: { ...state.header, tools: {} } })],
    ['a surface that is not a list', (state: State) => ({ ...state, surface: {} })],
    ['a surface node that is not a record', (state: State) => ({ ...state, surface: [1] })],
    ['a surface node without a sequence', (state: State) => ({ ...state, surface: [{}] })],
    ['a surface node with a fractional sequence', (state: State) => ({ ...state, surface: [{ seq: 0.5, tokens: 1 }] })],
    ['a surface node without a token count', (state: State) => ({ ...state, surface: [{ seq: 0, tokens: '1' }] })],
    ['a surface total that is not a number', (state: State) => ({ ...state, surfaceTokens: '5' })],
    ['a surface total that is not finite', (state: State) => ({ ...state, surfaceTokens: Number.POSITIVE_INFINITY })],
    ['no surface total', (state: State) => ({ ...state, surfaceTokens: undefined })],
    ['an open step that is not a record', (state: State) => ({ ...state, stepStart: 7 })],
    ['an open step without a turn', (state: State) => ({ ...state, stepStart: {} })],
    ['an open step without a step number', (state: State) => ({ ...state, stepStart: { turn: 1 } })],
    ['an open step without a surface total', (state: State) => ({ ...state, stepStart: { turn: 1, step: 1 } })],
    ['an anchor that is not a record', (state: State) => ({ ...state, anchor: 7 })],
    ['an anchor without a surface total', (state: State) => ({ ...state, anchor: {} })],
    ['an anchor without a baseline', (state: State) => ({ ...state, anchor: { ...state.anchor, baseline: undefined } })],
    ['an anchor whose envelope is not a record', (state: State) => ({ ...state, anchor: { ...state.anchor, header: 7 } })],
    ['an anchor baseline that is not a record', (state: State) => ({ ...state, anchor: { ...state.anchor, baseline: 'usage' } })],
    ['an anchor baseline without a token count', (state: State) => ({ ...state, anchor: { ...state.anchor, baseline: { kind: 'usage' } } })],
    ['an anchor baseline of an unknown kind', (state: State) => ({ ...state, anchor: { ...state.anchor, baseline: { kind: 'weird', tokens: 1 } } })],
    ['an anchor baseline of no pressure', (state: State) => ({ ...state, anchor: { ...state.anchor, baseline: { kind: 'none', tokens: 0 } } })],
    ['a usage baseline without usage', (state: State) => ({ ...state, anchor: { ...state.anchor, baseline: { kind: 'usage', tokens: 1 } } })],
  ])('folds the stored prefix once when the stored state is %s', async (_case, corrupt) => {
    const source = await completed()
    const reads: number[] = []
    const window = windowOver(source, recorded(source, reads), { 'token-meter': corrupt(stateOf(source)) })

    expectWindowMeasurement(source.service.measure(window), source.expected)
    expect(reads).toEqual(storedSequences(source))
    await source.ctx.fiber.dispose()
  })
})
