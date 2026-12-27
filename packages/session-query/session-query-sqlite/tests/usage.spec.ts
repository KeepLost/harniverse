import { Context, type Fiber } from '@deepseek-ai/cordis'
import { CallId, createAssistantMessage, createToolResultMessage, createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { FinishReason, LlmWireAttempt, LlmWireAttemptOutcome } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionEventMap, SessionHeader, SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import SessionPersistence, { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title'
import {
  SESSION_QUERY_USAGE_STATS_MAX_ROWS,
  SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS,
  encodeUsageCursor,
  type SessionQueryErrorCode,
  type SessionUsageCumulativeSnapshot,
  type SessionUsageSummary,
  type SessionUsageSummaryPage,
  type SessionUsageSummaryRequest,
  type UsageHistogram,
} from '@deepseek-ai/dsh-session-query'
import SqliteSessionQueryEngine, {
  SESSION_QUERY_SQLITE_SCHEMA_VERSION,
} from '@deepseek-ai/dsh-session-query-sqlite'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const BASE_TIME = Date.UTC(2026, 11, 22, 13, 30)
const HOUR = 3_600_000
const T0 = { inputTokens: 10, outputTokens: 4 }
const T1 = { inputTokens: 100, outputTokens: 40, cacheReadTokens: 7 }

/** The lineage fields of a row under the default header: an ordinary session. */
const PLAIN = { parentSessionId: null, origin: null, delegationDepth: null, agentProfile: null }

/** The request params of a row whose `request/header` named none. */
const NO_PARAMS = { params: null }

/** Narrow a summary page to its grouped form; these tests request the cumulative snapshot only where they say so. */
function grouped(page: SessionUsageSummaryPage): SessionUsageSummary & { pendingSessions: number } {
  if (!('family' in page)) throw new Error('expected a grouped summary page')
  return page
}

/** Narrow a summary page to the cumulative snapshot. */
function cumulative(page: SessionUsageSummaryPage): SessionUsageCumulativeSnapshot {
  if (!('counters' in page)) throw new Error('expected the cumulative snapshot')
  return page
}

/** The outcome fields of an `llm` row whose log detailed no wire attempt. */
const UNDETAILED = { finish: '', attempts: 0, retries: 0, ttftMs: null, decodeMs: null, durationMs: null, code: '', status: null, endpoint: '' }
const ENDPOINT = 'https://api.deepseek.com'

/** A hand-built, replay-valid session log; each event lands one second after the previous one. */
class Log {
  readonly events: SessionEvent[] = []

  private add<T extends keyof SessionEventMap>(type: T, data: SessionEventMap[T], surfaceOp?: 'append'): void {
    this.events.push({
      type,
      seq: this.events.length,
      time: BASE_TIME + this.events.length * 1000,
      data,
      ...surfaceOp === undefined ? {} : { surfaceOp },
    } as SessionEvent)
  }

  /** One settled model request, optionally with the request parameters its header named. */
  request(
    provider: string,
    model: string,
    params: { maxTokens?: number; temperature?: number; stop?: string[]; reasoningEffort?: ReasoningEffortId } = {},
  ): this {
    this.add('request/header', { header: { config: { provider, model, ...params } }, reason: 'initial' })
    return this
  }

  user(text: string): this {
    this.add('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), 'append')
    return this
  }

  turn(turn: number): this {
    this.add('turn/start', { turn })
    return this
  }

  endTurn(turn: number): this {
    this.add('turn/end', { turn, reason: { kind: 'completed' } })
    return this
  }

  /** One settled model request. */
  step(
    turn: number,
    step: number,
    provider: string,
    model: string,
    tokens: { inputTokens: number; outputTokens: number; cacheReadTokens?: number },
  ): this {
    this.add('step/start', { turn, step })
    this.add('assistant/chunk', { turn, step, chunk: { type: 'usage', usage: tokens } })
    this.add('assistant/message', {
      turn,
      step,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider, model } }),
      usage: tokens,
    }, 'append')
    this.add('step/end', { turn, step })
    return this
  }

  /** A model request still streaming: its usage chunk landed, its message has not. */
  openStep(turn: number, step: number, tokens: { inputTokens: number; outputTokens: number }): this {
    this.add('step/start', { turn, step })
    this.add('assistant/chunk', { turn, step, chunk: { type: 'usage', usage: tokens } })
    return this
  }

  /** One provider-wire attempt of a step, as its adapter reported it. */
  wire(turn: number, step: number, outcome: LlmWireAttemptOutcome, facts: Partial<LlmWireAttempt> = {}): this {
    this.add('llm/wire-attempt', {
      exchangeId: `exchange-${this.events.length}`,
      attempt: 1,
      api: 'openai-completions',
      provider: 'deepseek',
      model: 'chat',
      url: `${ENDPOINT}/chat/completions`,
      method: 'POST',
      request: { bytes: 420, fingerprint: '00ff' },
      outcome,
      durationMs: 900,
      turn,
      step,
      requestHeaderSeq: 0,
      ...facts,
    })
    return this
  }

  delta(turn: number, step: number): this {
    this.add('assistant/chunk', { turn, step, chunk: { type: 'text-delta', index: 0, text: 'token' } })
    return this
  }

  finish(turn: number, step: number, reason: FinishReason): this {
    this.add('assistant/chunk', { turn, step, chunk: { type: 'finish', reason } })
    return this
  }

  /**
   * One settled step whose adapter reported its attempt: two deltas land 1000
   * and 2000 ms after the step opened, and the wire report closes the attempt
   * 5000 ms after it, having taken `durationMs` — so the first token arrives
   * `durationMs` − 4000 after the dispatch.
   */
  reportedStep(
    turn: number,
    step: number,
    model: string,
    tokens: { inputTokens: number; outputTokens: number },
    durationMs: number,
  ): this {
    this.add('step/start', { turn, step })
    this.delta(turn, step)
    this.delta(turn, step)
    this.add('assistant/chunk', { turn, step, chunk: { type: 'usage', usage: tokens } })
    this.finish(turn, step, { kind: 'stop' })
    this.wire(turn, step, 'success', { model, durationMs, response: { status: 200 } })
    this.add('assistant/message', {
      turn,
      step,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'deepseek', model } }),
      usage: tokens,
    }, 'append')
    this.add('step/end', { turn, step })
    return this
  }

  /**
   * One step whose only attempt failed on the wire and never got a message.
   * A failure without a status never got a response: it failed in transport.
   */
  failedStep(turn: number, step: number, failure: { message: string; code: string; status?: number } = { message: 'boom', code: 'SERVER', status: 500 }): this {
    const outcome = failure.status === undefined ? 'transport-error' : 'http-error'
    this.add('step/start', { turn, step })
    this.wire(turn, step, outcome, {
      durationMs: 100,
      failure,
      ...failure.status === undefined ? {} : { response: { status: failure.status } },
    })
    this.finish(turn, step, { kind: 'error', failure })
    this.add('step/end', { turn, step })
    return this
  }

  /** A step that opened and has not closed. */
  open(turn: number, step: number): this {
    this.add('step/start', { turn, step })
    return this
  }

  /** A step whose request is streaming: it opened and one delta landed. */
  openStream(turn: number, step: number): this {
    return this.open(turn, step).delta(turn, step)
  }

  /** A title request one auxiliary model wrote. */
  title(model: string): this {
    this.add('session/title', {
      title: `title ${this.events.length}`,
      messageSeqs: [],
      source: { kind: 'provider', provider: SessionTitleProviderId('test'), model: { provider: 'deepseek', model } },
      usage: T0,
    })
    return this
  }

  /** One settled tool call; `isError` makes the result a failure. */
  tool(turn: number, step: number, callId: string, name: string, report?: { vendor: string; requests: number }, isError = false): this {
    this.add('tool/call', { turn, step, callId: CallId(callId), name, arguments: '{}' })
    this.add('tool/result', {
      turn,
      step,
      message: createToolResultMessage({ callId: CallId(callId), content: [{ type: 'text', text: 'done' }], isError }),
      ...report === undefined ? {} : { usage: report },
    }, 'append')
    return this
  }

  codeDispatch(name: string, report: { vendor: string; requests: number }, isError = false, sub = 1): this {
    const ids = { rootCallId: CallId('run'), parentCallId: CallId('run'), subCallId: CallId(`run:code:${sub}`) }
    this.add('tool/code-dispatch-start', { ...ids, name, arguments: '{}' })
    this.add('tool/code-dispatch', { ...ids, name, arguments: '{}', isError, content: [], usage: report })
    return this
  }
}

