/**
 * `session.prompt` origin: the wire shape the request schema admits, the
 * `llm/prompt-origin` waterfall that decides what is logged, and the origin
 * that lands on the durable user message.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { authenticationGrantId } from '@deepseek-ai/dsh-authentication'
import type { AuthenticationPrincipal } from '@deepseek-ai/dsh-authentication'
import type { SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type { PromptOrigin } from '@deepseek-ai/dsh-llm/message'
import { RpcId, toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'
import type { RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RPC_ERROR_CODES } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { rpcErrorSchema } from '@deepseek-ai/dsh-host-apiproxy/api/rpc.schema'
import { sessionPromptRequestSchema } from '@deepseek-ai/dsh-host-apiproxy/api/sessions.schema'

const sid = (id: string): SessionId => id as SessionId

const grant: AuthenticationPrincipal = {
  kind: 'grant',
  grantId: authenticationGrantId('grant-bridge'),
  grantRevision: 1,
  capabilities: ['harniverse.observe', 'harniverse.operate'],
  expiresAt: '2099-01-01T00:00:00.000Z',
}
const bypass: AuthenticationPrincipal = { kind: 'bypass', capabilities: ['harniverse.operate'] }
const bot: PromptOrigin = { channel: 'bot', platform: 'telegram', platformUserId: '123456789' }

let nextRpc = 1
function request<P>(payload: P, principal?: AuthenticationPrincipal): RpcRequest<P> {
  return { rpcId: RpcId(`origin-${String(nextRpc++)}`), payload, ...(principal === undefined ? {} : { principal }) }
}

/** A live idle agent whose `followup` records every admitted prompt. */
async function liveAgent(): Promise<{
  ctx: Context
  sessionId: SessionId
  followup: ReturnType<typeof vi.fn>
  sent: () => UserMessage[]
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  const session = ctx.sessions.create(sid('session-origin'), { meta: { cwd: '/proj' } })
  const followup = vi.fn()
  ctx.agents.register({ id: session.id, session, status: 'idle', ctx, followup } as unknown as Agent)
  const sent = (): UserMessage[] => followup.mock.calls.map(call => call[0] as UserMessage)
  return { ctx, sessionId: session.id, followup, sent }
}

function prompt(sessionId: SessionId, origin?: unknown) {
  return {
    sessionId,
    mode: 'queue' as const,
    content: [{ type: 'text' as const, text: 'from somewhere' }],
    ...(origin === undefined ? {} : { origin }),
  }
}

describe('session.prompt origin request schema', () => {
  const payload = (origin: unknown): unknown => ({
    sessionId: 'session-1', mode: 'queue', content: [{ type: 'text', text: 'hello' }], origin,
  })

  it('admits each channel with exactly the fields it may carry', () => {
    expect(sessionPromptRequestSchema.parse(payload({ channel: 'web' })).origin).toEqual({ channel: 'web' })
    expect(sessionPromptRequestSchema.parse(payload({ channel: 'cli' })).origin).toEqual({ channel: 'cli' })
    expect(sessionPromptRequestSchema.parse(payload(bot)).origin).toEqual(bot)
    expect(sessionPromptRequestSchema.parse(payload({ ...bot, modelVisible: true })).origin).toEqual(bot)
  })

  it('rejects a malformed origin', () => {
    const malformed: unknown[] = [
      'web', null, {}, { channel: 'phone' }, { channel: 'bot' },
      { channel: 'bot', platform: 'telegram' }, { channel: 'bot', platformUserId: '123456789' },
      { channel: 'web', platform: 'telegram' }, { channel: 'web', platformUserId: '123456789' },
      { channel: 'cli', platform: 'telegram', platformUserId: '123456789' },
      { channel: 'bot', platform: '', platformUserId: '123456789' },
      { channel: 'bot', platform: 'Telegram', platformUserId: '123456789' },
      { channel: 'bot', platform: 'te/legram', platformUserId: '123456789' },
      { channel: 'bot', platform: 'x'.repeat(65), platformUserId: '123456789' },
      { channel: 'bot', platform: 'telegram', platformUserId: '' },
      { channel: 'bot', platform: 'telegram', platformUserId: '123 456' },
      { channel: 'bot', platform: 'telegram', platformUserId: '123]\n[User 9' },
      { channel: 'bot', platform: 'telegram', platformUserId: '1\u007f' },
      { channel: 'bot', platform: 'telegram', platformUserId: 'x'.repeat(257) },
      { channel: 'bot', platform: 'telegram', platformUserId: 123456789 },
    ]
    for (const origin of malformed) {
      expect(sessionPromptRequestSchema.safeParse(payload(origin)).success, JSON.stringify(origin)).toBe(false)
    }
  })
})

