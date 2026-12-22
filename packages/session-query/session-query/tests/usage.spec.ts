import { describe, expect, it } from 'vitest'
import { CallId, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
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

function requestHeader(seq: number, provider: string, model: string): SessionEvent {
  return {
    type: 'request/header',
    seq,
    time: seq,
    data: { header: { config: { provider, model } }, reason: 'initial' },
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

function summary(seq: number): SessionEvent {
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
      usage: { inputTokens: 100, outputTokens: 40 },
    },
  }
}

function foldAll(events: readonly SessionEvent[], extra: Partial<SessionHeader> = {}, final = false): ReturnType<ReturnType<typeof createUsageFold>['push']>[] {
  const fold = createUsageFold(header(extra))
  return [...events.map(event => fold.push(event)), fold.finish(final)]
}

const flat = (events: readonly SessionEvent[], extra: Partial<SessionHeader> = {}): ReturnType<ReturnType<typeof createUsageFold>['push']>[number][] =>
  foldAll(events, extra).flat()

describe('usage fold', () => {
  it('records one step row for an assistant message that reports usage, with absent buckets at zero', () => {
    const rows = flat([requestHeader(0, 'deepseek', 'chat'), message(1, 1, 1, { inputTokens: 10, outputTokens: 4, reasoningTokens: 2 })])
    expect(rows).toEqual([{
      family: 'llm', sessionId: SESSION, seq: 1, time: 1, turn: 1, step: 1, kind: 'step',
      provider: 'deepseek', model: 'chat', inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 2,
    }])
  })

  it('settles a usage chunk as its own row when the step message reports no usage, on the route the request header named', () => {
    const rows = flat([requestHeader(0, 'deepseek', 'reasoner'), usageChunk(1, 1, 1, 7), message(2, 1, 1)])
    expect(rows).toEqual([{
      family: 'llm', sessionId: SESSION, seq: 1, time: 1, turn: 1, step: 1, kind: 'step',
      provider: 'deepseek', model: 'reasoner', inputTokens: 7, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 0, reasoningTokens: 0,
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
      const rows = flat([usageChunk(1, 1, 1, 9), closer])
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
    expect(rows).toEqual([
      { family: 'vendor', sessionId: SESSION, seq: 3, time: 3, turn: 1, step: 1, tool: 'web_search', vendor: 'tavily', requests: 3, ok: true },
      { family: 'vendor', sessionId: SESSION, seq: 5, time: 5, turn: 1, step: 1, tool: 'web_fetch', vendor: 'http', requests: 1, ok: true },
      { family: 'vendor', sessionId: SESSION, seq: 6, time: 6, turn: null, step: null, tool: 'web_fetch', vendor: 'firecrawl', requests: 1, ok: true },
      { family: 'vendor', sessionId: SESSION, seq: 7, time: 7, turn: null, step: null, tool: 'web_fetch', vendor: 'firecrawl', requests: 1, ok: false },
    ])
  })

  it('records nothing for a run_code sub-call that reports no usage', () => {
    expect(flat([codeDispatch(5, false), codeDispatch(6, false, null)])).toHaveLength(1)
  })

  it('resolves a tool name across passes and reports an unresolved call as an empty tool', () => {
    const fold = createUsageFold(header())
    fold.push(toolCall(1, 'a', 'web_search'))
    const resumed = createUsageFold(header(), fold.state())
    expect(resumed.push(toolResult(2, 'a', { vendor: 'tavily', requests: 1 }))).toMatchObject([{ tool: 'web_search' }])
    expect(resumed.push(toolResult(3, 'never-called', { vendor: 'x', requests: 1 }))).toMatchObject([{ tool: '' }])
    expect(resumed.state().openCalls).toEqual([])
  })

  it('settles nothing for the events a fork copied from its parent', () => {
    const events = [requestHeader(0, 'p', 'm'), message(1, 1, 1, { inputTokens: 1, outputTokens: 1 }), usageChunk(2, 1, 2, 5)]
    expect(flat(events, { seedLength: 2 })).toEqual([])
    expect(foldAll(events, { seedLength: 3 }, true).flat()).toEqual([])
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
      .toEqual({ family: 'llm', from: 5, to: undefined, bucket: 'hour', by: ['model', 'bucket'], sessionIds: undefined })
    expect(normalizeUsageSummaryRequest({ family: 'vendor', by: ['tool', 'vendor', 'ok'] }).by).toEqual(['tool', 'vendor', 'ok'])
    const invalid = expectCode('SESSION_QUERY_INVALID_FILTER')
    expect(() => normalizeUsageSummaryRequest({ family: 'other' as 'llm' })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', from: 10, to: 9 })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', to: -1 })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', to: 1.5 })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', bucket: 'week' as 'hour' })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', by: ['tool'] })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'vendor', by: ['model'] })).toThrow(invalid)
    expect(() => normalizeUsageSummaryRequest({ family: 'llm', by: ['bucket'] })).toThrow(invalid)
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
