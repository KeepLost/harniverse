/**
 * Host usage.read / usage.summary projection: payload and signal pass-through,
 * the typed refusals of the ledger mapped onto wire errors, cancellation, and
 * the request schemas an external program meets at the carrier.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import type { SessionUsageReadPage, SessionUsageSummaryPage } from '@deepseek-ai/dsh-session-query'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'
import { authenticationGrantId } from '@deepseek-ai/dsh-authentication'
import type { AuthenticationPrincipal } from '@deepseek-ai/dsh-authentication'
import type { ApiProxy } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { RpcRequest } from '../src/api/rpc.ts'
import type { UsageStreamFrame } from '../src/api/usage.ts'
import { toFetchHandler } from '../src/fetch/handler.ts'
import { usageReadRequestSchema, usageReadValueSchema, usageSummaryRequestSchema, usageSummaryValueSchema } from '../src/api/usage.schema.ts'

const defaults = { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' }

const page: SessionUsageReadPage = {
  rows: [
    {
      family: 'attempt', sessionId: SessionId('a'), seq: 3, time: 3000, turn: 1, step: 1,
      provider: 'deepseek', model: 'chat', api: 'openai-completions', endpoint: 'https://api.deepseek.com',
      attempt: 1, outcome: 'success', status: 200, code: '', durationMs: 900, requestBytes: 420, retryAfterMs: null,
      parentSessionId: null, origin: null, delegationDepth: null, agentProfile: null,
    },
    {
      family: 'llm', sessionId: SessionId('a'), seq: 4, time: 4000, turn: 1, step: 1, kind: 'step',
      provider: 'deepseek', model: 'chat', inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      finish: 'stop', attempts: 1, retries: 0, ttftMs: 300, decodeMs: null, durationMs: 900, code: '', status: null, endpoint: 'https://api.deepseek.com',
      params: null, parentSessionId: null, origin: null, delegationDepth: null, agentProfile: null,
    },
  ],
  deletions: [],
  pendingSessions: 0,
}

const summary: SessionUsageSummaryPage = {
  family: 'llm',
  rows: [{ model: 'chat', requests: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: 4000, lastTime: 4000 }],
  totals: {
    requests: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    firstTime: 4000, lastTime: 4000,
  },
  pendingSessions: 0,
}

async function baseContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  return ctx
}

function refusal(code: SessionQueryError['code'], message = `refused: ${code}`): SessionQueryError {
  return new SessionQueryError(message, code)
}

describe('usage.read', () => {
  it('passes the payload and signal to the ledger and answers the page', async () => {
    const ctx = await baseContext()
    const readUsage = vi.fn((_request: unknown, _exec?: { signal?: AbortSignal }) => Promise.resolve(page))
    ctx.provide('sessionQuery', { readUsage } as never)
    const controller = new AbortController()

    const response = await createApiProxy(ctx, defaults).usage!.read(
      { rpcId: RpcId('usage-1'), payload: { after: 'cursor', limit: 5, family: 'llm' } },
      controller.signal,
    )

    expect(response.result).toEqual({ ok: true, value: page })
    expect(readUsage).toHaveBeenCalledWith({ after: 'cursor', limit: 5, family: 'llm' }, { signal: controller.signal })
  })

  it('reports a deployment without the session-query service as unavailable', async () => {
    const ctx = await baseContext()
    const response = await createApiProxy(ctx, defaults).usage!.read({ rpcId: RpcId('usage-2'), payload: {} })
    expect(response.result).toMatchObject({ ok: false, error: { code: 'usage-unavailable' } })
  })

  it('maps a provider without a ledger, a refused request, and an internal failure', async () => {
    const ctx = await baseContext()
    ctx.provide('sessionQuery', {
      readUsage: vi.fn()
        .mockRejectedValueOnce(refusal('SESSION_QUERY_USAGE_UNAVAILABLE', 'no ledger here'))
        .mockRejectedValueOnce(refusal('SESSION_QUERY_INVALID_CURSOR', 'cursor is not a ledger position'))
        .mockRejectedValueOnce(refusal('SESSION_QUERY_INDEX_FAILED', 'boom'))
        .mockRejectedValueOnce(new Error('plain failure')),
    } as never)
    const api = createApiProxy(ctx, defaults).usage!
    expect(api).toBeDefined()

    expect((await api.read({ rpcId: RpcId('a'), payload: {} })).result)
      .toEqual({ ok: false, error: { code: 'usage-unavailable', message: 'no ledger here', details: {} } })
    expect((await api.read({ rpcId: RpcId('b'), payload: {} })).result)
      .toEqual({ ok: false, error: { code: 'usage-request-rejected', message: 'cursor is not a ledger position', details: { reason: 'SESSION_QUERY_INVALID_CURSOR' } } })
    for (const rpcId of ['c', 'd']) {
      const result = (await api.read({ rpcId: RpcId(rpcId), payload: {} })).result
      expect(result).toMatchObject({ ok: false, error: { code: 'internal' } })
      expect(result.ok ? '' : result.error.message).toContain('usage read failed: ')
    }
  })

  it('answers a cancelled read with the cancelled code', async () => {
    const ctx = await baseContext()
    const readUsage = vi.fn((_request: unknown, _exec?: { signal?: AbortSignal }) => Promise.resolve(page))
    ctx.provide('sessionQuery', { readUsage } as never)
    const controller = new AbortController()
    controller.abort()

    const response = await createApiProxy(ctx, defaults).usage!.read({ rpcId: RpcId('usage-3'), payload: {} }, controller.signal)
    expect(response.result).toEqual({ ok: false, error: { code: 'cancelled', message: 'usage read was aborted', details: {} } })
    expect(readUsage).not.toHaveBeenCalled()

    const other = await baseContext()
    other.provide('sessionQuery', { readUsage: vi.fn().mockRejectedValue(refusal('SESSION_QUERY_ABORTED')) } as never)
    const aborted = await createApiProxy(other, defaults).usage!.read({ rpcId: RpcId('usage-4'), payload: {} })
    expect(aborted.result).toEqual({ ok: false, error: { code: 'cancelled', message: 'usage read was aborted', details: {} } })
  })

  it('reads without a signal', async () => {
    const ctx = await baseContext()
    const readUsage = vi.fn((_request: unknown, _exec?: { signal?: AbortSignal }) => Promise.resolve(page))
    ctx.provide('sessionQuery', { readUsage } as never)
    const response = await createApiProxy(ctx, defaults).usage!.read({ rpcId: RpcId('usage-5'), payload: {} })
    expect(response.result).toEqual({ ok: true, value: page })
    expect(readUsage).toHaveBeenCalledWith({}, { signal: expect.any(AbortSignal) as AbortSignal })
  })
})

describe('usage.summary', () => {
  it('passes the payload to the ledger and answers the summary', async () => {
    const ctx = await baseContext()
    const summarizeUsage = vi.fn((_request: unknown, _exec?: { signal?: AbortSignal }) => Promise.resolve(summary))
    ctx.provide('sessionQuery', { summarizeUsage } as never)

    const response = await createApiProxy(ctx, defaults).usage!.summarize({ rpcId: RpcId('summary-1'), payload: { family: 'llm', by: ['model'] } })
    expect(response.result).toEqual({ ok: true, value: summary })
    expect(summarizeUsage).toHaveBeenCalledWith({ family: 'llm', by: ['model'] }, { signal: expect.any(AbortSignal) as AbortSignal })
  })

  it('reports a refused summary with the ledger bound as its reason', async () => {
    const ctx = await baseContext()
    ctx.provide('sessionQuery', { summarizeUsage: vi.fn().mockRejectedValue(refusal('SESSION_QUERY_INVALID_FILTER', 'too many groups')) } as never)
    const response = await createApiProxy(ctx, defaults).usage!.summarize({ rpcId: RpcId('summary-2'), payload: { family: 'llm' } })
    expect(response.result).toEqual({
      ok: false,
      error: { code: 'usage-request-rejected', message: 'too many groups', details: { reason: 'SESSION_QUERY_INVALID_FILTER' } },
    })
  })
})

describe('usage.read stream', () => {
  const emptyPage: SessionUsageReadPage = { rows: [], deletions: [], pendingSessions: 0 }

  it('replays the ledger from the cursor, then follows live settlements without polling', async () => {
    const ctx = await baseContext()
    const controller = new AbortController()
    const readUsage = vi.fn()
      .mockImplementationOnce(() => Promise.resolve({ ...page, nextCursor: 'cursor-1' }))
      .mockImplementationOnce(() => Promise.resolve({ ...page, nextCursor: 'cursor-2' }))
      .mockImplementationOnce(() => Promise.resolve(emptyPage))
      .mockImplementationOnce(() => Promise.resolve({ rows: [], deletions: [{ sessionId: SessionId('gone'), deletedAt: 5 }], pendingSessions: 0 }))
    ctx.provide('sessionQuery', { readUsage } as never)

    const iterator = createApiProxy(ctx, defaults).usage!.stream({ rpcId: RpcId('stream-1'), payload: {} }, controller.signal)[Symbol.asyncIterator]()
    const first = (await iterator.next()).value as RpcRequest<UsageStreamFrame>
    expect(first.payload).toMatchObject({ type: 'usage/page', page: { nextCursor: 'cursor-1' } })
    expect(readUsage).toHaveBeenLastCalledWith({}, { signal: controller.signal })
    const second = (await iterator.next()).value as RpcRequest<UsageStreamFrame>
    expect(second.payload).toMatchObject({ type: 'usage/page', page: { nextCursor: 'cursor-2' } })
    expect(readUsage).toHaveBeenLastCalledWith({ after: 'cursor-1' }, { signal: controller.signal })

    // Drained: the tail waits, and a settlement that lands — even while the
    // next page is being read — wakes it into the deletions page.
    const pending = iterator.next()
    ctx.emit('session/event', {} as never, {} as never)
    ctx.emit('session/event', {} as never, {} as never)
    const third = (await pending).value as RpcRequest<UsageStreamFrame>
    expect(third.payload).toMatchObject({ type: 'usage/page', page: { deletions: [{ sessionId: 'gone' }] } })
    expect(readUsage).toHaveBeenCalledTimes(4)
    controller.abort()
    await expect(iterator.next()).resolves.toMatchObject({ done: true })
  })

  it('names the request cursor, family, and scope in the reads it makes', async () => {
    const ctx = await baseContext()
    const readUsage = vi.fn()
      .mockImplementationOnce(() => Promise.resolve({ ...page, nextCursor: 'cursor-1' }))
      .mockImplementationOnce(() => Promise.resolve(emptyPage))
      .mockImplementationOnce(() => Promise.resolve({ ...page, restarted: true }))
    ctx.provide('sessionQuery', { readUsage } as never)
    const controller = new AbortController()

    const iterator = createApiProxy(ctx, defaults).usage!.stream({
      rpcId: RpcId('stream-2'),
      payload: { after: 'cursor-9', limit: 5, family: 'llm', sessionIds: [SessionId('a')] },
    }, controller.signal)[Symbol.asyncIterator]()
    await iterator.next()
    expect(readUsage).toHaveBeenNthCalledWith(
      1,
      { after: 'cursor-9', limit: 5, family: 'llm', sessionIds: [SessionId('a')] },
      { signal: controller.signal },
    )
    // Drained: the wake lands while the next page is being read, and the tail delivers its state.
    const pending = iterator.next()
    ctx.emit('session/event', {} as never, {} as never)
    const second = (await pending).value as RpcRequest<UsageStreamFrame>
    expect(second.payload).toMatchObject({ type: 'usage/page', page: { restarted: true } })
    expect(readUsage).toHaveBeenNthCalledWith(2, { after: 'cursor-1', limit: 5, family: 'llm', sessionIds: [SessionId('a')] }, { signal: controller.signal })
    controller.abort()
    await expect(iterator.next()).resolves.toMatchObject({ done: true })
  })

  it('fails the stream when no ledger serves the deployment', async () => {
    const ctx = await baseContext()
    const controller = new AbortController()
    const iterator = createApiProxy(ctx, defaults).usage!.stream({ rpcId: RpcId('stream-3'), payload: {} }, controller.signal)[Symbol.asyncIterator]()
    await expect(iterator.next()).rejects.toThrow(expect.objectContaining({ code: 'SESSION_QUERY_USAGE_UNAVAILABLE' }) as Error)
    controller.abort()
  })

  it('answers GET /api/usage.read with server-sent events, query parameters, and Last-Event-ID', async () => {
    const ctx = await baseContext()
    const readUsage = vi.fn()
      .mockImplementationOnce(() => Promise.resolve({ ...page, nextCursor: 'cursor-1' }))
      .mockImplementation(() => Promise.resolve(emptyPage))
    ctx.provide('sessionQuery', { readUsage } as never)
    const { fetch } = toFetchHandler(createApiProxy(ctx, defaults))

    const response = await fetch('http://dsh.internal/api/usage.read?limit=5&family=llm')
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const read = async (): Promise<string> => {
      const chunk = await reader.read()
      return chunk.value === undefined ? '' : decoder.decode(chunk.value)
    }
    // The carrier opens with the comment line and the authenticated envelope, then delivers the replayed page.
    expect(await read()).toBe(': connected\n\n')
    expect(await read()).toContain('"method":"connection.authenticated"')
    expect(await read()).toContain('"usage/page"')
    expect(readUsage).toHaveBeenNthCalledWith(1, { limit: 5, family: 'llm' }, { signal: expect.any(AbortSignal) as AbortSignal })

    // A consumer catches up from the cursor a page returned, by query param or Last-Event-ID header.
    const byParam = await fetch('http://dsh.internal/api/usage.read?after=cursor-9')
    await byParam.body!.cancel()
    expect(readUsage).toHaveBeenLastCalledWith({ after: 'cursor-9' }, { signal: expect.any(AbortSignal) as AbortSignal })
    const byHeader = await fetch('http://dsh.internal/api/usage.read', { headers: { 'last-event-id': 'cursor-8' } })
    await byHeader.body!.cancel()
    expect(readUsage).toHaveBeenLastCalledWith({ after: 'cursor-8' }, { signal: expect.any(AbortSignal) as AbortSignal })
    await reader.cancel()
  })

  it('answers GET /api/usage.read with one error frame when no ledger serves the deployment', async () => {
    const ctx = await baseContext()
    const { fetch } = toFetchHandler(createApiProxy(ctx, defaults))
    const response = await fetch('http://dsh.internal/api/usage.read')
    expect(await response.text()).toContain('"usage-unavailable"')
  })

  it('answers GET /api/usage.read with the unavailable frame when the composition mounts no usage face', async () => {
    const { fetch } = toFetchHandler({} as ApiProxy)
    const response = await fetch('http://dsh.internal/api/usage.read')
    expect(await response.text()).toContain('"usage-unavailable"')
  })

  it('refuses GET /api/usage.read query parameters the schemas do not admit', async () => {
    const ctx = await baseContext()
    const { fetch } = toFetchHandler(createApiProxy(ctx, defaults))
    expect((await fetch('http://dsh.internal/api/usage.read?limit=abc')).status).toBe(400)
    expect((await fetch('http://dsh.internal/api/usage.read?family=wire')).status).toBe(400)
  })

  it('names the session scope and principal of a GET stream in the read it makes', async () => {
    const ctx = await baseContext()
    const readUsage = vi.fn().mockImplementation(() => Promise.resolve(emptyPage))
    ctx.provide('sessionQuery', { readUsage } as never)
    const grant: AuthenticationPrincipal = {
      kind: 'grant',
      grantId: authenticationGrantId('grant-usage'),
      grantRevision: 1,
      capabilities: ['harniverse.observe'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }
    const response = await toFetchHandler(createApiProxy(ctx, defaults), grant)
      .fetch('http://dsh.internal/api/usage.read?sessionIds=a,,b')
    await response.body!.cancel()
    expect(readUsage).toHaveBeenNthCalledWith(1, { sessionIds: ['a', 'b'] }, { signal: expect.any(AbortSignal) as AbortSignal })
  })

  it('closes a GET stream at once when its request arrived already aborted', async () => {
    const ctx = await baseContext()
    const readUsage = vi.fn().mockImplementation(() => Promise.resolve(emptyPage))
    ctx.provide('sessionQuery', { readUsage } as never)
    const controller = new AbortController()
    controller.abort()
    const request = new Request('http://dsh.internal/api/usage.read', { signal: controller.signal })
    const response = await toFetchHandler(createApiProxy(ctx, defaults)).fetch(request)
    // The open-time frames go out and the stream ends: the aborted request aborts the tail before it reads.
    const text = await response.text()
    expect(text.startsWith(': connected\n\ndata: {"type":"server-request"')).toBe(true)
    expect(text).toContain('"method":"connection.authenticated"')
    expect(text).not.toContain('usage/page')
  })
})

describe('usage wire schemas', () => {
  it('accept a read and a summary payload and refuse malformed or unknown fields', () => {
    expect(usageReadRequestSchema.parse({ after: 'c', limit: 5000, family: 'vendor', sessionIds: ['a'] }))
      .toEqual({ after: 'c', limit: 5000, family: 'vendor', sessionIds: ['a'] })
    expect(usageReadRequestSchema.safeParse({ limit: 5001 }).success).toBe(false)
    expect(usageReadRequestSchema.safeParse({ sessionId: 'a' }).success).toBe(false)
    expect(usageReadRequestSchema.safeParse({ sessionIds: [] }).success).toBe(false)
    expect(usageSummaryRequestSchema.parse({ family: 'vendor', from: 1, to: 2, bucket: 'day', by: ['tool', 'ok'] }))
      .toEqual({ family: 'vendor', from: 1, to: 2, bucket: 'day', by: ['tool', 'ok'] })
    expect(usageSummaryRequestSchema.safeParse({ family: 'tokens' }).success).toBe(false)
    expect(usageSummaryRequestSchema.safeParse({ family: 'llm', by: 'model' }).success).toBe(false)
    expect(usageSummaryRequestSchema.safeParse({ family: 'llm', bucket: 'week' }).success).toBe(false)
  })

  it('admit a minute bucket, the attempt family, and its stats', () => {
    expect(usageSummaryRequestSchema.parse({ family: 'attempt', bucket: 'minute', by: ['outcome', 'status', 'code'], stats: ['durationMs'] }))
      .toEqual({ family: 'attempt', bucket: 'minute', by: ['outcome', 'status', 'code'], stats: ['durationMs'] })
    expect(usageSummaryRequestSchema.safeParse({ family: 'llm', bucket: 'week' }).success).toBe(false)
    expect(usageSummaryRequestSchema.safeParse({ family: 'llm', stats: ['nope'] }).success).toBe(false)
    expect(usageReadRequestSchema.safeParse({ family: 'wire' }).success).toBe(false)
  })

  it('validate the pages the host answers', () => {
    expect(usageReadValueSchema.parse(page)).toEqual(page)
    expect(usageReadValueSchema.parse({
      rows: [{ family: 'vendor', sessionId: 'a', seq: 3, time: 3000, turn: 1, step: 1, tool: 'web_fetch', vendor: 'http', requests: 1, ok: true, durationMs: 1000, callId: 'c', parentSessionId: null, origin: null, delegationDepth: null, agentProfile: null }],
      deletions: [{ sessionId: 'gone', deletedAt: 9 }],
      pendingSessions: 1,
      nextCursor: 'next',
      restarted: true,
    })).toMatchObject({ pendingSessions: 1, restarted: true })
    expect(usageReadValueSchema.safeParse({ rows: [], deletions: [], pendingSessions: -1 }).success).toBe(false)
    expect(usageSummaryValueSchema.parse(summary)).toEqual(summary)
    expect(usageSummaryValueSchema.parse({
      family: 'vendor',
      rows: [{ tool: 'web_search', requests: 2, firstTime: null, lastTime: null }],
      totals: { requests: 2, firstTime: null, lastTime: null },
      pendingSessions: 0,
    })).toMatchObject({ family: 'vendor' })
    expect(usageSummaryValueSchema.safeParse({ family: 'llm', rows: [], totals: { requests: 0 }, pendingSessions: 0 }).success).toBe(false)
    const lineage = { parentSessionId: null, origin: null, delegationDepth: null, agentProfile: null }
    expect(usageReadValueSchema.parse({
      rows: [
        { family: 'turn', sessionId: 'a', seq: 1, time: 1000, turn: 1, step: null, kind: 'start', finish: '', durationMs: null, ...lineage },
        { family: 'tool', sessionId: 'a', seq: 3, time: 3000, turn: 1, step: 1, tool: 'web_search', callId: 'c', ok: true, durationMs: 1000, ...lineage },
      ],
      deletions: [],
      pendingSessions: 0,
    })).toMatchObject({ rows: [{ family: 'turn' }, { family: 'tool' }] })
    expect(usageReadValueSchema.safeParse({
      rows: [{ family: 'turn', sessionId: 'a', seq: 1, time: 1000, turn: 1, step: null, kind: 'other', finish: '', durationMs: null, ...lineage }],
      deletions: [],
      pendingSessions: 0,
    }).success).toBe(false)
    const duration = { count: 2, min: 100, p50: 100, p95: 150, p99: 150, max: 150, mean: 125 }
    const attempts = {
      family: 'attempt' as const,
      rows: [{
        outcome: 'http-error' as const, status: 429, code: 'RATE_LIMIT', requests: 2, firstTime: 1000, lastTime: 2000,
        stats: { durationMs: duration },
      }],
      totals: { requests: 2, firstTime: 1000, lastTime: 2000, stats: { durationMs: duration } },
      pendingSessions: 0,
    }
    expect(usageSummaryValueSchema.parse(attempts)).toEqual(attempts)
    expect(usageSummaryValueSchema.safeParse({ ...attempts, rows: [{ outcome: 'timeout' }] }).success).toBe(false)
  })

  it('admit the cumulative snapshot request and validate its response', () => {
    expect(usageSummaryRequestSchema.parse({ cumulative: true })).toEqual({ cumulative: true })
    expect(usageSummaryRequestSchema.safeParse({ cumulative: true, from: 1 }).success).toBe(false)
    expect(usageSummaryRequestSchema.safeParse({ cumulative: false }).success).toBe(false)
    const histogram = { boundaries: [10, 25], counts: [1, 2], count: 3, sum: 90 }
    const snapshot = {
      startTime: 1000,
      pendingSessions: 1,
      counters: {
        requests: 2, attempts: 3, toolCalls: 1, turns: 1, vendorRequests: 4,
        inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 1,
      },
      histograms: { ttftMs: histogram, decodeMs: histogram, durationMs: histogram, inputTokens: histogram, outputTokens: histogram },
    }
    expect(usageSummaryValueSchema.parse(snapshot)).toEqual(snapshot)
    expect(usageSummaryValueSchema.safeParse({ ...snapshot, counters: { requests: -1 } }).success).toBe(false)
    expect(usageSummaryValueSchema.safeParse({ startTime: 1000, pendingSessions: 0, counters: snapshot.counters }).success).toBe(false)
  })
})
