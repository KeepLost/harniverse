import { describe, expect, it } from 'vitest'
import { CallId, createAssistantMessage, createToolResultMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { RetryId } from '@deepseek-ai/dsh-llm-retry'
import type { FinishReason, LlmFailure, LlmWireAttempt, LlmWireAttemptOutcome, StreamChunk } from '@deepseek-ai/dsh-llm'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title'
import type { SessionTitleSource } from '@deepseek-ai/dsh-session-title'
import {
  SESSION_QUERY_USAGE_DEFAULT_LIMIT,
  SESSION_QUERY_USAGE_MAX_LIMIT,
  SessionQueryError,
  SessionUsageCursor,
  createUsageFold,
  decodeUsageCursor,
  encodeUsageCursor,
  normalizeUsageReadRequest,
  normalizeUsageSummaryRequest,
} from '@deepseek-ai/dsh-session-query'
import { TestSessionQueryEngine } from './test-service.ts'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'

const SESSION = SessionId('session')

function header(extra: Partial<SessionHeader> = {}): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: SESSION, createdAt: 1, ...extra }
}

function requestHeader(
  seq: number,
  provider: string,
  model: string,
  params: { maxTokens?: number; temperature?: number; stop?: string[]; reasoningEffort?: ReasoningEffortId } = {},
): SessionEvent {
  return {
    type: 'request/header',
    seq,
    time: seq,
    data: { header: { config: { provider, model, ...params } }, reason: 'initial' },
  }
}

function usageChunk(seq: number, turn: number, step: number, inputTokens: number): SessionEvent {
  return {
    type: 'assistant/chunk',
    seq,
    time: seq,
    data: { turn, step, chunk: { type: 'usage', usage: { inputTokens, outputTokens: 3, cacheReadTokens: 5 } } },
  }
}

function message(
  seq: number,
  turn: number,
  step: number,
  usage?: { inputTokens: number; outputTokens: number; reasoningTokens?: number },
): SessionEvent {
  return {
    type: 'assistant/message',
    seq,
    time: seq,
    surfaceOp: 'append',
    data: {
      turn,
      step,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'deepseek', model: 'chat' } }),
      ...usage === undefined ? {} : { usage },
    },
  }
}

const stepStart = (seq: number, turn: number, step: number): SessionEvent =>
  ({ type: 'step/start', seq, time: seq, data: { turn, step } })
const stepEnd = (seq: number, turn: number, step: number): SessionEvent =>
  ({ type: 'step/end', seq, time: seq, data: { turn, step } })
const turnStart = (seq: number, turn: number): SessionEvent => ({ type: 'turn/start', seq, time: seq, data: { turn } })
const turnEnd = (seq: number, turn: number): SessionEvent =>
  ({ type: 'turn/end', seq, time: seq, data: { turn, reason: { kind: 'completed' } } })

function toolCall(seq: number, callId: string, name: string): SessionEvent {
  return { type: 'tool/call', seq, time: seq, data: { turn: 1, step: 1, callId: CallId(callId), name, arguments: '{}' } }
}

function toolResult(
  seq: number,
  callId: string,
  report?: { vendor: string; requests: number },
  isError = false,
): SessionEvent {
  return {
    type: 'tool/result',
    seq,
    time: seq,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: CallId(callId), content: [{ type: 'text', text: 'done' }], isError }),
      ...report === undefined ? {} : { usage: report },
    },
  }
}

function codeDispatch(seq: number, isError: boolean, report: { vendor: string; requests: number } | null = { vendor: 'firecrawl', requests: 1 }): SessionEvent {
  return {
    type: 'tool/code-dispatch',
    seq,
    time: seq,
    data: {
      rootCallId: CallId('run'),
      parentCallId: CallId('run'),
      subCallId: CallId('run:code:1'),
      name: 'web_fetch',
      arguments: '{}',
      isError,
      content: [],
      ...report === null ? {} : { usage: report },
    },
  }
}

function title(seq: number, source: SessionTitleSource, usage?: { inputTokens: number; outputTokens: number }): SessionEvent {
  return {
    type: 'session/title',
    seq,
    time: seq,
    data: { title: 'A title', messageSeqs: [], source, ...usage === undefined ? {} : { usage } },
  }
}

type TokenCount = { inputTokens: number; outputTokens: number }

/** A compaction summary, with the usage of its request unless `usage` is `null`. */
function summary(seq: number, usage: TokenCount | null = { inputTokens: 100, outputTokens: 40 }): SessionEvent {
  return {
    type: 'compaction/summary',
    seq,
    time: seq,
    data: {
      compactionId: CompactionId('round'),
      summary: [{ type: 'text', text: 'summary' }],
      shadowedRange: { start: 0, end: 3 },
      shadowedSeqs: [1, 2],
      shadowedTokenCount: 20,
      provider: 'deepseek',
      model: 'chat',
      ...usage === null ? {} : { usage },
    },
  }
}

function foldAll(events: readonly SessionEvent[], extra: Partial<SessionHeader> = {}, final = false): ReturnType<ReturnType<typeof createUsageFold>['push']>[] {
  const fold = createUsageFold(header(extra))
  return [...events.map(event => fold.push(event)), fold.finish(final)]
}

