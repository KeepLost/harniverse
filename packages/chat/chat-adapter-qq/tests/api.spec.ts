/** REST client: authentication headers, the one 401 retry, answer and error decoding, and the four routes. */

import { describe, expect, it } from 'vitest'
import { QqApiError } from '../src/error.ts'
import { DEFAULT_API_ORIGIN, QqApi } from '../src/api.ts'

const APP_ID = '102106848'
const GROUP = { kind: 'group', chatId: 'B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5' } as const
const USER = { kind: 'direct', chatId: 'DD8246C68EC19CAF8D2AA76941180EA4' } as const

type Answer = { body?: unknown; status?: number; headers?: Record<string, string> } | { raw: Response } | { throws: Error }

/** A fake QQ API recording every request and answering from a script; the last answer repeats. */
class FakeApi {
  readonly calls: Array<{ method: string; path: string; query: Record<string, string>; headers: Headers; json?: unknown }> = []
  private readonly scripts = new Map<string, Answer[]>()
  tokens = 0

  script(key: string, ...answers: Answer[]): void {
    this.scripts.set(key, answers)
  }

  to(path: string): Array<{ json?: unknown }> {
    return this.calls.filter(call => call.path === path)
  }

  fetch = async (input: URL, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers)
    this.calls.push({
      method: init.method ?? 'GET', path: input.pathname, query: Object.fromEntries(input.searchParams), headers,
      ...(typeof init.body === 'string' ? { json: JSON.parse(init.body) as unknown } : {}),
    })
    const queue = this.scripts.get(`${init.method ?? 'GET'} ${input.pathname}`)
    const answer: Answer | undefined = queue === undefined ? undefined : queue.length > 1 ? queue.shift() : queue[0]
    if (answer !== undefined && 'throws' in answer) throw answer.throws
    if (answer !== undefined && 'raw' in answer) return answer.raw
    if (answer !== undefined) {
      const init = { status: answer.status ?? 200, ...(answer.headers === undefined ? {} : { headers: answer.headers }) }
      return Response.json(answer.body ?? {}, init)
    }
    return this.defaults(input.pathname)
  }

  private defaults(path: string): Response {
    if (path === '/gateway') return Response.json({ url: 'wss://api.sgroup.qq.com/websocket' })
    if (path === '/users/@me') {
      return Response.json({ id: '3404886050704567073', username: '群pro测试机器人', union_openid: '9210BCC6' })
    }
    if (path.endsWith('/messages')) return Response.json({ id: 'ROBOT1.0_sent', timestamp: '2026-07-21T10:00:00+08:00' })
    if (path.endsWith('/files')) return Response.json({ file_uuid: 'u1', file_info: 'file_info_1', ttl: 300 })
    return Response.json({})
  }
}

interface Wired {
  api: QqApi
  tokens: () => number
  invalidated: () => number
}

function api(server: FakeApi, options: { token?: string; appId?: string; baseUrl?: string } = {}): Wired {
  let tokens = 0
  let invalidated = 0
  const client = new QqApi({
    appId: options.appId ?? APP_ID,
    baseUrl: options.baseUrl ?? DEFAULT_API_ORIGIN,
    token: () => { tokens += 1; return Promise.resolve(options.token ?? 'access-token') },
    invalidateToken: () => { invalidated += 1 },
    fetch: server.fetch,
  })
  return { api: client, tokens: () => tokens, invalidated: () => invalidated }
}

async function failure(promise: Promise<unknown>): Promise<QqApiError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(QqApiError)
  return error as QqApiError
}

