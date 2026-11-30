/** The QQ platform descriptor: declared fields, credential validation through the token endpoint, and per-app mounting. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ChatAdapters, { ChatAdapterError } from '@deepseek-ai/dsh-chat-adapter'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import CredentialsLocal from '@deepseek-ai/dsh-credentials-local'
import { internals, qqDescriptor } from '../src/platform.ts'
import { APP_ID, SECRET } from './fixtures/qq.ts'

const TOKEN_PATH = '/app/getAppAccessToken'
const originals = { fetch: internals.fetch, createSocket: internals.createSocket }
const roots: string[] = []

afterEach(async () => {
  internals.fetch = originals.fetch
  internals.createSocket = originals.createSocket
  vi.useRealTimers()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** Install a fake platform and record the origin of every request. */
type Script = { body?: unknown; status?: number } | { throws: Error }

function serve(): { origins: string[]; script: (key: string, ...answers: Script[]) => void } {
  const origins: string[] = []
  const scripts = new Map<string, Script[]>()
  const calls: Array<{ origin: string; path: string; json?: unknown }> = []
  internals.fetch = async (input, init) => {
    const json = typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined
    calls.push({ origin: input.origin, path: input.pathname, ...(json === undefined ? {} : { json }) })
    origins.push(input.origin)
    const queue = scripts.get(`${init.method ?? 'GET'} ${input.pathname}`)
    const answer = queue === undefined ? undefined : queue.length > 1 ? queue.shift() : queue[0]
    if (answer !== undefined && 'throws' in answer) throw answer.throws
    if (answer !== undefined) return Response.json(answer.body ?? {}, { status: answer.status ?? 200 })
    if (input.origin === 'https://bots.qq.com') return Response.json({ access_token: 't-1', expires_in: 7_200 })
    if (input.pathname === '/users/@me') return Response.json({ id: '3404', username: '群pro测试机器人' })
    if (input.pathname === '/gateway') return Response.json({ url: 'wss://api.sgroup.qq.com/websocket' })
    if (input.pathname.endsWith('/messages')) return Response.json({ id: 'ROBOT1.0_sent', echoed: json })
    return Response.json({})
  }
  return {
    origins,
    script: (key, ...answers) => { scripts.set(key, answers) },
  }
}

async function failure(promise: Promise<unknown>): Promise<ChatAdapterError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ChatAdapterError)
  return error as ChatAdapterError
}

const signal = (): AbortSignal => new AbortController().signal

describe('descriptor', () => {
  it('declares the QQ platform and its three fields', () => {
    expect(qqDescriptor.platform).toBe('qq')
    expect(qqDescriptor.label).toBe('QQ')
    expect(qqDescriptor.fields.map(field => [field.key, field.secret, field.required])).toEqual([
      ['appId', false, true], ['appSecret', true, true], ['sandbox', false, false],
    ])
    expect(qqDescriptor.fields[2]?.options).toEqual([
      { value: 'production', label: '正式环境' }, { value: 'sandbox', label: '沙箱环境' },
    ])
  })
})