const flat = (events: readonly SessionEvent[], extra: Partial<SessionHeader> = {}): ReturnType<ReturnType<typeof createUsageFold>['push']>[number][] =>
  foldAll(events, extra).flat()

/** The outcome fields of a step row whose log detailed no wire attempt. */
const UNDETAILED = { finish: '', attempts: 0, retries: 0, ttftMs: null, decodeMs: null, durationMs: null, code: '', status: null, endpoint: '' }

/** The lineage fields of a row under the default header: an ordinary session. */
const PLAIN = { parentSessionId: null, origin: null, delegationDepth: null, agentProfile: null }

/** The request params of a row whose `request/header` named none. */
const NO_PARAMS = { params: null }

describe('usage fold', () => {
  it('records one step row for an assistant message that reports usage, with absent buckets at zero', () => {
    const rows = flat([requestHeader(0, 'deepseek', 'chat'), message(1, 1, 1, { inputTokens: 10, outputTokens: 4, reasoningTokens: 2 })])
    expect(rows).toEqual([{
      family: 'llm', sessionId: SESSION, seq: 1, time: 1, turn: 1, step: 1, kind: 'step',
      provider: 'deepseek', model: 'chat', inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 2,
      ...UNDETAILED, ...NO_PARAMS, ...PLAIN,
    }])
  })

  it('settles a usage chunk as its own row when the step message reports no usage, on the route the request header named', () => {
    const rows = flat([requestHeader(0, 'deepseek', 'reasoner'), usageChunk(1, 1, 1, 7), message(2, 1, 1)])
    expect(rows).toEqual([{
      family: 'llm', sessionId: SESSION, seq: 1, time: 1, turn: 1, step: 1, kind: 'step',
      provider: 'deepseek', model: 'reasoner', inputTokens: 7, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 0, reasoningTokens: 0,
      ...UNDETAILED, ...NO_PARAMS, ...PLAIN,
    }])
  })

  it('keeps one row per attempt: the failed attempt closed by its retry, then the message that reports the retry', () => {
    const rows = flat([
      requestHeader(0, 'p', 'm'),
      stepStart(1, 1, 1),
      usageChunk(2, 1, 1, 11),
      usageChunk(3, 1, 1, 15),
      message(4, 1, 1, { inputTokens: 15, outputTokens: 2 }),
    ])
    expect(rows.map(row => [row.seq, row.family === 'llm' ? row.inputTokens : 0])).toEqual([[2, 11], [4, 15]])
  })

  it('closes an unsettled chunk at the next step, at step end, at the next turn, and at turn end', () => {
    for (const closer of [stepStart(2, 1, 2), stepEnd(2, 1, 1), turnStart(2, 2), turnEnd(2, 1)]) {
      const rows = flat([usageChunk(1, 1, 1, 9), closer]).filter(row => row.family === 'llm')
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ seq: 1, inputTokens: 9 })
    }
    expect(flat([usageChunk(1, 1, 1, 9), stepStart(2, 1, 1)])).toHaveLength(0)
  })

  it('settles an open chunk at a final log end and carries it across a non-final pass', () => {
    expect(foldAll([usageChunk(1, 1, 1, 9)], {}, true).flat()).toMatchObject([{ seq: 1 }])
    const fold = createUsageFold(header())
    expect(fold.push(usageChunk(1, 1, 1, 9))).toEqual([])
    expect(fold.finish(false)).toEqual([])
    const resumed = createUsageFold(header(), fold.state())
    expect(resumed.push(message(2, 1, 1, { inputTokens: 20, outputTokens: 1 }))).toMatchObject([{ seq: 2, inputTokens: 20 }])
    expect(resumed.state().pendingChunk).toBeNull()
  })

  it('records compaction summaries and provider title requests as rows outside any turn', () => {
    const rows = flat([
      summary(1),
      title(2, { kind: 'user' }, { inputTokens: 1, outputTokens: 1 }),
      title(3, { kind: 'provider', provider: SessionTitleProviderId('t') }, { inputTokens: 1, outputTokens: 1 }),
      title(4, { kind: 'provider', provider: SessionTitleProviderId('t'), model: { provider: 'deepseek', model: 'titler' } }, { inputTokens: 5, outputTokens: 2 }),
      title(5, { kind: 'provider', provider: SessionTitleProviderId('t'), model: { provider: 'deepseek', model: 'titler' } }),
    ])
    expect(rows.map(row => [row.seq, row.family === 'llm' ? row.kind : '', row.family === 'llm' ? row.model : ''])).toEqual([
      [1, 'compaction', 'chat'],
      [3, 'title', ''],
      [4, 'title', 'titler'],
    ])
    // A summary whose request reported no usage settles nothing.
    expect(flat([summary(1, null)])).toEqual([])
  })

  it('records the vendor requests a tool result reports, under the tool its call named', () => {
    const rows = flat([
      toolCall(1, 'a', 'web_search'),
      toolCall(2, 'b', 'web_fetch'),
      toolResult(3, 'a', { vendor: 'tavily', requests: 3 }),
      toolResult(5, 'b', { vendor: 'http', requests: 1 }),
      codeDispatch(6, false),
      codeDispatch(7, true),
    ])
    expect(rows.filter(row => row.family === 'vendor')).toEqual([
      { family: 'vendor', sessionId: SESSION, seq: 3, time: 3, turn: 1, step: 1, tool: 'web_search', vendor: 'tavily', requests: 3, ok: true, durationMs: 2, callId: 'a', ...PLAIN },
      { family: 'vendor', sessionId: SESSION, seq: 5, time: 5, turn: 1, step: 1, tool: 'web_fetch', vendor: 'http', requests: 1, ok: true, durationMs: 3, callId: 'b', ...PLAIN },
      { family: 'vendor', sessionId: SESSION, seq: 6, time: 6, turn: null, step: null, tool: 'web_fetch', vendor: 'firecrawl', requests: 1, ok: true, durationMs: null, callId: null, ...PLAIN },
      { family: 'vendor', sessionId: SESSION, seq: 7, time: 7, turn: null, step: null, tool: 'web_fetch', vendor: 'firecrawl', requests: 1, ok: false, durationMs: null, callId: null, ...PLAIN },
    ])
  })

  it('records nothing for a run_code sub-call that reports no usage', () => {
    expect(flat([codeDispatch(5, false), codeDispatch(6, false, null)])).toHaveLength(1)
  })

  it('resolves a tool name across passes and reports an unresolved call as an empty tool', () => {
    const fold = createUsageFold(header())
    fold.push(toolCall(1, 'a', 'web_search'))
    const resumed = createUsageFold(header(), fold.state())
    expect(resumed.push(toolResult(2, 'a', { vendor: 'tavily', requests: 1 })).filter(row => row.family === 'vendor'))
      .toMatchObject([{ tool: 'web_search' }])
    expect(resumed.push(toolResult(3, 'never-called', { vendor: 'x', requests: 1 })).filter(row => row.family === 'vendor'))
      .toMatchObject([{ tool: '' }])
    expect(resumed.state().openCalls).toEqual([])
  })

  it('settles nothing for the events a fork copied from its parent', () => {
    const events = [requestHeader(0, 'p', 'm'), message(1, 1, 1, { inputTokens: 1, outputTokens: 1 }), usageChunk(2, 1, 2, 5)]
    expect(flat(events, { seedLength: 2 })).toEqual([])
    expect(foldAll(events, { seedLength: 3 }, true).flat()).toEqual([])
  })
})