describe('QqApi.request', () => {
  it('authenticates with the QQBot scheme and the app id header, and returns the decoded answer', async () => {
    const server = new FakeApi()
    const { api: client } = api(server)
    expect(await client.request({ method: 'POST', path: '/v2/things', json: { a: 1 }, query: { msg_id: 'm' } })).toEqual({})
    expect(server.calls[0]).toMatchObject({ method: 'POST', path: '/v2/things', query: { msg_id: 'm' }, json: { a: 1 } })
    expect(server.calls[0]?.headers.get('authorization')).toBe('QQBot access-token')
    expect(server.calls[0]?.headers.get('x-union-appid')).toBe(APP_ID)
    expect(server.calls[0]?.headers.get('content-type')).toBe('application/json')
  })

  it('replaces a rejected token once and surfaces a second 401', async () => {
    const server = new FakeApi()
    server.script('GET /v2/things', { status: 401 }, { status: 401 })
    const { api: client, tokens, invalidated } = api(server)
    expect((await failure(client.request({ method: 'GET', path: '/v2/things' }))).status).toBe(401)
    expect(tokens()).toBe(2)
    expect(invalidated()).toBe(1)
    server.script('GET /v2/things', { status: 401 }, { body: { ok: true } })
    expect(await client.request({ method: 'GET', path: '/v2/things' })).toEqual({ ok: true })
  })

  it('records a refusal with the platform code and sentence, published no', async () => {
    const server = new FakeApi()
    server.script('POST /v2/things', { status: 400, body: { code: 40034105, message: '主动消息失败, 无权限' } })
    const refused = await failure(api(server).api.request({ method: 'POST', path: '/v2/things' }))
    expect(refused).toMatchObject({ status: 400, code: 40034105, published: 'no', transport: false })
    expect(refused.message).toBe('POST /v2/things answered 400 (code 40034105: 主动消息失败, 无权限)')
  })

  it('treats a code inside a 2xx body as a refusal unless the body also carries an id', async () => {
    const server = new FakeApi()
    server.script('POST /v2/things', { body: { code: 40054007, message: 'too long' } }, { body: { code: 200, id: 'x' } })
    const { api: client } = api(server)
    expect(await failure(client.request({ method: 'POST', path: '/v2/things' }))).toMatchObject({
      status: 200, code: 40054007, published: 'no',
    })
    expect(await client.request({ method: 'POST', path: '/v2/things' })).toEqual({ code: 200, id: 'x' })
  })

  it('reports a transport failure and an unreadable answer as unknown outcomes', async () => {
    const server = new FakeApi()
    server.script('POST /v2/things', { throws: new TypeError('fetch failed') }, { raw: new Response('<html>', { status: 502 }) })
    const { api: client } = api(server)
    const lost = await failure(client.request({ method: 'POST', path: '/v2/things' }))
    expect(lost).toMatchObject({ transport: true, published: 'unknown' })
    expect(lost.cause).toBeInstanceOf(TypeError)
    expect(await failure(client.request({ method: 'POST', path: '/v2/things' }))).toMatchObject({
      transport: true, published: 'unknown', status: 502,
    })
  })

  it('leaves a 5xx without a platform code unknown, and a 5xx with one refused', async () => {
    const server = new FakeApi()
    server.script('POST /v2/things', { status: 503 }, { status: 503, body: { code: 304003, message: 'busy' } })
    const { api: client } = api(server)
    expect(await failure(client.request({ method: 'POST', path: '/v2/things' }))).toMatchObject({ status: 503, published: 'unknown' })
    expect(await failure(client.request({ method: 'POST', path: '/v2/things' }))).toMatchObject({
      status: 503, code: 304003, published: 'no',
    })
  })

  it('reads Retry-After, returns nothing on demand, and prefixes paths with the configured origin', async () => {
    const server = new FakeApi()
    server.script('POST /v2/things', { status: 429, headers: { 'retry-after': '3' } }, { status: 429, headers: { 'retry-after': '0' } })
    const { api: client } = api(server, { baseUrl: 'https://sandbox.api.sgroup.qq.com' })
    expect(await failure(client.request({ method: 'POST', path: '/v2/things' }))).toMatchObject({ status: 429, retryAfterMs: 3_000 })
    expect((await failure(client.request({ method: 'POST', path: '/v2/things' }))).retryAfterMs).toBeUndefined()
    expect(await client.request({ method: 'DELETE', path: '/v2/things', expect: 'none' })).toBeUndefined()
  })

  it('hands the caller signal and a deadline to the transport', async () => {
    const server = new FakeApi()
    const seen: Array<AbortSignal | null | undefined> = []
    server.fetch = async (_input: URL, init: RequestInit) => {
      seen.push(init.signal)
      return Response.json({})
    }
    const controller = new AbortController()
    await api(server).api.request({ method: 'GET', path: '/v2/things', signal: controller.signal, timeoutMs: 5_000 })
    expect(seen[0]?.aborted).toBe(false)
    controller.abort()
    expect(seen[0]?.aborted).toBe(true)
  })
})