function header(id: string, extra: Partial<SessionHeader> = {}): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: SessionId(id), createdAt: BASE_TIME, ...extra }
}

function expectCode(code: SessionQueryErrorCode): Error {
  return expect.objectContaining({ code }) as Error
}

function ids(rows: readonly { sessionId: SessionIdType; seq: number }[]): string[] {
  return rows.map(row => `${row.sessionId}#${row.seq}`)
}

class MemoryPersistence extends SessionPersistence {
  override readonly supportsRawArtifacts = false
  static entries = new Map<SessionIdType, { meta: SessionHeader; events: SessionEvent[] }>()
  private static revisions = new Map<SessionIdType, number>()
  private static clock = 0

  locate(): undefined {
    return undefined
  }

  async create(meta: SessionHeader): Promise<void> {
    MemoryPersistence.entries.set(meta.id, { meta, events: [] })
    MemoryPersistence.touch(meta.id)
  }

  async append(id: SessionIdType, events: readonly SessionEvent[]): Promise<void> {
    const entry = MemoryPersistence.entries.get(id)
    if (entry === undefined) throw new Error(`missing test session "${id}"`)
    entry.events.push(...structuredClone(events))
    MemoryPersistence.touch(id)
  }

  async delete(id: SessionIdType): Promise<boolean> {
    MemoryPersistence.revisions.delete(id)
    return MemoryPersistence.entries.delete(id)
  }

  /** Rewrite a stored log the way a crash repair truncates one: new content, new revision. */
  static replace(id: SessionIdType, events: SessionEvent[]): void {
    MemoryPersistence.entries.set(id, { meta: MemoryPersistence.entries.get(id)!.meta, events })
    MemoryPersistence.touch(id)
  }

  /** A stored log's revision changes only when its content changes. */
  private static touch(id: SessionIdType): void {
    MemoryPersistence.revisions.set(id, ++MemoryPersistence.clock)
  }

  async load(id: SessionIdType): Promise<{ meta: SessionHeader; events: SessionEvent[] }> {
    return this.inspect(id)
  }

  async inspect(id: SessionIdType): Promise<{ meta: SessionHeader; events: SessionEvent[] }> {
    const entry = MemoryPersistence.entries.get(id)
    if (entry === undefined) throw new Error(`missing test session "${id}"`)
    return structuredClone(entry)
  }

  async readFrom(id: SessionIdType, fromSeq: number): Promise<{ meta: SessionHeader; events: SessionEvent[] }> {
    const whole = await this.inspect(id)
    return { meta: whole.meta, events: whole.events.filter(event => event.seq >= fromSeq) }
  }

  async list(): Promise<SessionHeader[]> {
    return [...MemoryPersistence.entries.values()].map(entry => structuredClone(entry.meta))
  }

  async listSnapshots(): Promise<Array<{ header: SessionHeader; revision: SessionPersistenceRevision }>> {
    return [...MemoryPersistence.entries.values()].map(entry => ({
      header: structuredClone(entry.meta),
      revision: SessionPersistenceRevision(`mem:${MemoryPersistence.revisions.get(entry.meta.id) ?? 0}`),
    }))
  }
}