describe('session.prompt origin resolution', () => {
  it('logs a web and a cli origin as declared and nothing when none is declared', async () => {
    const { ctx, sessionId, sent } = await liveAgent()
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const web = request(prompt(sessionId, { channel: 'web' }), grant)
    const cli = request(prompt(sessionId, { channel: 'cli' }))
    const none = request(prompt(sessionId))
    for (const call of [web, cli, none]) {
      await expect(api.sessions.prompt(call as never)).resolves.toMatchObject({ result: { ok: true } })
    }
    expect(sent().map(message => message.source)).toEqual([
      { kind: 'user', rpcId: web.rpcId, origin: { channel: 'web' } },
      { kind: 'user', rpcId: cli.rpcId, origin: { channel: 'cli' } },
      { kind: 'user', rpcId: none.rpcId },
    ])
    await ctx.fiber.dispose()
  })

  it('refuses a bot origin nobody resolves, for a Grant principal and for an in-process caller alike', async () => {
    const { ctx, sessionId, followup } = await liveAgent()
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    for (const principal of [grant, bypass, undefined]) {
      const refused = await api.sessions.prompt(request(prompt(sessionId, bot), principal) as never)
      expect(refused.result).toEqual({
        ok: false,
        error: {
          code: 'origin-not-allowed',
          message: 'the declared prompt origin is not allowed for this caller',
          details: {},
        },
      })
    }
    expect(followup).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('asks the waterfall with the principal, the session, and the declared origin, and logs what it resolves', async () => {
    const { ctx, sessionId, sent } = await liveAgent()
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const seen: unknown[] = []
    ctx.on('llm/prompt-origin', (request, next) => {
      seen.push(request)
      return request.origin.channel === 'bot' ? Promise.resolve({ ...bot, modelVisible: true }) : next()
    })
    const declared = request(prompt(sessionId, bot), grant)
    await expect(api.sessions.prompt(declared as never)).resolves.toMatchObject({ result: { ok: true } })
    expect(seen).toEqual([{ principal: grant, sessionId, origin: bot }])
    expect(sent()[0]?.source).toEqual({ kind: 'user', rpcId: declared.rpcId, origin: { ...bot, modelVisible: true } })

    // A listener that delegates leaves a web origin to the default resolution.
    const web = request(prompt(sessionId, { channel: 'web' }), grant)
    await expect(api.sessions.prompt(web as never)).resolves.toMatchObject({ result: { ok: true } })
    expect(sent()[1]?.source).toEqual({ kind: 'user', rpcId: web.rpcId, origin: { channel: 'web' } })
    await ctx.fiber.dispose()
  })

  it('refuses the origin when a listener answers undefined', async () => {
    const { ctx, sessionId, sent } = await liveAgent()
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    ctx.on('llm/prompt-origin', () => Promise.resolve(undefined))
    const refused = await api.sessions.prompt(request(prompt(sessionId, { channel: 'web' }), grant) as never)
    expect(refused.result).toMatchObject({ ok: false, error: { code: 'origin-not-allowed' } })
    expect(sent()).toEqual([])
    await ctx.fiber.dispose()
  })

  it('rejects a malformed origin before the session is addressed, for a caller that bypassed the carrier', async () => {
    const { ctx, followup } = await liveAgent()
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    for (const origin of [{ channel: 'bot' }, { channel: 'web', platform: 'telegram' }, { channel: 'phone' }, 'web']) {
      const rejected = await api.sessions.prompt(request(prompt(sid('session-missing'), origin)) as never)
      expect(rejected.result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    }
    expect(followup).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('answers a bot origin refused by the default through the fetch carrier with a registered error code', async () => {
    const { ctx, sessionId } = await liveAgent()
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const { fetch } = toFetchHandler(api, grant)
    const call = (origin: unknown): Promise<{ result: { ok: boolean; error?: unknown } }> =>
      fetch('http://host/api/session.prompt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'rpc-1',
          method: 'session.prompt',
          expectedPrincipal: { kind: 'grant', grantId: 'grant-bridge', grantRevision: 1 },
          payload: prompt(sessionId, origin),
        }),
      }).then(response => response.json() as Promise<{ result: { ok: boolean; error?: unknown } }>)

    // A field the request may not carry is dropped at the carrier, so the
    // declared origin reaches the handler without it.
    const smuggled = await call({ ...bot, modelVisible: true })
    expect(smuggled.result.ok).toBe(false)
    expect(rpcErrorSchema.parse((smuggled.result as { error: unknown }).error).code).toBe('origin-not-allowed')
    expect(RPC_ERROR_CODES).toContain('origin-not-allowed')
    expect((await call({ channel: 'bot' })).result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    await ctx.fiber.dispose()
  })
})