describe('QqApi answer shapes', () => {
  it('decodes a scalar body, an empty body, and a code without a sentence', async () => {
    const server = new FakeApi()
    server.script(
      'GET /v2/things',
      { raw: new Response('"plain"', { status: 200 }) },
      { raw: new Response(null, { status: 200 }) },
      { status: 400, body: { code: 9 } },
    )
    const { api: client } = api(server)
    expect(await client.request({ method: 'GET', path: '/v2/things' })).toBe('plain')
    expect(await client.request({ method: 'GET', path: '/v2/things' })).toBeUndefined()
    expect((await failure(client.request({ method: 'GET', path: '/v2/things' }))).message).toBe('GET /v2/things answered 400 (code 9)')
  })

  it('reads an identity without an id and refuses a gateway answer without a url', async () => {
    const server = new FakeApi()
    server.script('GET /users/@me', { body: { username: 'x' } })
    server.script('GET /gateway', { body: { url: '' } })
    const { api: client } = api(server)
    expect(await client.self()).toEqual({ id: '', username: 'x', unionOpenid: undefined })
    expect(await failure(client.gateway())).toMatchObject({ published: 'no' })
    expect(await client.accessToken()).toBe('access-token')
  })
})

describe('QqApi routes', () => {
  it('reads the bot identity and the gateway url', async () => {
    const server = new FakeApi()
    const { api: client } = api(server)
    expect(await client.self()).toEqual({ id: '3404886050704567073', username: '群pro测试机器人', unionOpenid: '9210BCC6' })
    expect(await client.gateway()).toBe('wss://api.sgroup.qq.com/websocket')
    server.script('GET /users/@me', { body: { id: '1' } })
    expect(await client.self()).toEqual({ id: '1', username: undefined, unionOpenid: undefined })
  })

  it('posts a message to the group or the user collection and answers its id', async () => {
    const server = new FakeApi()
    const { api: client } = api(server)
    const body = { content: 'hi', msg_type: 0 as const, msg_id: 'ROBOT1.0_in', msg_seq: 1 }
    expect(await client.sendMessage(GROUP, body)).toBe('ROBOT1.0_sent')
    expect(await client.sendMessage(USER, body)).toBe('ROBOT1.0_sent')
    expect(server.calls.map(call => `${call.method} ${call.path}`)).toEqual([
      `POST /v2/groups/${GROUP.chatId}/messages`,
      `POST /v2/users/${USER.chatId}/messages`,
    ])
    expect(server.calls[0]?.json).toEqual(body)
  })

  it('refuses a message answer without an id as an unknown outcome', async () => {
    const server = new FakeApi()
    server.script('POST /v2/groups/B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5/messages', { body: { timestamp: '1' } })
    const answer = api(server).api.sendMessage(GROUP, { msg_type: 0, content: 'hi' })
    expect(await failure(answer)).toMatchObject({ status: 200, published: 'unknown' })
  })

  it('uploads a file as base64 for one chat and answers its file_info', async () => {
    const server = new FakeApi()
    const { api: client } = api(server)
    expect(await client.uploadFile(GROUP, 4, 'QUJD')).toBe('file_info_1')
    expect(await client.uploadFile(USER, 1, 'QUJD')).toBe('file_info_1')
    expect(server.calls[0]?.json).toEqual({ file_type: 4, file_data: 'QUJD', srv_send_msg: false })
    expect(server.calls[1]?.path).toBe('/v2/users/DD8246C68EC19CAF8D2AA76941180EA4/files')
    server.script('POST /v2/groups/B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5/files', { body: { file_uuid: 'u' } })
    expect(await failure(client.uploadFile(GROUP, 4, 'QUJD'))).toMatchObject({ status: 200, published: 'no' })
  })
})