describe('probe', () => {
  it('fetches a token with the typed secret and resolves the bot name', async () => {
    const { origins } = serve()
    expect(await qqDescriptor.probe({ appId: APP_ID, appSecret: SECRET }, signal())).toEqual({
      botId: APP_ID, displayName: '群pro测试机器人',
    })
    expect(origins).toEqual(['https://bots.qq.com', 'https://api.sgroup.qq.com'])
  })

  it('falls back to the app id when the bot has no name', async () => {
    const { script } = serve()
    script('GET /users/@me', { body: { id: '1', username: '' } }, { body: { id: '1' } })
    expect((await qqDescriptor.probe({ appId: APP_ID, appSecret: SECRET }, signal())).displayName).toBe(APP_ID)
    expect((await qqDescriptor.probe({ appId: APP_ID, appSecret: SECRET }, signal())).displayName).toBe(APP_ID)
  })

  it('trims the typed values and selects the sandbox origin', async () => {
    const { origins } = serve()
    await qqDescriptor.probe({ appId: ` ${APP_ID} `, appSecret: ` ${SECRET}\n`, sandbox: ' sandbox ' }, signal())
    expect(origins.at(-1)).toBe('https://sandbox.api.sgroup.qq.com')
    await qqDescriptor.probe({ appId: APP_ID, appSecret: SECRET, sandbox: 'production' }, signal())
    expect(origins.at(-1)).toBe('https://api.sgroup.qq.com')
  })

  it.each([
    [{}], [{ appId: '' }], [{ appId: 'app_1' }], [{ appId: '1234' }], [{ appId: '1'.repeat(21) }],
  ])('refuses malformed AppID input %j before any request', async (values) => {
    const { origins } = serve()
    const failed = await failure(qqDescriptor.probe({ ...values, appSecret: SECRET }, signal()))
    expect(failed.code).toBe('auth-failed')
    expect(failed.message).toBe('chat-adapter(qq): the value is not a QQ AppID')
    expect(origins).toEqual([])
  })

  it.each([[{}], [{ appSecret: '' }], [{ appSecret: '   ' }]])('refuses a missing AppSecret %j before any request', async (values) => {
    const { origins } = serve()
    const failed = await failure(qqDescriptor.probe({ appId: APP_ID, ...values }, signal()))
    expect(failed.code).toBe('auth-failed')
    expect(failed.message).toBe('chat-adapter(qq): the AppSecret is empty')
    expect(origins).toEqual([])
  })

  it('refuses an environment outside the declared choices before any request', async () => {
    const { origins } = serve()
    const failed = await failure(qqDescriptor.probe({ appId: APP_ID, appSecret: SECRET, sandbox: 'https://evil.example' }, signal()))
    expect(failed.code).toBe('network')
    expect(failed.message).toBe('chat-adapter(qq): the environment is not a supported choice')
    expect(origins).toEqual([])
  })

  it('classifies rejected app credentials as auth-failed without echoing the secret', async () => {
    const { script } = serve()
    script(`POST ${TOKEN_PATH}`, { status: 400, body: { code: 100037, errmsg: 'invalid appid' } })
    const failed = await failure(qqDescriptor.probe({ appId: APP_ID, appSecret: SECRET }, signal()))
    expect(failed.code).toBe('auth-failed')
    expect(`${failed.message} ${failed.cause instanceof Error ? failed.cause.message : ''}`).not.toContain(SECRET)
  })

  it('classifies an unreachable platform as network without echoing the secret', async () => {
    const { script } = serve()
    script(`POST ${TOKEN_PATH}`, { throws: new TypeError('fetch failed') })
    const failed = await failure(qqDescriptor.probe({ appId: APP_ID, appSecret: SECRET }, signal()))
    expect(failed.code).toBe('network')
    expect(`${failed.message} ${failed.cause instanceof Error ? failed.cause.message : ''}`).not.toContain(SECRET)
  })

  it('reports a refused identity read with the platform sentence', async () => {
    const { script } = serve()
    script('GET /users/@me', { status: 403, body: { code: 11253, message: 'no permission' } })
    const failed = await failure(qqDescriptor.probe({ appId: APP_ID, appSecret: SECRET }, signal()))
    expect(failed.code).toBe('network')
    expect(failed.message).toContain('no permission')
  })

  it('stops waiting with the caller signal while the shared token request keeps its own deadline', async () => {
    const seen: AbortSignal[] = []
    internals.fetch = (_input, init) => {
      seen.push(init.signal as AbortSignal)
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')) }, { once: true })
      })
    }
    const controller = new AbortController()
    const probing = failure(qqDescriptor.probe({ appId: APP_ID, appSecret: SECRET }, controller.signal))
    await vi.waitFor(() => { expect(seen).toHaveLength(1) })
    controller.abort()
    expect((await probing).code).toBe('network')
    expect(seen[0]?.aborted).toBe(false)
  })
})

async function scope(credentials: Record<string, string>): Promise<Context> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-qq-descriptor-'))
  roots.push(root)
  const path = join(root, 'credentials.yaml')
  await writeFile(path, Object.entries(credentials).map(([key, value]) => `${key}: ${value}\n`).join(''), { mode: 0o600 })
  const ctx = new Context()
  await ctx.plugin(CredentialsLocal, { path, watch: false })
  await ctx.plugin(ChatAdapters)
  return ctx
}