/** An `assistant/chunk` event at an explicit time. */
const chunkAt = (seq: number, time: number, chunk: StreamChunk, turn = 1, step = 1): SessionEvent =>
  ({ type: 'assistant/chunk', seq, time, data: { turn, step, chunk } })
const deltaAt = (seq: number, time: number, turn = 1, step = 1): SessionEvent =>
  chunkAt(seq, time, { type: 'text-delta', index: 0, text: 'token' }, turn, step)
const usageAt = (seq: number, time: number, inputTokens: number, outputTokens: number): SessionEvent =>
  chunkAt(seq, time, { type: 'usage', usage: { inputTokens, outputTokens } })
const finishAt = (seq: number, time: number, reason: FinishReason): SessionEvent => chunkAt(seq, time, { type: 'finish', reason })

function wireAt(seq: number, time: number, outcome: LlmWireAttemptOutcome, facts: Partial<LlmWireAttempt> = {}): SessionEvent {
  return {
    type: 'llm/wire-attempt',
    seq,
    time,
    data: {
      exchangeId: 'exchange',
      attempt: 1,
      api: 'openai-completions',
      provider: 'deepseek',
      model: 'chat',
      url: 'https://api.deepseek.com/chat/completions',
      method: 'POST',
      request: { bytes: 420, fingerprint: '00ff' },
      outcome,
      durationMs: 900,
      turn: 1,
      step: 1,
      requestHeaderSeq: 0,
      ...facts,
    },
  }
}

function messageAt(seq: number, time: number, usage?: { inputTokens: number; outputTokens: number }, interrupted = false): SessionEvent {
  return {
    type: 'assistant/message',
    seq,
    time,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'deepseek', model: 'chat' } }),
      ...usage === undefined ? {} : { usage },
      ...interrupted ? { interrupted: true } : {},
    },
  }
}

const stepEndAt = (seq: number, time: number): SessionEvent => ({ type: 'step/end', seq, time, data: { turn: 1, step: 1 } })

const RATE_LIMIT: LlmFailure = { message: 'slow down', code: 'RATE_LIMIT', status: 429 }

const retryAt = (seq: number, time: number): SessionEvent => ({
  type: 'llm/retry',
  seq,
  time,
  data: {
    retryId: RetryId('retry'),
    turn: 1,
    step: 1,
    provider: 'deepseek',
    mode: 'normal',
    policyKey: 'deepseek/chat',
    retry: 1,
    maxRetries: 2,
    delayMs: 500,
    failure: RATE_LIMIT,
  },
})

