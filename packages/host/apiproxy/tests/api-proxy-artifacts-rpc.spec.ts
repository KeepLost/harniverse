/**
 * Artifact paging carrier paths of the host ApiProxy: `artifacts.read` pages
 * a spilled tool result through `ctx.spillStore` under the session's live
 * Agent fence, forwards the continuation cursor and the caller's signal, and
 * clamps the page budget; an unknown session, an absent store, and a refused
 * page answer their own error codes. The gateway service publishes the face a
 * carrier wraps.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { SpillStore } from '@deepseek-ai/dsh-spill'
import type { ArtifactsApi, RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api'
import ApiProxyService, { createApiProxy, toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'

/** The opaque locator a tool result's artifact carries. */
const LOCATOR = 'spill://session-hash/grep-66.txt'

async function harness(withStore: boolean): Promise<{
  ctx: Context
  session: Session
  /** The programmed store read; it records every page request the gateway sends. */
  read: Mock<SpillStore['readText']>
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(AgentRegistry)
  // An empty persistence listing keeps unknown ids on the session-not-found
  // branch of the cold-resume fence (attached sessions never read it).
  ctx.provide('sessionPersistence', {
    list: async () => [],
    locate: () => undefined,
  } as never)
  const read = vi.fn<SpillStore['readText']>()
  if (withStore) ctx.provide('spillStore', { readText: read } as never)
  const session = ctx.sessions.create()
  const agent = {
    id: session.id,
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle',
    ctx,
  } as Agent
  ctx.agents.register(agent)
  return { ctx, session, read }
}

/** The composed proxy's artifacts face; one proxy per context. */
function artifactsFace(ctx: Context): ArtifactsApi {
  const proxy = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
  if (proxy.artifacts === undefined) throw new Error('composed proxy did not expose the artifacts face')
  return proxy.artifacts
}

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`artifacts-rpc-${String(nextRpc++)}`), payload }
}

describe('artifacts.read', () => {
  it('reads a first page at the 50_000-character budget with no cursor on either side', async () => {
    const { ctx, session, read } = await harness(true)
    read.mockResolvedValue({ text: 'Found 9 of 42 matches' })

    const page = await artifactsFace(ctx).read(request({ sessionId: session.id, locator: LOCATOR }))
    expect(page.result).toEqual({ ok: true, value: { text: 'Found 9 of 42 matches' } })
    expect(read).toHaveBeenCalledTimes(1)
    const input = read.mock.calls[0]?.[0]
    expect(input?.locator).toBe(LOCATOR)
    expect(input?.maxChars).toBe(50_000)
    // A first page carries no cursor key at all, and the store gets a live signal.
    expect([...Object.keys(input ?? {})].sort()).toEqual(['locator', 'maxChars', 'signal'])
    expect(input?.signal).toBeInstanceOf(AbortSignal)
    expect(input?.signal.aborted).toBe(false)
  })

  it('forwards a continuation cursor and returns the next one', async () => {
    const { ctx, session, read } = await harness(true)
    read.mockResolvedValue({ text: 'Line 130: export function searchCardModel', nextCursor: '4200' })

    const page = await artifactsFace(ctx).read(request({ sessionId: session.id, locator: LOCATOR, cursor: '2100' }))
    expect(page.result).toEqual({
      ok: true,
      value: { text: 'Line 130: export function searchCardModel', nextCursor: '4200' },
    })
    expect(read.mock.calls[0]?.[0]).toMatchObject({ locator: LOCATOR, cursor: '2100' })
  })

  it('passes a smaller budget through and clamps a larger one to 50_000 characters', async () => {
    const { ctx, session, read } = await harness(true)
    read.mockResolvedValue({ text: '' })
    const artifacts = artifactsFace(ctx)

    await artifacts.read(request({ sessionId: session.id, locator: LOCATOR, maxChars: 5_000_000 }))
    expect(read.mock.calls[0]?.[0]?.maxChars).toBe(50_000)

    await artifacts.read(request({ sessionId: session.id, locator: LOCATOR, maxChars: 1_200 }))
    expect(read.mock.calls[1]?.[0]?.maxChars).toBe(1_200)
  })

  it('hands the store the caller\'s signal, so a cancelled read ends with the store\'s own refusal', async () => {
    const { ctx, session, read } = await harness(true)
    const abort = new AbortController()
    abort.abort(new Error('viewer navigated away'))
    read.mockImplementation(async (input) => {
      expect(input.signal).toBe(abort.signal)
      input.signal.throwIfAborted()
      return { text: 'unreachable: the read was cancelled before the store answered' }
    })

    const cancelled = await artifactsFace(ctx).read(request({ sessionId: session.id, locator: LOCATOR }), abort.signal)
    expect(cancelled.result).toEqual({
      ok: false,
      error: { code: 'artifact-unavailable', message: 'viewer navigated away', details: {} },
    })
  })

  it('answers session-not-found for an unknown session before touching the store', async () => {
    const { ctx, read } = await harness(true)

    const unknown = await artifactsFace(ctx).read(request({ sessionId: SessionId('session-none'), locator: LOCATOR }))
    expect(unknown.result).toEqual({
      ok: false,
      error: { code: 'session-not-found', message: expect.any(String), details: { sessionId: 'session-none' } }, // oxlint-disable-line typescript/no-unsafe-assignment
    })
    expect(read).not.toHaveBeenCalled()
  })

  it('answers artifact-unavailable without a spill store', async () => {
    const { ctx, session } = await harness(false)

    const absent = await artifactsFace(ctx).read(request({ sessionId: session.id, locator: LOCATOR }))
    expect(absent.result).toEqual({
      ok: false,
      error: { code: 'artifact-unavailable', message: 'artifact storage is unavailable in this deployment', details: {} },
    })
  })

  it('answers artifact-unavailable with a refused page\'s message, for an Error and a raw reason alike', async () => {
    const { ctx, session, read } = await harness(true)
    const artifacts = artifactsFace(ctx)
    read.mockResolvedValue({ text: 'first page' })
    await artifacts.read(request({ sessionId: session.id, locator: LOCATOR }))

    read.mockRejectedValueOnce(new Error(`locator "${LOCATOR}" names no stored artifact`))
    const missing = await artifacts.read(request({ sessionId: session.id, locator: LOCATOR }))
    expect(missing.result).toEqual({
      ok: false,
      error: { code: 'artifact-unavailable', message: `locator "${LOCATOR}" names no stored artifact`, details: {} },
    })

    read.mockRejectedValueOnce('artifact root vanished')
    const raw = await artifacts.read(request({ sessionId: session.id, locator: LOCATOR }))
    expect(raw.result).toEqual({
      ok: false,
      error: { code: 'artifact-unavailable', message: 'artifact root vanished', details: {} },
    })
  })
})

describe('gateway service artifact face', () => {
  it('publishes the face a carrier wraps, so a read reaches the session fence instead of the no-face fallback', async () => {
    const { ctx } = await harness(false)
    const service = new ApiProxyService(ctx, ApiProxyService.Config({}))

    const response = await toFetchHandler(service).fetch('http://dsh.internal/api/artifacts.read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'r-artifacts', method: 'artifacts.read',
        payload: { sessionId: 'session-none', locator: LOCATOR },
      }),
    })
    expect(await response.json()).toMatchObject({
      rpcId: 'r-artifacts',
      result: { ok: false, error: { code: 'session-not-found' } },
    })
  })
})