async function context(config: ConstructorParameters<typeof SqliteSessionQueryEngine>[1] = { path: ':memory:' }): Promise<Context> {
  MemoryPersistence.entries = new Map()
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SqliteSessionQueryEngine, config)
  return ctx
}

describe('SQLite usage ledger reads', () => {
  it('reads every session\'s rows in ledger order and continues them with a cursor', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('a'), { seed: new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).step(1, 2, 'deepseek', 'chat', T1).endTurn(1).events })
    ctx.sessions.create(SessionId('b'), { seed: new Log().user('hi').turn(1).step(1, 1, 'openai', 'gpt', T0).endTurn(1).events })

    const first = await ctx.sessionQuery.readUsage({ limit: 2 })
    // The turn boundaries ride beside the request rows, in ledger order.
    expect(ids(first.rows)).toEqual(['a#1', 'a#4'])
    expect(first).toMatchObject({ deletions: [], pendingSessions: 0 })
    expect(first.nextCursor).toBeDefined()
    const rest = await ctx.sessionQuery.readUsage({ after: first.nextCursor!, limit: 2 })
    expect(ids(rest.rows)).toEqual(['a#8', 'a#10'])
    expect(rest.nextCursor).toBeDefined()
    expect(rest.restarted).toBeUndefined()
    const tail = await ctx.sessionQuery.readUsage({ after: rest.nextCursor!, limit: 2 })
    expect(ids(tail.rows)).toEqual(['b#1', 'b#4'])
    const last = await ctx.sessionQuery.readUsage({ after: tail.nextCursor!, limit: 2 })
    expect(ids(last.rows)).toEqual(['b#6'])
    expect(last.nextCursor).toBeUndefined()
    expect(last.restarted).toBeUndefined()
    expect(first.rows[1]).toEqual({
      family: 'llm', sessionId: SessionId('a'), seq: 4, time: BASE_TIME + 4000, turn: 1, step: 1, kind: 'step',
      provider: 'deepseek', model: 'chat', inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      ...UNDETAILED, ...NO_PARAMS, ...PLAIN,
    })
  })

  it('narrows a read to one family and to a session scope', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('a'), { seed: new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).tool(1, 1, 'c', 'web_search', { vendor: 'tavily', requests: 2 }).endTurn(1).events })
    ctx.sessions.create(SessionId('b'), { seed: new Log().user('hi').turn(1).tool(1, 1, 'd', 'web_fetch', { vendor: 'http', requests: 1 }).endTurn(1).events })

    const vendor = await ctx.sessionQuery.readUsage({ family: 'vendor' })
    expect(vendor.rows).toEqual([
      { family: 'vendor', sessionId: SessionId('a'), seq: 7, time: BASE_TIME + 7000, turn: 1, step: 1, tool: 'web_search', vendor: 'tavily', requests: 2, ok: true, durationMs: 1000, callId: 'c', ...PLAIN },
      { family: 'vendor', sessionId: SessionId('b'), seq: 3, time: BASE_TIME + 3000, turn: 1, step: 1, tool: 'web_fetch', vendor: 'http', requests: 1, ok: true, durationMs: 1000, callId: 'd', ...PLAIN },
    ])
    expect((await ctx.sessionQuery.readUsage({ sessionIds: [SessionId('b')] })).rows.map(row => row.seq)).toEqual([1, 3, 3, 4])
    expect((await ctx.sessionQuery.readUsage({ family: 'llm', sessionIds: [SessionId('b')] })).rows).toEqual([])
  })

  it('records a run_code sub-call report outside any turn and nothing for a tool that reports none', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('a'), {
      seed: new Log().user('hi').turn(1).tool(1, 1, 'c', 'read_file')
        .codeDispatch('web_fetch', { vendor: 'firecrawl', requests: 1 })
        .codeDispatch('web_search', { vendor: 'tavily', requests: 2 }, true, 2)
        .endTurn(1).events,
    })
    expect((await ctx.sessionQuery.readUsage({ family: 'vendor' })).rows)
      .toEqual([
        { family: 'vendor', sessionId: SessionId('a'), seq: 5, time: BASE_TIME + 5000, turn: null, step: null, tool: 'web_fetch', vendor: 'firecrawl', requests: 1, ok: true, durationMs: null, callId: null, ...PLAIN },
        { family: 'vendor', sessionId: SessionId('a'), seq: 7, time: BASE_TIME + 7000, turn: null, step: null, tool: 'web_search', vendor: 'tavily', requests: 2, ok: false, durationMs: null, callId: null, ...PLAIN },
      ])
  })

  it('keeps an in-flight request of a running session pending until its message settles it', async () => {
    const ctx = await context()
    ctx.provide('agents', { get: () => ({ status: 'running' }) })
    const session = ctx.sessions.create(SessionId('a'), { seed: new Log().request('deepseek', 'chat').user('hi').turn(1).openStep(1, 1, T0).events })

    const pending = await ctx.sessionQuery.readUsage({})
    // The turn the log opened is its only settled row so far.
    expect(ids(pending.rows)).toEqual(['a#2'])
    expect(pending.pendingSessions).toBe(1)

    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'done' }], source: { provider: 'deepseek', model: 'chat' } }),
      usage: T0,
    }, { surfaceOp: 'append' })
    // The store marks the end of a constructed seed with its own event, so the message lands at seq 6.
    const settled = await ctx.sessionQuery.readUsage({})
    expect(ids(settled.rows)).toEqual(['a#2', 'a#6'])
    expect(settled.pendingSessions).toBe(0)
  })

  it('settles the open request of an idle session at the log end, on the route its header named', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('a'), { seed: new Log().request('deepseek', 'reasoner').user('hi').turn(1).openStep(1, 1, T0).events })
    const page = await ctx.sessionQuery.readUsage({})
    expect(page.rows).toEqual([
      { family: 'turn', sessionId: SessionId('a'), seq: 2, time: BASE_TIME + 2000, turn: 1, step: null, kind: 'start', finish: '', durationMs: null, ...PLAIN },
      {
        family: 'llm', sessionId: SessionId('a'), seq: 4, time: BASE_TIME + 4000, turn: 1, step: 1, kind: 'step',
        provider: 'deepseek', model: 'reasoner', inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
        ...UNDETAILED, ...NO_PARAMS, ...PLAIN,
      },
    ])
    expect(page.pendingSessions).toBe(0)
  })

  it('restarts at the first row for a cursor of another ledger and rejects malformed requests', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('a'), { seed: new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).endTurn(1).events })
    const restarted = await ctx.sessionQuery.readUsage({ after: encodeUsageCursor({ epoch: 'another-ledger', id: 500 }) })
    expect(restarted).toMatchObject({ restarted: true })
    // The turn boundaries ride beside the request row.
    expect(ids(restarted.rows)).toEqual(['a#1', 'a#4', 'a#6'])
    await expect(ctx.sessionQuery.readUsage({ after: encodeUsageCursor({ epoch: 'x', id: -1 }) }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INVALID_CURSOR'))
    await expect(ctx.sessionQuery.readUsage({ limit: 0 })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_LIMIT'))
  })

  it('refuses both reads under openAt never', async () => {
    const ctx = await context({ path: ':memory:', openAt: 'never' })
    await expect(ctx.sessionQuery.readUsage({})).rejects.toThrow(expectCode('SESSION_QUERY_USAGE_UNAVAILABLE'))
    await expect(ctx.sessionQuery.summarizeUsage({ family: 'llm' })).rejects.toThrow(expectCode('SESSION_QUERY_USAGE_UNAVAILABLE'))
  })

  it('reads each family on its own and together, with the request facts the log holds', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('a'), {
      seed: new Log().user('hi').turn(1).reportedStep(1, 1, 'chat', T0, 4500).tool(1, 1, 'c', 'web_search', { vendor: 'tavily', requests: 2 }).endTurn(1).events,
    })
    // user 0, turn/start 1, step/start 2, deltas 3 and 4, usage 5, finish 6, wire report 7, message 8,
    // step/end 9, tool call 10, result 11, turn/end 12.
    const everything = await ctx.sessionQuery.readUsage({})
    expect(everything.rows.map(row => [row.family, row.seq]))
      .toEqual([['turn', 1], ['attempt', 7], ['llm', 8], ['tool', 11], ['vendor', 11], ['turn', 12]])
    expect((await ctx.sessionQuery.readUsage({ family: 'attempt' })).rows).toEqual([{
      family: 'attempt', sessionId: SessionId('a'), seq: 7, time: BASE_TIME + 7000, turn: 1, step: 1,
      provider: 'deepseek', model: 'chat', api: 'openai-completions', endpoint: ENDPOINT,
      attempt: 1, outcome: 'success', status: 200, code: '', durationMs: 4500, requestBytes: 420, retryAfterMs: null,
      ...PLAIN,
    }])
    expect((await ctx.sessionQuery.readUsage({ family: 'llm' })).rows).toEqual([{
      family: 'llm', sessionId: SessionId('a'), seq: 8, time: BASE_TIME + 8000, turn: 1, step: 1, kind: 'step',
      provider: 'deepseek', model: 'chat', inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      // The report closed the attempt 4500 ms after a dispatch 500 ms before the first delta; the deltas span 1000 ms.
      finish: 'stop', ttftMs: 500, decodeMs: 1000, durationMs: 4500, code: '', status: null, endpoint: ENDPOINT, attempts: 1, retries: 0,
      ...NO_PARAMS, ...PLAIN,
    }])
    expect((await ctx.sessionQuery.readUsage({ family: 'attempt', sessionIds: [SessionId('none')] })).rows).toEqual([])
  })

  it('indexes turn boundaries and tool calls with the lineage the session header carries', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('sub'), {
      seed: new Log().turn(1).step(1, 1, 'deepseek', 'chat', T0).tool(1, 1, 'c', 'web_search').tool(1, 1, 'd', 'shell', undefined, true).endTurn(1).events,
      meta: { parentSession: SessionId('root'), origin: 'subagent', delegationDepth: 3, agentProfile: 'scout' },
    })
    const lineage = { parentSessionId: SessionId('root'), origin: 'subagent', delegationDepth: 3, agentProfile: 'scout' }
    const turns = await ctx.sessionQuery.readUsage({ family: 'turn' })
    expect(turns.rows).toEqual([
      { family: 'turn', sessionId: SessionId('sub'), seq: 0, time: BASE_TIME, turn: 1, step: null, kind: 'start', finish: '', durationMs: null, ...lineage },
      {
        family: 'turn', sessionId: SessionId('sub'), seq: 9, time: BASE_TIME + 9000, turn: 1, step: null,
        kind: 'end', finish: 'completed', durationMs: 9000, ...lineage,
      },
    ])
    expect((await ctx.sessionQuery.readUsage({ family: 'tool' })).rows).toEqual([
      {
        family: 'tool', sessionId: SessionId('sub'), seq: 6, time: BASE_TIME + 6000, turn: 1, step: 1,
        tool: 'web_search', callId: 'c', ok: true, durationMs: 1000, ...lineage,
      },
      {
        family: 'tool', sessionId: SessionId('sub'), seq: 8, time: BASE_TIME + 8000, turn: 1, step: 1,
        tool: 'shell', callId: 'd', ok: false, durationMs: 1000, ...lineage,
      },
    ])
    await expect(ctx.sessionQuery.summarizeUsage({ family: 'turn', by: ['kind'] } satisfies SessionUsageSummaryRequest)).resolves.toMatchObject({
      family: 'turn',
      rows: [
        { kind: 'end', requests: 1, firstTime: BASE_TIME + 9000, lastTime: BASE_TIME + 9000 },
        { kind: 'start', requests: 1, firstTime: BASE_TIME, lastTime: BASE_TIME },
      ],
    })
    await expect(ctx.sessionQuery.summarizeUsage({ family: 'tool', by: ['tool', 'ok'] } satisfies SessionUsageSummaryRequest)).resolves.toMatchObject({
      family: 'tool',
      rows: [
        { tool: 'shell', ok: false, requests: 1, firstTime: BASE_TIME + 8000, lastTime: BASE_TIME + 8000 },
        { tool: 'web_search', ok: true, requests: 1, firstTime: BASE_TIME + 6000, lastTime: BASE_TIME + 6000 },
      ],
    })
  })

  it('carries the request parameters a request header named onto the step row, stating null for the rest', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('a'), {
      seed: new Log().request('deepseek', 'reasoner', { maxTokens: 4096, temperature: 0.7, stop: ['END'], reasoningEffort: ReasoningEffortId('high') })
        .user('hi').turn(1).step(1, 1, 'deepseek', 'reasoner', T0).endTurn(1).events,
    })
    // The second session names one parameter; the row states null for the rest.
    const second = new Log().request('deepseek', 'chat', { temperature: 0.5 }).user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).endTurn(1)
    for (const event of second.events) event.time += 100_000
    ctx.sessions.create(SessionId('b'), { seed: second.events })
    expect((await ctx.sessionQuery.readUsage({ family: 'llm' })).rows.map(row => row.family === 'llm' ? row.params : undefined)).toEqual([
      { maxTokens: 4096, temperature: 0.7, stopSequences: ['END'], reasoningEffort: 'high' },
      { maxTokens: null, temperature: 0.5, stopSequences: null, reasoningEffort: null },
    ])
  })

  it('keeps a streaming request pending until it settles, and does not count a step that has not reached its request', async () => {
    const ctx = await context()
    ctx.provide('agents', { get: () => ({ status: 'running' }) })
    const session = ctx.sessions.create(SessionId('a'), { seed: new Log().user('hi').turn(1).openStream(1, 1).events })

    const pending = await ctx.sessionQuery.readUsage({})
    // The turn the log opened is its only settled row so far.
    expect(ids(pending.rows)).toEqual(['a#1'])
    expect(pending.pendingSessions).toBe(1)

    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'done' }], source: { provider: 'deepseek', model: 'chat' } }),
    }, { surfaceOp: 'append' })
    const settled = await ctx.sessionQuery.readUsage({ family: 'llm' })
    expect(settled.rows).toMatchObject([{ seq: 5, provider: 'deepseek', inputTokens: 0, finish: '', attempts: 0 }])
    expect(settled.pendingSessions).toBe(0)

    const untouched = await context()
    untouched.provide('agents', { get: () => ({ status: 'running' }) })
    untouched.sessions.create(SessionId('b'), { seed: new Log().user('hi').turn(1).open(1, 1).events })
    expect((await untouched.sessionQuery.readUsage({})).pendingSessions).toBe(0)
  })

  it('stores the ledger in the derived index under the current schema', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-usage-'))
    const path = join(directory, 'index.db')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const engine: Fiber = await ctx.plugin(SqliteSessionQueryEngine, { path })
    try {
      ctx.sessions.create(SessionId('a'), { seed: new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).endTurn(1).events })
      await ctx.sessionQuery.readUsage({})
      // The engine owns the file exclusively while it lives, so it is read after its disposal.
      await engine.dispose()
      const db = new DatabaseSync(path)
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SESSION_QUERY_SQLITE_SCHEMA_VERSION)
      expect(db.prepare('SELECT family, seq FROM usage_rows ORDER BY id').all())
        .toEqual([{ family: 'turn', seq: 1 }, { family: 'llm', seq: 4 }, { family: 'turn', seq: 6 }])
      db.close()
    } finally {
      await engine.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('SQLite usage ledger summaries', () => {
  async function seededContext(): Promise<Context> {
    const ctx = await context()
    // Every event of the second session lands one hour later.
    const second = new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).tool(1, 1, 'd', 'web_fetch', { vendor: 'http', requests: 1 }).endTurn(1)
    for (const event of second.events) event.time += HOUR
    ctx.sessions.create(SessionId('a'), { seed: new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).step(1, 2, 'deepseek', 'reasoner', T1).tool(1, 2, 'c', 'web_search', { vendor: 'tavily', requests: 2 }).endTurn(1).events })
    ctx.sessions.create(SessionId('b'), { seed: second.events })
    return ctx
  }

  it('groups llm rows by model with request, token, and time totals', async () => {
    const ctx = await seededContext()
    const summary = grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm', by: ['model'] }))
    expect(summary).toEqual({
      family: 'llm',
      rows: [
        { model: 'chat', requests: 2, inputTokens: 20, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: BASE_TIME + 4000, lastTime: BASE_TIME + 4000 + HOUR },
        { model: 'reasoner', requests: 1, inputTokens: 100, outputTokens: 40, cacheReadTokens: 7, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: BASE_TIME + 8000, lastTime: BASE_TIME + 8000 },
      ],
      totals: {
        requests: 3, inputTokens: 120, outputTokens: 48, cacheReadTokens: 7, cacheWriteTokens: 0, reasoningTokens: 0,
        firstTime: BASE_TIME + 4000, lastTime: BASE_TIME + 4000 + HOUR,
      },
      pendingSessions: 0,
    })
  })

  it('buckets by UTC hour and day, bounds the window, and scopes sessions', async () => {
    const ctx = await seededContext()
    const hours = grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm', bucket: 'hour', by: ['bucket'] }))
    expect(hours.rows).toEqual([
      { bucket: '2026-12-22T13', requests: 2, inputTokens: 110, outputTokens: 44, cacheReadTokens: 7, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: BASE_TIME + 4000, lastTime: BASE_TIME + 8000 },
      { bucket: '2026-12-22T14', requests: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: BASE_TIME + 4000 + HOUR, lastTime: BASE_TIME + 4000 + HOUR },
    ])
    const days = grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm', bucket: 'day', by: ['session', 'bucket'] }))
    expect(days.rows).toEqual([
      { sessionId: SessionId('a'), bucket: '2026-12-22', requests: 2, inputTokens: 110, outputTokens: 44, cacheReadTokens: 7, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: BASE_TIME + 4000, lastTime: BASE_TIME + 8000 },
      { sessionId: SessionId('b'), bucket: '2026-12-22', requests: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: BASE_TIME + 4000 + HOUR, lastTime: BASE_TIME + 4000 + HOUR },
    ])
    const window = grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm', from: BASE_TIME + 5000, to: BASE_TIME + 9000, by: ['model'] }))
    expect(window.totals.requests).toBe(1)
    expect(grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm', sessionIds: [SessionId('b')], by: ['model'] })).rows).toHaveLength(1)
    expect(grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm' })).rows).toEqual([])
  })

  it('groups vendor rows by tool, vendor, and outcome', async () => {
    const ctx = await seededContext()
    const summary = grouped(await ctx.sessionQuery.summarizeUsage({ family: 'vendor', by: ['tool', 'vendor'] }))
    expect(summary).toEqual({
      family: 'vendor',
      rows: [
        { tool: 'web_fetch', vendor: 'http', requests: 1, firstTime: BASE_TIME + 7000 + HOUR, lastTime: BASE_TIME + 7000 + HOUR },
        { tool: 'web_search', vendor: 'tavily', requests: 2, firstTime: BASE_TIME + 11_000, lastTime: BASE_TIME + 11_000 },
      ],
      totals: { requests: 3, firstTime: BASE_TIME + 11_000, lastTime: BASE_TIME + 7000 + HOUR },
      pendingSessions: 0,
    })
    expect(grouped(await ctx.sessionQuery.summarizeUsage({ family: 'vendor', by: ['ok'] })).rows).toEqual([{ ok: true, requests: 3, firstTime: BASE_TIME + 11_000, lastTime: BASE_TIME + 7000 + HOUR }])
  })

  it('groups attempts by outcome, status, and code, and requests by finish and endpoint', async () => {
    const ctx = await context()
    const log = new Log().user('hi').turn(1).reportedStep(1, 1, 'chat', T0, 4500).reportedStep(1, 2, 'reasoner', T1, 4500).endTurn(1)
      .user('again').turn(2).failedStep(2, 1).endTurn(2)
      .user('once more').turn(3).failedStep(3, 1, { message: 'refused', code: 'TRANSPORT' }).endTurn(3)
    ctx.sessions.create(SessionId('a'), { seed: log.events })
    const reported = (outcome: string): number[] =>
      log.events.filter(event => event.type === 'llm/wire-attempt' && event.data.outcome === outcome).map(event => event.time)
    const span = (times: number[]): { firstTime: number; lastTime: number } => ({
      firstTime: Math.min(...times), lastTime: Math.max(...times),
    })

    const attempts = grouped(await ctx.sessionQuery.summarizeUsage({ family: 'attempt', by: ['outcome', 'status', 'code'] }))
    expect(attempts.rows).toEqual([
      { outcome: 'http-error', status: 500, code: 'SERVER', requests: 1, ...span(reported('http-error')) },
      { outcome: 'success', status: 200, code: '', requests: 2, ...span(reported('success')) },
      { outcome: 'transport-error', status: null, code: 'TRANSPORT', requests: 1, ...span(reported('transport-error')) },
    ])
    expect(attempts.totals).toEqual({ requests: 4, ...span(log.events.filter(event => event.type === 'llm/wire-attempt').map(event => event.time)) })

    const requests = grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm', by: ['finish', 'endpoint'] }))
    expect(requests.rows).toMatchObject([
      { finish: 'error', endpoint: ENDPOINT, requests: 2, inputTokens: 0, outputTokens: 0 },
      { finish: 'stop', endpoint: ENDPOINT, requests: 2, inputTokens: 110, outputTokens: 44, cacheReadTokens: 7 },
    ])
    expect(requests.totals.requests).toBe(4)
  })

  it('buckets by the UTC minute and states a vendor call duration', async () => {
    const ctx = await seededContext()
    expect(grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm', bucket: 'minute', by: ['bucket'] })).rows.map(row => row.bucket))
      .toEqual(['2026-12-22T13:30', '2026-12-22T14:30'])
    const calls = grouped(await ctx.sessionQuery.summarizeUsage({ family: 'vendor', stats: ['durationMs'] }))
    expect(calls.totals).toEqual({
      requests: 3, firstTime: BASE_TIME + 11_000, lastTime: BASE_TIME + 7000 + HOUR,
      stats: { durationMs: { count: 2, min: 1000, p50: 1000, p95: 1000, p99: 1000, max: 1000, mean: 1000 } },
    })
  })

  it('computes exact stats per group and over the window, skipping rows without the measure', async () => {
    const ctx = await context()
    // The replies take 500, 1500, and 3500 ms to their first token; each streams two deltas 1000 ms apart.
    ctx.sessions.create(SessionId('a'), {
      seed: new Log().user('hi').turn(1)
        .reportedStep(1, 1, 'chat', T0, 4500)
        .reportedStep(1, 2, 'reasoner', T1, 5500)
        .reportedStep(1, 3, 'chat', T0, 7500)
        .endTurn(1)
        .title('titler')
        .events,
    })
    const any = (count: number, value: number) => ({ count, min: value, p50: value, p95: value, p99: value, max: value, mean: value })
    const none = { count: 0, min: null, p50: null, p95: null, p99: null, max: null, mean: null }
    const time = expect.any(Number) as number
    const summary = grouped(await ctx.sessionQuery.summarizeUsage({
      family: 'llm', by: ['model'], stats: ['ttftMs', 'decodeMs', 'tokensPerSecond', 'inputTokens'],
    }))
    expect(summary.rows).toEqual([
      {
        model: 'chat', requests: 2, inputTokens: 20, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: time, lastTime: time,
        stats: {
          ttftMs: { count: 2, min: 500, p50: 500, p95: 3500, p99: 3500, max: 3500, mean: 2000 },
          decodeMs: any(2, 1000),
          tokensPerSecond: any(2, 4),
          inputTokens: any(2, 10),
        },
      },
      {
        model: 'reasoner', requests: 1, inputTokens: 100, outputTokens: 40, cacheReadTokens: 7, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: time, lastTime: time,
        stats: { ttftMs: any(1, 1500), decodeMs: any(1, 1000), tokensPerSecond: any(1, 40), inputTokens: any(1, 100) },
      },
      {
        model: 'titler', requests: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: time, lastTime: time,
        // A title request's dispatch path logs no attempt, so it times nothing.
        stats: { ttftMs: none, decodeMs: none, tokensPerSecond: none, inputTokens: any(1, 10) },
      },
    ])
    expect(summary.totals).toMatchObject({
      requests: 4,
      stats: {
        ttftMs: { count: 3, min: 500, p50: 1500, p95: 3500, p99: 3500, max: 3500, mean: 1833.333 },
        tokensPerSecond: { count: 3, min: 4, p50: 4, p95: 40, p99: 40, max: 40, mean: 16 },
      },
    })
    // Totals only: the window's stats ride beside them.
    expect(grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm', stats: ['durationMs'] })).rows).toEqual([])
    expect(grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm', stats: ['durationMs'] })).totals).toMatchObject({
      stats: { durationMs: { count: 3, min: 4500, p50: 5500, p95: 7500, p99: 7500, max: 7500, mean: 5833.333 } },
    })
  })

  it('refuses stats over more rows than the bound instead of sampling them', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('a'), { seed: new Log().user('hi').title('chat').events })
    expect((await ctx.sessionQuery.readUsage({})).rows).toHaveLength(1)
    const db = (ctx.sessionQuery as unknown as { _db: DatabaseSync })._db
    const insert = db.prepare("INSERT INTO usage_rows (family, session_id, seq, time, duration_ms) VALUES ('attempt', 'a', ?, ?, 5)")
    db.exec('BEGIN')
    for (let seq = 0; seq <= SESSION_QUERY_USAGE_STATS_MAX_ROWS; seq += 1) insert.run(1000 + seq, BASE_TIME + seq)
    db.exec('COMMIT')
    expect(grouped(await ctx.sessionQuery.summarizeUsage({ family: 'attempt' })).totals.requests).toBe(SESSION_QUERY_USAGE_STATS_MAX_ROWS + 1)
    await expect(ctx.sessionQuery.summarizeUsage({ family: 'attempt', stats: ['durationMs'] }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
  }, 60_000)

  it('returns zero totals and no time span for an empty window', async () => {
    const ctx = await context()
    expect(grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm', by: ['model'] }))).toEqual({
      family: 'llm', rows: [], totals: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: null, lastTime: null }, pendingSessions: 0,
    })
    expect(grouped(await ctx.sessionQuery.summarizeUsage({ family: 'vendor' })).totals).toEqual({ requests: 0, firstTime: null, lastTime: null })
  })

  it('fails a summary whose groups exceed the bound instead of truncating them', async () => {
    const ctx = await context()
    const log = new Log().user('hi')
    for (let index = 0; index <= SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS; index += 1) log.title(`model-${index}`)
    ctx.sessions.create(SessionId('wide'), { seed: log.events })
    await expect(ctx.sessionQuery.summarizeUsage({ family: 'llm', by: ['model'] }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm' })).totals.requests).toBe(SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS + 1)
  }, 60_000)

  it('answers the cumulative snapshot of the rows settled since the engine started, and nothing earlier', async () => {
    const ctx = await context()
    // Seeded rows settle before the engine's start time, so they count nowhere.
    ctx.sessions.create(SessionId('old'), { seed: new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).tool(1, 1, 'c', 'web_search', { vendor: 'tavily', requests: 2 }).endTurn(1).events })
    const empty = cumulative(await ctx.sessionQuery.summarizeUsage({ cumulative: true } satisfies SessionUsageSummaryRequest))
    expect(empty.counters).toEqual({
      requests: 0, attempts: 0, toolCalls: 0, turns: 0, vendorRequests: 0,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    })
    expect(empty.startTime).toBeGreaterThan(0)
    expect(empty.pendingSessions).toBe(0)
    // Every histogram is empty: no observation landed before the engine started.
    const histograms: readonly UsageHistogram[] = [
      empty.histograms.ttftMs, empty.histograms.decodeMs, empty.histograms.durationMs,
      empty.histograms.inputTokens, empty.histograms.outputTokens,
    ]
    for (const histogram of histograms) {
      expect(histogram.count).toBe(0)
      expect(histogram.counts.every(count => count === 0)).toBe(true)
    }

    // A live request settles now: its counters and histogram buckets appear.
    const session = ctx.sessions.create(SessionId('live'))
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/chunk', { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'a' } })
    session.append('assistant/chunk', { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 3000, outputTokens: 50, cacheReadTokens: 200, reasoningTokens: 10 } } })
    session.append('assistant/chunk', { turn: 1, step: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'done' }], source: { provider: 'deepseek', model: 'chat' } }),
      usage: { inputTokens: 3000, outputTokens: 50, cacheReadTokens: 200, reasoningTokens: 10 },
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const snapshot = cumulative(await ctx.sessionQuery.summarizeUsage({ cumulative: true } satisfies SessionUsageSummaryRequest))
    expect(snapshot.counters).toEqual({
      requests: 1, attempts: 0, toolCalls: 0, turns: 1, vendorRequests: 0,
      inputTokens: 3000, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0, reasoningTokens: 10,
    })
    expect(snapshot.histograms.inputTokens.count).toBe(1)
    expect(snapshot.histograms.inputTokens.sum).toBe(3000)
    const atOrBelow = (boundaries: readonly number[], value: number): number[] =>
      boundaries.map(boundary => value <= boundary ? 1 : 0)
    expect(snapshot.histograms.inputTokens.counts).toEqual(atOrBelow(snapshot.histograms.inputTokens.boundaries, 3000))
    expect(snapshot.histograms.outputTokens.counts).toEqual(atOrBelow(snapshot.histograms.outputTokens.boundaries, 50))
    // The step logged no wire attempt, so no duration histogram observes it.
    expect(snapshot.histograms.durationMs.count).toBe(0)
    expect(snapshot.histograms.ttftMs.count).toBe(0)
    expect(snapshot.startTime).toBe(empty.startTime)
  })
})

