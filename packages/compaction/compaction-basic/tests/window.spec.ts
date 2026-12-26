/**
 * Compaction entry on a windowed session: the compaction lock, the open turn,
 * and the agent-request retention budget come from the newest events of their
 * kinds and from the open turn's own nodes, so nothing before the window is
 * read except the events that hold those facts.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CompactionId, ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { assertNoActiveCompaction, compactSurfaceRegion } from '@deepseek-ai/dsh-compaction-basic/src/region.ts'
import type { RegionDependencies } from '@deepseek-ai/dsh-compaction-basic/src/region.ts'
import type { SummarizationInput } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import LlmRuntime, { createMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'

const SIGNAL = new AbortController().signal
const MODEL = 'test-model'
const NODE_TOKENS = 10
const LOCK = CompactionId('stored-lock')
const LOGICAL_TARGET = { kind: 'model', selection: { provider: 'logical-provider', model: 'logical-model' } } as const

class WindowAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 200_000 } })
  }

  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'summary' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'summary' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** A context whose meter prices every surface node alike and whose projections hold no state, so neither reads the log. */
function createContext(): Context {
  const ctx = new Context()
  void new LlmRuntime(ctx)
  ctx.llm.registerAdapter([MODEL], new WindowAdapter())
  const measure = (session: Session): TokenMeasurement => {
    const nodes = session.surface.nodes.map(seq => ({ seq, tokens: NODE_TOKENS }))
    const surfaceTokens = NODE_TOKENS * nodes.length
    return {
      logRevision: session.seq,
      baseline: { kind: 'estimated', tokens: 0 },
      surfaceDeltaTokens: surfaceTokens,
      totalTokens: surfaceTokens,
      surfaceTokens,
      nodes,
    }
  }
  ctx.provide('tokenMeter', { measure, estimateMessage: () => 1 })
  ctx.provide('sessionProjections', { registerHost: () => ({ stateOf: () => null }) })
  return ctx
}

class FixedSummaryEngine extends BasicCompactionEngine {
  constructor(ctx: Context) {
    super(ctx, { auto: false })
  }

  protected override async summarize() {
    return { summary: [{ type: 'text' as const, text: 'summary' }], provider: MODEL, model: MODEL }
  }
}

class ExposedEngine extends BasicCompactionEngine {
  runSummarize(input: SummarizationInput, owner: Agent) {
    return this.summarize(input, owner)
  }
}

