import { Context, type Fiber } from '@deepseek-ai/cordis'
import { CallId, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionEventMap, SessionHeader, SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import SessionPersistence, { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title'
import {
  SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS,
  encodeUsageCursor,
  type SessionQueryErrorCode,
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

  request(provider: string, model: string): this {
    this.add('request/header', { header: { config: { provider, model } }, reason: 'initial' })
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

  tool(turn: number, step: number, callId: string, name: string, report?: { vendor: string; requests: number }): this {
    this.add('tool/call', { turn, step, callId: CallId(callId), name, arguments: '{}' })
    this.add('tool/result', {
      turn,
      step,
      message: createToolResultMessage({ callId: CallId(callId), content: [{ type: 'text', text: 'done' }], isError: false }),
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
    expect(ids(first.rows)).toEqual(['a#4', 'a#8'])
    expect(first).toMatchObject({ deletions: [], pendingSessions: 0 })
    expect(first.nextCursor).toBeDefined()
    const rest = await ctx.sessionQuery.readUsage({ after: first.nextCursor!, limit: 2 })
    expect(ids(rest.rows)).toEqual(['b#4'])
    expect(rest.nextCursor).toBeUndefined()
    expect(rest.restarted).toBeUndefined()
    expect(first.rows[1]).toEqual({
      family: 'llm', sessionId: SessionId('a'), seq: 8, time: BASE_TIME + 8000, turn: 1, step: 2, kind: 'step',
      provider: 'deepseek', model: 'chat', inputTokens: 100, outputTokens: 40, cacheReadTokens: 7, cacheWriteTokens: 0, reasoningTokens: 0,
    })
  })

  it('narrows a read to one family and to a session scope', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('a'), { seed: new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).tool(1, 1, 'c', 'web_search', { vendor: 'tavily', requests: 2 }).endTurn(1).events })
    ctx.sessions.create(SessionId('b'), { seed: new Log().user('hi').turn(1).tool(1, 1, 'd', 'web_fetch', { vendor: 'http', requests: 1 }).endTurn(1).events })

    const vendor = await ctx.sessionQuery.readUsage({ family: 'vendor' })
    expect(vendor.rows).toEqual([
      { family: 'vendor', sessionId: SessionId('a'), seq: 7, time: BASE_TIME + 7000, turn: 1, step: 1, tool: 'web_search', vendor: 'tavily', requests: 2, ok: true },
      { family: 'vendor', sessionId: SessionId('b'), seq: 3, time: BASE_TIME + 3000, turn: 1, step: 1, tool: 'web_fetch', vendor: 'http', requests: 1, ok: true },
    ])
    expect((await ctx.sessionQuery.readUsage({ sessionIds: [SessionId('b')] })).rows.map(row => row.seq)).toEqual([3])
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
        { family: 'vendor', sessionId: SessionId('a'), seq: 5, time: BASE_TIME + 5000, turn: null, step: null, tool: 'web_fetch', vendor: 'firecrawl', requests: 1, ok: true },
        { family: 'vendor', sessionId: SessionId('a'), seq: 7, time: BASE_TIME + 7000, turn: null, step: null, tool: 'web_search', vendor: 'tavily', requests: 2, ok: false },
      ])
  })

  it('keeps an in-flight request of a running session pending until its message settles it', async () => {
    const ctx = await context()
    ctx.provide('agents', { get: () => ({ status: 'running' }) })
    const session = ctx.sessions.create(SessionId('a'), { seed: new Log().request('deepseek', 'chat').user('hi').turn(1).openStep(1, 1, T0).events })

    const pending = await ctx.sessionQuery.readUsage({})
    expect(pending.rows).toEqual([])
    expect(pending.pendingSessions).toBe(1)

    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'done' }], source: { provider: 'deepseek', model: 'chat' } }),
      usage: T0,
    }, { surfaceOp: 'append' })
    // The store marks the end of a constructed seed with its own event, so the message lands at seq 6.
    const settled = await ctx.sessionQuery.readUsage({})
    expect(ids(settled.rows)).toEqual(['a#6'])
    expect(settled.pendingSessions).toBe(0)
  })

  it('settles the open request of an idle session at the log end, on the route its header named', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('a'), { seed: new Log().request('deepseek', 'reasoner').user('hi').turn(1).openStep(1, 1, T0).events })
    const page = await ctx.sessionQuery.readUsage({})
    expect(page.rows).toEqual([{
      family: 'llm', sessionId: SessionId('a'), seq: 4, time: BASE_TIME + 4000, turn: 1, step: 1, kind: 'step',
      provider: 'deepseek', model: 'reasoner', inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    }])
    expect(page.pendingSessions).toBe(0)
  })

  it('restarts at the first row for a cursor of another ledger and rejects malformed requests', async () => {
    const ctx = await context()
    ctx.sessions.create(SessionId('a'), { seed: new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).endTurn(1).events })
    const restarted = await ctx.sessionQuery.readUsage({ after: encodeUsageCursor({ epoch: 'another-ledger', id: 500 }) })
    expect(restarted).toMatchObject({ restarted: true })
    expect(ids(restarted.rows)).toEqual(['a#4'])
    await expect(ctx.sessionQuery.readUsage({ after: encodeUsageCursor({ epoch: 'x', id: -1 }) }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INVALID_CURSOR'))
    await expect(ctx.sessionQuery.readUsage({ limit: 0 })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_LIMIT'))
  })

  it('refuses both reads under openAt never', async () => {
    const ctx = await context({ path: ':memory:', openAt: 'never' })
    await expect(ctx.sessionQuery.readUsage({})).rejects.toThrow(expectCode('SESSION_QUERY_USAGE_UNAVAILABLE'))
    await expect(ctx.sessionQuery.summarizeUsage({ family: 'llm' })).rejects.toThrow(expectCode('SESSION_QUERY_USAGE_UNAVAILABLE'))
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
      expect(db.prepare('SELECT family, seq FROM usage_rows ORDER BY id').all()).toEqual([{ family: 'llm', seq: 4 }])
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
    const summary = await ctx.sessionQuery.summarizeUsage({ family: 'llm', by: ['model'] })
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
    const hours = await ctx.sessionQuery.summarizeUsage({ family: 'llm', bucket: 'hour', by: ['bucket'] })
    expect(hours.rows).toEqual([
      { bucket: '2026-12-22T13', requests: 2, inputTokens: 110, outputTokens: 44, cacheReadTokens: 7, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: BASE_TIME + 4000, lastTime: BASE_TIME + 8000 },
      { bucket: '2026-12-22T14', requests: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: BASE_TIME + 4000 + HOUR, lastTime: BASE_TIME + 4000 + HOUR },
    ])
    const days = await ctx.sessionQuery.summarizeUsage({ family: 'llm', bucket: 'day', by: ['session', 'bucket'] })
    expect(days.rows).toEqual([
      { sessionId: SessionId('a'), bucket: '2026-12-22', requests: 2, inputTokens: 110, outputTokens: 44, cacheReadTokens: 7, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: BASE_TIME + 4000, lastTime: BASE_TIME + 8000 },
      { sessionId: SessionId('b'), bucket: '2026-12-22', requests: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: BASE_TIME + 4000 + HOUR, lastTime: BASE_TIME + 4000 + HOUR },
    ])
    const window = await ctx.sessionQuery.summarizeUsage({ family: 'llm', from: BASE_TIME + 5000, to: BASE_TIME + 9000, by: ['model'] })
    expect(window.totals.requests).toBe(1)
    expect((await ctx.sessionQuery.summarizeUsage({ family: 'llm', sessionIds: [SessionId('b')], by: ['model'] })).rows).toHaveLength(1)
    expect((await ctx.sessionQuery.summarizeUsage({ family: 'llm' })).rows).toEqual([])
  })

  it('groups vendor rows by tool, vendor, and outcome', async () => {
    const ctx = await seededContext()
    const summary = await ctx.sessionQuery.summarizeUsage({ family: 'vendor', by: ['tool', 'vendor'] })
    expect(summary).toEqual({
      family: 'vendor',
      rows: [
        { tool: 'web_fetch', vendor: 'http', requests: 1, firstTime: BASE_TIME + 7000 + HOUR, lastTime: BASE_TIME + 7000 + HOUR },
        { tool: 'web_search', vendor: 'tavily', requests: 2, firstTime: BASE_TIME + 11_000, lastTime: BASE_TIME + 11_000 },
      ],
      totals: { requests: 3, firstTime: BASE_TIME + 11_000, lastTime: BASE_TIME + 7000 + HOUR },
      pendingSessions: 0,
    })
    expect((await ctx.sessionQuery.summarizeUsage({ family: 'vendor', by: ['ok'] })).rows).toEqual([{ ok: true, requests: 3, firstTime: BASE_TIME + 11_000, lastTime: BASE_TIME + 7000 + HOUR }])
  })

  it('returns zero totals and no time span for an empty window', async () => {
    const ctx = await context()
    expect(await ctx.sessionQuery.summarizeUsage({ family: 'llm', by: ['model'] })).toEqual({
      family: 'llm', rows: [], totals: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: null, lastTime: null }, pendingSessions: 0,
    })
    expect((await ctx.sessionQuery.summarizeUsage({ family: 'vendor' })).totals).toEqual({ requests: 0, firstTime: null, lastTime: null })
  })

  it('fails a summary whose groups exceed the bound instead of truncating them', async () => {
    const ctx = await context()
    const log = new Log().user('hi')
    for (let index = 0; index <= SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS; index += 1) log.title(`model-${index}`)
    ctx.sessions.create(SessionId('wide'), { seed: log.events })
    await expect(ctx.sessionQuery.summarizeUsage({ family: 'llm', by: ['model'] }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect((await ctx.sessionQuery.summarizeUsage({ family: 'llm' })).totals.requests).toBe(SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS + 1)
  }, 60_000)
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
    expect(first.rows.map(row => [row.sessionId, row.seq, row.turn])).toEqual([[SessionId('cold'), 4, 1]])
    expect((await ctx.sessionQuery.summarizeUsage({ family: 'llm', by: ['session'] })).rows.map(row => [row.sessionId, row.requests]))
      .toEqual([[SessionId('cold'), 1], [SessionId('fork'), 1]])

    await persistence.delete(SessionId('cold'))
    const after = await ctx.sessionQuery.readUsage({ after: first.nextCursor! })
    expect(after.deletions.map(deletion => deletion.sessionId)).toEqual([SessionId('cold')])
    expect(after.rows.map(row => [row.sessionId, row.seq, row.turn])).toEqual([[SessionId('fork'), 11, 2]])
    expect((await ctx.sessionQuery.readUsage({})).rows.map(row => row.sessionId)).toEqual([SessionId('fork')])
  })

  it('re-derives a session\'s rows when its stored log no longer extends the indexed prefix', async () => {
    const { ctx, persistence } = await persistedContext()
    await persistence.create(header('repaired', { cwd: '/work' }))
    await persistence.append(SessionId('repaired'), new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).endTurn(1).events)
    expect((await ctx.sessionQuery.readUsage({})).rows).toHaveLength(1)

    // A crash-repair rewrite: the stored log is shorter and carries another text, so the indexed boundary is gone.
    MemoryPersistence.replace(SessionId('repaired'), new Log().user('other').turn(1).step(1, 1, 'openai', 'gpt', T1).events)
    const page = await ctx.sessionQuery.readUsage({})
    expect(page.rows).toHaveLength(1)
    expect(page.rows[0]).toMatchObject({ provider: 'openai', inputTokens: 100 })
  })

  it.each([
    ['unreadable text', '{not json'],
    ['a JSON null', 'null'],
    ['a JSON scalar', '7'],
    ['a non-object chunk', '{"pendingChunk":1,"openCalls":[],"route":null}'],
    ['non-entry calls', '{"pendingChunk":null,"openCalls":{},"route":null}'],
    ['a non-object route', '{"pendingChunk":null,"openCalls":[],"route":"deepseek"}'],
  ])('reads a stored fold state that is %s as never folded', async (_label, stored) => {
    const ctx = await context()
    const session = ctx.sessions.create(SessionId('a'), { seed: new Log().user('hi').turn(1).step(1, 1, 'deepseek', 'chat', T0).endTurn(1).events })
    expect((await ctx.sessionQuery.readUsage({})).rows).toHaveLength(1)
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
    expect(page.rows.map(row => [row.turn, row.family === 'llm' ? row.inputTokens : 0])).toEqual([[1, 10], [2, 100]])
    expect(page.pendingSessions).toBe(0)
  })
})