describe('SQLite usage ledger with persisted sessions', () => {
  async function persistedContext(): Promise<{ ctx: Context; persistence: MemoryPersistence }> {
    const ctx = await context()
    await ctx.plugin(MemoryPersistence)
    return { ctx, persistence: ctx.get('sessionPersistence') as MemoryPersistence }
  }

  it('indexes a cold session, reports its removal as a deletion, and forgets a fork\'s inherited requests', async () => {
    const { ctx, persistence } = await persistedContext()
    await persistence.create(header('cold', { cwd: '/work' }))
    await persistence.append(SessionId('cold'), new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).endTurn(1).events)
    const inherited = new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).endTurn(1).events
    const own = new Log().user('again').turn(2).step(2, 1, 'deepseek', 'chat', T1).endTurn(2).events
      .map((event, index) => ({ ...event, seq: inherited.length + index, time: BASE_TIME + 100_000 + index * 1000 }))
    await persistence.create(header('fork', { cwd: '/work', parentSession: SessionId('cold'), seedLength: inherited.length }))
    await persistence.append(SessionId('fork'), [...inherited, ...own])

    const first = await ctx.sessionQuery.readUsage({ limit: 1 })
    // The turn boundaries ride beside the request rows: cold's turn/start is the ledger's first row.
    expect(first.rows.map(row => [row.sessionId, row.seq, row.turn])).toEqual([[SessionId('cold'), 1, 1]])
    expect(grouped(await ctx.sessionQuery.summarizeUsage({ family: 'llm', by: ['session'] })).rows.map(row => [row.sessionId, row.requests]))
      .toEqual([[SessionId('cold'), 1], [SessionId('fork'), 1]])

    await persistence.delete(SessionId('cold'))
    const after = await ctx.sessionQuery.readUsage({ after: first.nextCursor! })
    expect(after.deletions.map(deletion => deletion.sessionId)).toEqual([SessionId('cold')])
    expect(after.rows.map(row => [row.sessionId, row.seq, row.turn]))
      .toEqual([[SessionId('fork'), 8, 2], [SessionId('fork'), 11, 2], [SessionId('fork'), 13, 2]])
    expect((await ctx.sessionQuery.readUsage({})).rows.map(row => [row.sessionId, row.seq]))
      .toEqual([[SessionId('fork'), 8], [SessionId('fork'), 11], [SessionId('fork'), 13]])
  })

  it('re-derives a session\'s rows when its stored log no longer extends the indexed prefix', async () => {
    const { ctx, persistence } = await persistedContext()
    await persistence.create(header('repaired', { cwd: '/work' }))
    await persistence.append(SessionId('repaired'), new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).endTurn(1).events)
    expect((await ctx.sessionQuery.readUsage({})).rows).toHaveLength(3)

    // A crash-repair rewrite: the stored log is shorter and carries another text, so the indexed boundary is gone.
    MemoryPersistence.replace(SessionId('repaired'), new Log().user('other').turn(1).step(1, 1, 'openai', 'gpt', T1).events)
    const page = await ctx.sessionQuery.readUsage({})
    expect(page.rows).toHaveLength(2)
    expect(page.rows[1]).toMatchObject({ provider: 'openai', inputTokens: 100 })
  })

  it.each([
    ['unreadable text', '{not json'],
    ['a JSON null', 'null'],
    ['a JSON scalar', '7'],
    ['a non-object chunk', '{"pendingChunk":1,"openCalls":[],"route":null}'],
    ['non-entry calls', '{"pendingChunk":null,"openCalls":{},"route":null}'],
    ['a non-object route', '{"pendingChunk":null,"openCalls":[],"route":"deepseek"}'],
    ['a non-object step', '{"pendingChunk":null,"openCalls":[],"route":null,"step":7}'],
    ['a step without its latest attempt', '{"pendingChunk":null,"openCalls":[],"route":null,"step":{"turn":1,"step":1}}'],
    ['a step whose latest attempt is not an object', '{"pendingChunk":null,"openCalls":[],"route":null,"step":{"turn":1,"step":1,"latest":3}}'],
    ['a chunk whose attempt is not an object', '{"pendingChunk":{"attempt":"x"},"openCalls":[],"route":null}'],
  ])('reads a stored fold state that is %s as never folded', async (_label, stored) => {
    const ctx = await context()
    const session = ctx.sessions.create(SessionId('a'), { seed: new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).endTurn(1).events })
    expect((await ctx.sessionQuery.readUsage({})).rows).toHaveLength(3)
    const db = (ctx.sessionQuery as unknown as { _db: DatabaseSync })._db
    db.prepare('UPDATE sessions SET usage_open_staged = ? WHERE id = ?').run(stored, 'a')
    session.append('turn/start', { turn: 2 })
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'later' }], source: { provider: 'deepseek', model: 'chat' } }),
      usage: T1,
    }, { surfaceOp: 'append' })
    // The rows written before the damage stay, and the suffix folds from an empty state.
    const page = await ctx.sessionQuery.readUsage({})
    expect(page.rows.map(row => [row.turn, row.family === 'llm' ? row.inputTokens : 0])).toEqual([[1, 0], [1, 10], [1, 0], [2, 0], [2, 100]])
    expect(page.pendingSessions).toBe(0)
  })
})