function agent(session: Session): Agent {
  return { session, options: { provider: MODEL, model: MODEL } } as Agent
}

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** Three closed turns of one user and one assistant message; the first turn routes the request header. */
function sourceLog(): Session {
  const session = Session.create(SessionId('windowed-source'))
  for (let turn = 1; turn <= 3; turn += 1) {
    session.append('turn/start', { turn })
    session.append('user/message', user(`${turn} prompt`), { surfaceOp: 'append' })
    if (turn === 1) {
      session.append('request/header', { header: { config: { provider: MODEL, model: MODEL } }, reason: 'initial' })
    }
    session.append('assistant/message', {
      turn,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: `${turn} answer` }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return session
}

/** The stored seqs a compaction of `source` legitimately reads: its surface nodes and its request header. */
const STORED_FACTS = [1, 2, 3, 6, 7, 10, 11]

/** The unpublished empty window at the last completed turn of `source`, over a resolver recording every stored read. */
function restoreWindow(source: Session, id: SessionId, reads: number[]): Session {
  const events = [...source.events]
  const boundary = events.findLast(event => event.type === 'turn/end')!.seq + 1
  const state = source.boundaryStateAt(boundary)
  if (state === undefined) throw new Error(`no turn boundary at seq ${boundary}`)
  return Session.fromRestore(id, [] as SessionEvent[], structuredClone({ ...source.header, id }), {
    firstSeq: boundary,
    eventAt: (seq) => {
      reads.push(seq)
      return events[seq]
    },
  }, { nodes: [...source.surface.nodes], replaceGeneration: source.surface.replaceGeneration }, undefined, state)
}

function dependencies(ctx: Context): RegionDependencies {
  return {
    meter: ctx.tokenMeter,
    summarize: async () => ({ summary: [{ type: 'text', text: 'summary' }], provider: MODEL, model: MODEL }),
  }
}

describe('compaction lock on a windowed session', () => {
  /** One closed turn whose compaction never closed; `stale` adds the seed boundary that proves the orphan stale. */
  function lockedSource(): Session {
    const source = Session.create(SessionId('locked-source'))
    source.append('turn/start', { turn: 1 })
    source.append('compaction/start', { compactionId: LOCK, turn: 1 })
    source.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
    return source
  }

  it('refuses a compaction left open inside the window without reading the stored prefix', () => {
    const reads: number[] = []
    const windowed = restoreWindow(lockedSource(), SessionId('open-lock-window'), reads)
    windowed.append('turn/start', { turn: 2 })
    windowed.append('compaction/start', { compactionId: LOCK, turn: 2 })
    expect(() => { assertNoActiveCompaction(windowed, 'automatic pressure compaction') })
      .toThrow(new ManualCompactionError('busy', 'automatic pressure compaction: compaction already in progress; the session compaction lock is already active'))
    expect(reads).toEqual([])
    expect(windowed.historicalReadCount).toBe(0)
  })

  it('treats a start left open before the window as stale behind the resident seed boundary, reading only that start and the turn end', () => {
    const reads: number[] = []
    const windowed = restoreWindow(lockedSource(), SessionId('stale-lock-window'), reads)
    expect(windowed.firstResidentSeq).toBeGreaterThan(0)
    expect(() => { assertNoActiveCompaction(windowed, 'agent-request compaction') }).not.toThrow()
    expect([...new Set(reads)].sort((a, b) => a - b)).toEqual([1, 2])
  })
})

describe('manual compaction entry on a windowed session', () => {
  it('refuses while the window holds an open turn', async () => {
    const reads: number[] = []
    const windowed = restoreWindow(sourceLog(), SessionId('open-turn-window'), reads)
    windowed.append('turn/start', { turn: 4 })
    await expect(compactSurfaceRegion(dependencies(createContext()), windowed, 1, 3, agent(windowed), { owner: null, stability: 'selected-span' }))
      .rejects.toThrow(new ManualCompactionError('busy', 'manual compaction: the session already has an open turn'))
    expect([...new Set(reads)].sort((a, b) => a - b)).toEqual([1, 3, 6, 7, 10, 11])
  })

  it('compacts a span between turns, reading only the stored surface nodes, the request header, and the turn end', async () => {
    const reads: number[] = []
    const windowed = restoreWindow(sourceLog(), SessionId('manual-window'), reads)
    const result = await compactSurfaceRegion(dependencies(createContext()), windowed, 1, 7, agent(windowed), { owner: null, stability: 'selected-span' })
    expect(result.shadowedSeqs).toEqual([1, 3, 6, 7])
    expect(result.shadowedRange).toEqual({ start: 1, end: 7 })
    expect([...new Set(reads)].sort((a, b) => a - b)).toEqual([...STORED_FACTS, 12])
  })
})

describe('agent-request compaction on a windowed session', () => {
  it('retains exactly the open turn and compacts the span a full session compacts', async () => {
    const source = sourceLog()
    const reads: number[] = []
    const windowed = restoreWindow(source, SessionId('retention-window'), reads)
    for (const session of [source, windowed]) {
      session.append('turn/start', { turn: 4 })
      session.append('user/message', user('4 prompt'), { surfaceOp: 'append' })
    }
    const expected = await new FixedSummaryEngine(createContext()).compactIfNeeded(agent(source), 'agent-request', SIGNAL)
    const actual = await new FixedSummaryEngine(createContext()).compactIfNeeded(agent(windowed), 'agent-request', SIGNAL)
    expect(actual).toMatchObject({
      shadowedSeqs: expected?.shadowedSeqs,
      shadowedRange: expected?.shadowedRange,
      shadowedTokenCount: expected?.shadowedTokenCount,
    })
    expect(expected?.shadowedSeqs).toEqual([1, 3, 6, 7, 10, 11])
    expect([...new Set(reads)].sort((a, b) => a - b)).toEqual(STORED_FACTS)
  })
})

describe('summarizer route on a windowed session', () => {
  it('asks the model-policy service for the durable target instead of folding the log', async () => {
    const reads: number[] = []
    const windowed = restoreWindow(sourceLog(), SessionId('target-window'), reads)
    const ctx = createContext()
    const targetOf = vi.fn(() => LOGICAL_TARGET)
    const concreteTarget = vi.fn(() => ({ provider: MODEL, model: MODEL }))
    ctx.provide('modelPolicy', { targetOf, concreteTarget })

    const output = await new ExposedEngine(ctx).runSummarize({ messages: [] }, agent(windowed))

    expect(output).toMatchObject({ provider: MODEL, model: MODEL })
    expect(targetOf).toHaveBeenCalledExactlyOnceWith(windowed)
    expect(concreteTarget).toHaveBeenCalledExactlyOnceWith(windowed, LOGICAL_TARGET)
    expect(reads).toEqual([2])
  })
})