const ENDPOINT = 'https://api.deepseek.com'

/** An `attempt` row as `wireAt` mints it. */
const ATTEMPT_ROW = {
  family: 'attempt', sessionId: SESSION, turn: 1, step: 1, provider: 'deepseek', model: 'chat', api: 'openai-completions',
  endpoint: ENDPOINT, attempt: 1, requestBytes: 420,
  ...PLAIN,
}

/** A step row of turn 1 / step 1 on the route a `request/header` named, with no usage. */
const STEP_ROW = {
  family: 'llm', sessionId: SESSION, turn: 1, step: 1, kind: 'step',
  provider: 'deepseek', model: 'chat', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
  ...UNDETAILED,
  ...NO_PARAMS,
  ...PLAIN,
}

describe('usage request outcomes', () => {
  it('records each wire attempt at once and times the reply from the attempt that streamed it', () => {
    const rows = flat([
      stepStart(1, 1, 1),
      chunkAt(2, 1300, { type: 'block-start', index: 0, blockType: 'text' }),
      deltaAt(3, 1400),
      deltaAt(4, 1900),
      usageAt(5, 1950, 30, 5),
      finishAt(6, 1960, { kind: 'stop' }),
      wireAt(7, 2000, 'success', { response: { status: 200 } }),
      messageAt(8, 2005, { inputTokens: 30, outputTokens: 5 }),
    ])
    expect(rows).toEqual([
      { ...ATTEMPT_ROW, seq: 7, time: 2000, outcome: 'success', status: 200, code: '', durationMs: 900, retryAfterMs: null },
      {
        ...STEP_ROW, seq: 8, time: 2005, provider: 'deepseek', inputTokens: 30, outputTokens: 5,
        finish: 'stop', ttftMs: 300, decodeMs: 500, durationMs: 900, endpoint: ENDPOINT, attempts: 1,
      },
    ])
  })

  it('counts a retried request\'s attempts and retries and keeps the failed attempt as its own row', () => {
    const rows = flat([
      stepStart(1, 1, 1),
      wireAt(2, 2120, 'http-error', { durationMs: 120, response: { status: 429 }, failure: { ...RATE_LIMIT, providerRetryAfterMs: 1500 } }),
      finishAt(3, 2125, { kind: 'error', failure: RATE_LIMIT }),
      retryAt(4, 2130),
      deltaAt(5, 3000),
      deltaAt(6, 3400),
      usageAt(7, 3500, 40, 7),
      finishAt(8, 3510, { kind: 'stop' }),
      wireAt(9, 3600, 'success', { durationMs: 700, response: { status: 200 } }),
      messageAt(10, 3605, { inputTokens: 40, outputTokens: 7 }),
    ])
    expect(rows.map(row => row.family)).toEqual(['attempt', 'attempt', 'llm'])
    expect(rows[0]).toMatchObject({ seq: 2, outcome: 'http-error', status: 429, code: 'RATE_LIMIT', durationMs: 120, retryAfterMs: 1500 })
    expect(rows[2]).toMatchObject({ seq: 10, finish: 'stop', attempts: 2, retries: 1, ttftMs: 100, decodeMs: 400, durationMs: 700, code: '', status: null })
  })

  it('counts a model fallback as a retry of the same request', () => {
    const server = { message: 'down', code: 'SERVER', status: 503 }
    const rows = flat([
      stepStart(1, 1, 1),
      wireAt(2, 100, 'http-error', { failure: server }),
      finishAt(3, 105, { kind: 'error', failure: server }),
      {
        type: 'model/fallback',
        seq: 4,
        time: 110,
        data: { turn: 1, step: 1, route: 'main', from: { provider: 'deepseek', model: 'chat' }, to: { provider: 'openai', model: 'gpt' }, failure: server },
      },
      messageAt(5, 500, { inputTokens: 12, outputTokens: 3 }),
    ])
    expect(rows.at(-1)).toMatchObject({ seq: 5, attempts: 1, retries: 1, finish: '' })
    // A retry record outside the open step counts for nothing.
    expect(flat([retryAt(1, 100)])).toEqual([])
  })

  it('settles a request that got no message as a failed row at its step end, on the route its header named', () => {
    const server = { message: 'boom', code: 'SERVER', status: 500 }
    const events = [
      requestHeader(0, 'deepseek', 'reasoner'),
      stepStart(1, 1, 1),
      wireAt(2, 1500, 'http-error', { durationMs: 80, response: { status: 500 }, failure: server }),
      finishAt(3, 1505, { kind: 'error', failure: server }),
    ]
    const failed = { ...STEP_ROW, model: 'reasoner', finish: 'error', code: 'SERVER', status: 500, endpoint: ENDPOINT, attempts: 1 }
    expect(flat([...events, stepEndAt(4, 1510)]).slice(1)).toEqual([{ ...failed, seq: 4, time: 1510 }])
    // A settled log whose step never closed settles the request where its last evidence landed.
    expect(foldAll(events, {}, true).flat().slice(1)).toEqual([{ ...failed, seq: 3, time: 1505 }])
  })

  it('derives the finish of an attempt from its wire outcome when no finish chunk landed', () => {
    expect(flat([stepStart(1, 1, 1), wireAt(2, 100, 'success', { durationMs: 40 }), messageAt(3, 105)]).at(-1)).toMatchObject({ finish: 'stop' })
    expect(flat([stepStart(1, 1, 1), wireAt(2, 100, 'aborted', { failure: { message: 'cancelled', code: 'ABORTED' } }), messageAt(3, 105)]).at(-1))
      .toMatchObject({ finish: 'aborted', code: 'ABORTED', inputTokens: 0 })
    const refused = { message: 'refused', code: 'TRANSPORT' }
    expect(flat([stepStart(1, 1, 1), wireAt(2, 100, 'transport-error', { failure: refused }), stepEndAt(3, 101)]).at(-1))
      .toMatchObject({ finish: 'error', code: 'TRANSPORT', status: null })
  })

  it('opens the next attempt of a step at the chunk that follows a closed attempt', () => {
    const rows = flat([
      requestHeader(0, 'deepseek', 'chat'),
      stepStart(1, 1, 1),
      wireAt(2, 100, 'http-error', { failure: { message: 'stale file', code: 'SERVER', status: 400 } }),
      deltaAt(3, 600),
      usageAt(4, 700, 8, 2),
      finishAt(5, 710, { kind: 'stop' }),
      wireAt(6, 720, 'success', { attempt: 2, durationMs: 200 }),
      messageAt(7, 725, { inputTokens: 8, outputTokens: 2 }),
    ])
    expect(rows.filter(row => row.family === 'attempt').map(row => row.family === 'attempt' ? row.attempt : 0)).toEqual([1, 2])
    expect(rows.at(-1)).toMatchObject({ attempts: 2, retries: 0, finish: 'stop', ttftMs: 80, durationMs: 200, code: '', status: null })
  })

  it('records a message that reports no usage as a zero-token row', () => {
    expect(flat([message(1, 1, 1)])).toEqual([{ ...STEP_ROW, seq: 1, time: 1 }])
    expect(flat([stepStart(1, 1, 1), message(2, 1, 1)]).at(-1)).toMatchObject({ seq: 2, inputTokens: 0, finish: '', attempts: 0 })
    // A finish chunk outside any step details no attempt.
    expect(flat([finishAt(1, 100, { kind: 'stop' })])).toEqual([])
    // An interrupted message is the only evidence of a cancellation an adapter that reports no wire attempt leaves.
    expect(flat([stepStart(1, 1, 1), deltaAt(2, 100), messageAt(3, 105, undefined, true)]).at(-1)).toMatchObject({ finish: 'aborted', inputTokens: 0 })
  })

  it('times a reply only where the log places its deltas after the attempt\'s dispatch', () => {
    // The first delta predates the dispatch the report implies, so no first-token time is trustworthy.
    expect(flat([stepStart(1, 1, 1), deltaAt(2, 1400), deltaAt(3, 1800), wireAt(4, 2000, 'success', { durationMs: 500 }), messageAt(5, 2005)]).at(-1))
      .toMatchObject({ ttftMs: null, decodeMs: 400, durationMs: 500 })
    expect(flat([stepStart(1, 1, 1), wireAt(2, 2000, 'success'), messageAt(3, 2005)]).at(-1))
      .toMatchObject({ ttftMs: null, decodeMs: null, durationMs: 900 })
  })

  it('states no endpoint for a wire URL that names none', () => {
    const rows = flat([wireAt(1, 100, 'success', { url: 'not a url' }), wireAt(2, 200, 'success', { url: 'mailto:ops@example.com' })])
    expect(rows.map(row => row.family === 'attempt' ? row.endpoint : '')).toEqual(['', ''])
  })

  it('keeps a failed attempt\'s usage chunk as its own row with that attempt\'s facts', () => {
    const closed = { message: 'closed', code: 'STREAM_CLOSED' }
    const rows = flat([
      requestHeader(0, 'deepseek', 'chat'),
      stepStart(1, 1, 1),
      deltaAt(2, 1200),
      usageAt(3, 1250, 11, 1),
      wireAt(4, 1300, 'stream-error', { durationMs: 400, response: { status: 200 }, failure: closed }),
      finishAt(5, 1305, { kind: 'error', failure: closed }),
      retryAt(6, 1310),
      deltaAt(7, 2000),
      usageAt(8, 2100, 15, 2),
      wireAt(9, 2200, 'success', { durationMs: 500 }),
      messageAt(10, 2205),
    ])
    expect(rows.filter(row => row.family === 'llm')).toEqual([
      { ...STEP_ROW, seq: 3, time: 1250, inputTokens: 11, outputTokens: 1, finish: 'error', code: 'STREAM_CLOSED', status: 200, endpoint: ENDPOINT, attempts: 1, retries: 1 },
      // One delta streamed the whole retry, so its decode span is zero.
      { ...STEP_ROW, seq: 8, time: 2100, inputTokens: 15, outputTokens: 2, finish: 'stop', ttftMs: 300, decodeMs: 0, durationMs: 500, endpoint: ENDPOINT, attempts: 2, retries: 1 },
    ])
  })

  it('settles nothing for a step that never reached its request, and one row for a request a settled log ends on', () => {
    expect(flat([stepStart(1, 1, 1), stepEnd(2, 1, 1)])).toEqual([])
    const route = [requestHeader(0, 'deepseek', 'chat'), stepStart(1, 1, 1)]
    expect(foldAll([...route, deltaAt(2, 1400), deltaAt(3, 1800)], {}, true).flat())
      .toEqual([{ ...STEP_ROW, seq: 3, time: 1800 }])
    // The open step's usage chunk is its request's row; the step adds no second one.
    expect(foldAll([...route, usageAt(2, 1500, 9, 1)], {}, true).flat())
      .toEqual([{ ...STEP_ROW, seq: 2, time: 1500, inputTokens: 9, outputTokens: 1 }])
    expect(foldAll([...route, messageAt(2, 1500)], {}, true).flat()).toEqual([{ ...STEP_ROW, seq: 2, time: 1500 }])
    expect(foldAll([stepStart(1, 1, 1), deltaAt(2, 1400)], {}, false).flat()).toEqual([])
  })

  it('carries a chunk of the open step\'s latest attempt across passes with the facts the next pass records', () => {
    const fold = createUsageFold(header())
    fold.push(requestHeader(0, 'deepseek', 'chat'))
    fold.push(stepStart(1, 1, 1))
    fold.push(deltaAt(2, 1400))
    fold.push(usageAt(3, 1500, 9, 1))
    expect(fold.state().pendingChunk).toMatchObject({ seq: 3, latest: true })
    const resumed = createUsageFold(header(), fold.state())
    resumed.push(finishAt(4, 1510, { kind: 'stop' }))
    resumed.push(wireAt(5, 2000, 'success', { durationMs: 1000 }))
    expect(resumed.push(messageAt(6, 2005))).toEqual([{
      ...STEP_ROW, seq: 3, time: 1500, inputTokens: 9, outputTokens: 1, finish: 'stop', ttftMs: 400, decodeMs: 0, durationMs: 1000, endpoint: ENDPOINT, attempts: 1,
    }])

    // A chunk of an attempt the step already left keeps that attempt's facts.
    const left = createUsageFold(header())
    left.push(requestHeader(0, 'deepseek', 'chat'))
    left.push(stepStart(1, 1, 1))
    left.push(usageAt(2, 1500, 9, 1))
    left.push(wireAt(3, 1600, 'stream-error', { failure: { message: 'closed', code: 'STREAM_CLOSED' } }))
    left.push(retryAt(4, 1700))
    expect(left.state().pendingChunk).toMatchObject({ seq: 2, latest: false })
    const later = createUsageFold(header(), left.state())
    later.push(deltaAt(5, 2000))
    later.push(wireAt(6, 2100, 'success', { durationMs: 150 }))
    expect(later.push(stepEndAt(7, 2200))).toMatchObject([{ seq: 2, finish: 'error', code: 'STREAM_CLOSED', ttftMs: null }])
  })

  it('carries an open step\'s request facts across passes without sharing them', () => {
    const fold = createUsageFold(header())
    fold.push(stepStart(1, 1, 1))
    fold.push(wireAt(2, 100, 'success', { durationMs: 40 }))
    const state = fold.state()
    expect(state.step).toMatchObject({ turn: 1, step: 1, requested: true, settled: false, attempts: 1, lastSeq: 2, lastTime: 100 })
    const resumed = createUsageFold(header(), state)
    expect(resumed.push(messageAt(3, 105, { inputTokens: 3, outputTokens: 1 }))).toMatchObject([{ seq: 3, attempts: 1, retries: 0, durationMs: 40, finish: 'stop' }])
    expect(resumed.state().step).toMatchObject({ settled: true })
    expect(state.step).toMatchObject({ settled: false })
    expect(resumed.push(stepEndAt(4, 110))).toEqual([])
    expect(resumed.state().step).toBeNull()
  })

  it('records both boundaries of every turn, with the end reason and the start → end span', () => {
    const rows = flat([turnStart(1, 1), turnEnd(2, 1)])
    expect(rows).toEqual([
      { family: 'turn', sessionId: SESSION, seq: 1, time: 1, turn: 1, step: null, kind: 'start', finish: '', durationMs: null, ...PLAIN },
      { family: 'turn', sessionId: SESSION, seq: 2, time: 2, turn: 1, step: null, kind: 'end', finish: 'completed', durationMs: 1, ...PLAIN },
    ])
    // A turn the log opens but never closes states no end row; a later pass closes it with the span.
    const fold = createUsageFold(header())
    fold.push(turnStart(1, 1))
    expect(fold.finish(true)).toEqual([])
    const resumed = createUsageFold(header(), fold.state())
    expect(resumed.push(turnEnd(2, 1))).toMatchObject([{ family: 'turn', kind: 'end', durationMs: 1 }])
    // An end whose start the indexed log does not hold states the reason without a span.
    expect(flat([turnEnd(1, 1)])).toEqual([{
      family: 'turn', sessionId: SESSION, seq: 1, time: 1, turn: 1, step: null, kind: 'end', finish: 'completed', durationMs: null, ...PLAIN,
    }])
    expect(flat([turnStart(1, 1), {
      type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
    }])).toMatchObject([{ family: 'turn', kind: 'start' }, { family: 'turn', kind: 'end', finish: 'aborted' }])
  })

  it('records every tool call once its result lands, whatever tool it named', () => {
    const rows = flat([
      toolCall(1, 'a', 'web_search'),
      toolResult(3, 'a', { vendor: 'tavily', requests: 2 }),
      toolCall(4, 'b', 'shell'),
      toolResult(6, 'b', undefined, true),
      toolResult(7, 'never-called'),
      codeDispatch(8, false),
    ])
    expect(rows).toEqual([
      { family: 'tool', sessionId: SESSION, seq: 3, time: 3, turn: 1, step: 1, tool: 'web_search', callId: 'a', ok: true, durationMs: 2, ...PLAIN },
      { family: 'vendor', sessionId: SESSION, seq: 3, time: 3, turn: 1, step: 1, tool: 'web_search', vendor: 'tavily', requests: 2, ok: true, durationMs: 2, callId: 'a', ...PLAIN },
      { family: 'tool', sessionId: SESSION, seq: 6, time: 6, turn: 1, step: 1, tool: 'shell', callId: 'b', ok: false, durationMs: 2, ...PLAIN },
      { family: 'tool', sessionId: SESSION, seq: 7, time: 7, turn: 1, step: 1, tool: '', callId: 'never-called', ok: true, durationMs: null, ...PLAIN },
      { family: 'vendor', sessionId: SESSION, seq: 8, time: 8, turn: null, step: null, tool: 'web_fetch', vendor: 'firecrawl', requests: 1, ok: true, durationMs: null, callId: null, ...PLAIN },
    ])
  })

  it('carries the session header\'s lineage and the request header\'s parameters onto every row', () => {
    const extra = { parentSession: SessionId('parent'), origin: 'subagent' as const, delegationDepth: 2, agentProfile: 'scout' }
    const rows = flat(
      [
        requestHeader(0, 'deepseek', 'chat', { maxTokens: 4096, temperature: 0.7, stop: ['END'], reasoningEffort: ReasoningEffortId('high') }),
        stepStart(1, 1, 1),
        deltaAt(2, 1400),
        usageAt(3, 1500, 9, 1),
        wireAt(4, 1600, 'success', { durationMs: 100, response: { status: 200 } }),
        messageAt(5, 2000, { inputTokens: 9, outputTokens: 1 }),
        toolCall(6, 'a', 'web_search'),
        toolResult(7, 'a'),
      ],
      extra,
    )
    const expected = { parentSessionId: 'parent', origin: 'subagent', delegationDepth: 2, agentProfile: 'scout' }
    expect(rows.map(row => row.family)).toEqual(['attempt', 'llm', 'tool'])
    expect(rows[0]).toMatchObject({ family: 'attempt', ...expected })
    expect(rows[1]).toMatchObject({
      family: 'llm', params: { maxTokens: 4096, temperature: 0.7, stopSequences: ['END'], reasoningEffort: ReasoningEffortId('high') }, ...expected,
    })
    expect(rows[2]).toMatchObject({ family: 'tool', ...expected })
    // A row settled before any request header names no parameters.
    expect(flat([message(1, 1, 1, { inputTokens: 1, outputTokens: 1 })])[0]).toMatchObject({ params: null })
    // A header that names only some parameters states null for the rest.
    expect(flat([requestHeader(0, 'p', 'm', { temperature: 0.5 }), message(1, 1, 1, { inputTokens: 1, outputTokens: 1 })])[0])
      .toMatchObject({ params: { maxTokens: null, temperature: 0.5, stopSequences: null, reasoningEffort: null } })
    expect(flat([requestHeader(0, 'p', 'm', { maxTokens: 4096 }), message(1, 1, 1, { inputTokens: 1, outputTokens: 1 })])[0])
      .toMatchObject({ params: { maxTokens: 4096, temperature: null, stopSequences: null, reasoningEffort: null } })
    // The lineage rides the fold state, so a later pass stamps it too.
    const fold = createUsageFold(header(extra))
    fold.push(turnStart(1, 1))
    const resumed = createUsageFold(header(extra), fold.state())
    expect(resumed.push(turnEnd(2, 1)))
      .toMatchObject([{ family: 'turn', parentSessionId: 'parent', origin: 'subagent', delegationDepth: 2, agentProfile: 'scout' }])
  })
})