describe('mount', () => {
  it('registers one adapter whose secret resolves through the secret reference', async () => {
    const { origins } = serve()
    const ctx = await scope({ QQ_MAIN: SECRET })
    await qqDescriptor.mount(ctx, { values: { appId: APP_ID }, secretRefs: { appSecret: 'QQ_MAIN' } })
    expect(ctx.chatAdapters.list().map(adapter => `${adapter.platform}:${adapter.botId}`)).toEqual([`qq:${APP_ID}`])
    await ctx.chatAdapters.get('qq', APP_ID)!.send({ kind: 'direct', chatId: 'u1' }, { text: 'hi' })
    expect(origins[0]).toBe('https://bots.qq.com')
    expect(origins.at(-1)).toBe('https://api.sgroup.qq.com')
    await ctx.fiber.dispose()
  })

  it('uses the sandbox origin and trims the AppID', async () => {
    const { origins } = serve()
    const ctx = await scope({ QQ_MAIN: SECRET })
    await qqDescriptor.mount(ctx, { values: { appId: ` ${APP_ID} `, sandbox: 'sandbox' }, secretRefs: { appSecret: 'QQ_MAIN' } })
    expect(ctx.chatAdapters.get('qq', APP_ID)).toBeDefined()
    await ctx.chatAdapters.get('qq', APP_ID)!.send({ kind: 'direct', chatId: 'u1' }, { text: 'hi' })
    expect(origins.at(-1)).toBe('https://sandbox.api.sgroup.qq.com')
    await ctx.fiber.dispose()
  })

  it('resolves the secret again at every token fetch, so a rotated credential applies', async () => {
    serve()
    vi.useFakeTimers({ toFake: ['Date'] })
    const secrets: string[] = []
    internals.fetch = async (input, init) => {
      const json = JSON.parse(init.body as string) as { clientSecret?: string }
      if (input.pathname === TOKEN_PATH) {
        secrets.push(json.clientSecret ?? '')
        return Response.json({ access_token: `t-${String(secrets.length)}`, expires_in: 7_200 })
      }
      return Response.json({ id: 'ROBOT1.0_sent' })
    }
    const ctx = await scope({ QQ_MAIN: SECRET })
    await qqDescriptor.mount(ctx, { values: { appId: APP_ID }, secretRefs: { appSecret: 'QQ_MAIN' } })
    const adapter = ctx.chatAdapters.get('qq', APP_ID)!
    await adapter.send({ kind: 'direct', chatId: 'u1' }, { text: 'first token' })
    await ctx.credentials.set(credentialRef('QQ_MAIN'), 'rotated')
    vi.setSystemTime(Date.now() + 7_200_000)
    await adapter.send({ kind: 'direct', chatId: 'u1' }, { text: 'fresh token' })
    expect(secrets).toEqual([SECRET, 'rotated'])
    await ctx.fiber.dispose()
  })

  it('replaces a rejected token once, and stops with auth-failed when the platform keeps refusing it', async () => {
    const { script, origins } = serve()
    script('POST /v2/users/u1/messages', { status: 401 }, { status: 401 })
    const ctx = await scope({ QQ_MAIN: SECRET })
    await qqDescriptor.mount(ctx, { values: { appId: APP_ID }, secretRefs: { appSecret: 'QQ_MAIN' } })
    const refused = await failure(ctx.chatAdapters.get('qq', APP_ID)!.send({ kind: 'direct', chatId: 'u1' }, { text: 'hi' }))
    expect(refused.code).toBe('auth-failed')
    expect(origins.filter(origin => origin === 'https://bots.qq.com')).toEqual(['https://bots.qq.com', 'https://bots.qq.com'])
    await ctx.fiber.dispose()
  })

  it('removes the adapter when the scope that mounted it is disposed', async () => {
    serve()
    const ctx = await scope({ QQ_MAIN: SECRET })
    const fiber = await ctx.plugin({
      inject: ['chatAdapters', 'credentials'],
      apply: (inner: Context) => qqDescriptor.mount(inner, { values: { appId: APP_ID }, secretRefs: { appSecret: 'QQ_MAIN' } }),
    })
    expect(ctx.chatAdapters.get('qq', APP_ID)).toBeDefined()
    await fiber.dispose()
    expect(ctx.chatAdapters.get('qq', APP_ID)).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('fails the mount without a secret reference, with an unset secret, a malformed AppID, or an unknown environment', async () => {
    serve()
    const ctx = await scope({ QQ_MAIN: SECRET })
    const secretRefs = { appSecret: 'QQ_MAIN' }
    const noSecretRef = { values: { appId: APP_ID }, secretRefs: {} }
    await expect(qqDescriptor.mount(ctx, noSecretRef)).rejects.toThrow('chat-adapter-qq: the managed bot has no appSecret credential')
    const missingSecret = { values: { appId: APP_ID }, secretRefs: { appSecret: 'QQ_MISSING' } }
    await expect(qqDescriptor.mount(ctx, missingSecret)).rejects.toThrow('credential QQ_MISSING is unset')
    await expect(qqDescriptor.mount(ctx, { values: { appId: 'nope' }, secretRefs })).rejects.toThrow('"nope" is not a QQ AppID')
    await expect(qqDescriptor.mount(ctx, { values: {}, secretRefs })).rejects.toThrow('"" is not a QQ AppID')
    const stage = { values: { appId: APP_ID, sandbox: 'stage' }, secretRefs }
    await expect(qqDescriptor.mount(ctx, stage)).rejects.toThrow('the environment is not a supported choice')
    expect(ctx.chatAdapters.list()).toEqual([])
    await ctx.fiber.dispose()
  })

  it('rejects a second mount of the same app', async () => {
    serve()
    const ctx = await scope({ QQ_MAIN: SECRET })
    const bot = { values: { appId: APP_ID }, secretRefs: { appSecret: 'QQ_MAIN' } }
    await qqDescriptor.mount(ctx, bot)
    await expect(qqDescriptor.mount(ctx, bot)).rejects.toThrow(`qq:${APP_ID} is already registered`)
    await ctx.fiber.dispose()
  })
})