describe('usage request normalization', () => {
  it('defaults a read and validates its cursor, page size, and session scope', () => {
    expect(normalizeUsageReadRequest({})).toEqual({
      after: undefined, limit: SESSION_QUERY_USAGE_DEFAULT_LIMIT, family: undefined, sessionIds: undefined,
    })
    const cursor = encodeUsageCursor({ epoch: 'ledger', id: 41 })
    expect(normalizeUsageReadRequest({ after: cursor, family: 'vendor', sessionIds: [SESSION, SESSION] }))
      .toEqual({ after: { epoch: 'ledger', id: 41 }, limit: SESSION_QUERY_USAGE_DEFAULT_LIMIT, family: 'vendor', sessionIds: [SESSION] })
    expect(() => normalizeUsageReadRequest({ limit: SESSION_QUERY_USAGE_MAX_LIMIT + 1 })).toThrow(expectCode('SESSION_QUERY_INVALID_LIMIT'))
    expect(() => normalizeUsageReadRequest({ limit: 0 })).toThrow(expectCode('SESSION_QUERY_INVALID_LIMIT'))
    expect(() => normalizeUsageReadRequest({ after: SessionUsageCursor('bm90IGEgY3Vyc29y') })).toThrow(expectCode('SESSION_QUERY_INVALID_CURSOR'))
    for (const decoded of ['{"version":1}', 'null', '7', '{"version":2,"epoch":"e","id":1}', '{"version":1,"epoch":"e","id":"x"}', '{"version":1,"epoch":"e","id":-1}']) {
      expect(() => normalizeUsageReadRequest({ after: SessionUsageCursor(Buffer.from(decoded).toString('base64url')) }))
        .toThrow(expectCode('SESSION_QUERY_INVALID_CURSOR'))
    }
    expect(() => normalizeUsageReadRequest({ sessionIds: [SessionId('')] })).toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    const tooMany = Array.from({ length: 501 }, (_, index) => SessionId(`s${index}`))
    expect(() => normalizeUsageReadRequest({ sessionIds: tooMany })).toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
  })

  it('round-trips a cursor position', () => {
    expect(decodeUsageCursor(encodeUsageCursor({ epoch: 'e', id: 7 }))).toEqual({ epoch: 'e', id: 7 })
  })

  it('validates a summary family, bounds, bucket, and group keys per family', () => {
    expect(normalizeUsageSummaryRequest({ family: 'llm', from: 5, bucket: 'hour', by: ['model', 'bucket', 'model'] }))
      .toEqual({ family: 'llm', from: 5, to: undefined, bucket: 'hour', by: ['model', 'bucket'], stats: [], sessionIds: undefined })
    expect(normalizeUsageSummaryRequest({ family: 'vendor', by: ['tool', 'vendor', 'ok'] })).toMatchObject({ by: ['tool', 'vendor', 'ok'] })
    const invalid = expectCode('SESSION_QUERY_INVALID_FILTER')
    expect(() => normalizeUsageSummaryRequest({ family: 'other' as 'llm' })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', from: 10, to: 9 })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', to: -1 })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', to: 1.5 })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', bucket: 'week' as 'hour' })).toThrow(invalid)
    expect(normalizeUsageSummaryRequest({
      family: 'attempt', bucket: 'minute', by: ['outcome', 'code', 'code'], stats: ['durationMs', 'durationMs'],
    })).toEqual({
      family: 'attempt', from: undefined, to: undefined, bucket: 'minute', by: ['outcome', 'code'], stats: ['durationMs'], sessionIds: undefined,
    })
    expect(normalizeUsageSummaryRequest({ family: 'llm', stats: ['ttftMs', 'tokensPerSecond'] })).toMatchObject({ stats: ['ttftMs', 'tokensPerSecond'] })
    expect(() => normalizeUsageSummaryRequest({ family: 'attempt', by: ['tool'] })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', stats: ['tool' as 'ttftMs'] })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'vendor', stats: ['ttftMs'] })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', by: ['tool'] })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'vendor', by: ['model'] })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', by: ['bucket'] })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'turn', by: ['model'] })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'tool', by: ['vendor'] })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'tool', stats: ['tokensPerSecond'] })).toThrow(invalid)
    expect(normalizeUsageSummaryRequest({ family: 'turn', by: ['kind', 'finish'] })).toMatchObject({ by: ['kind', 'finish'] })
    expect(normalizeUsageSummaryRequest({ family: 'tool', by: ['tool', 'ok'] })).toMatchObject({ by: ['tool', 'ok'] })
  })

  it('answers a cumulative summary request and refuses fields beside its marker', () => {
    expect(normalizeUsageSummaryRequest({ cumulative: true })).toEqual({ cumulative: true })
    const invalid = expectCode('SESSION_QUERY_INVALID_FILTER')
    expect(() => normalizeUsageSummaryRequest({ cumulative: false as true })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ cumulative: true, family: 'llm' })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ cumulative: true, from: 5 })).toThrow(invalid)
  })

  it('fails both reads on a provider that keeps no ledger', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(TestSessionQueryEngine)
    await expect(ctx.sessionQuery.readUsage({})).rejects.toThrow(expectCode('SESSION_QUERY_USAGE_UNAVAILABLE'))
    await expect(ctx.sessionQuery.summarizeUsage({ family: 'llm' })).rejects.toThrow(expectCode('SESSION_QUERY_USAGE_UNAVAILABLE'))
  })
})

function expectCode(code: SessionQueryError['code']): Error {
  return expect.objectContaining({ code }) as Error
}
