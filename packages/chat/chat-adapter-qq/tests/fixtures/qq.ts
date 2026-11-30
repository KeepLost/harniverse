/** A fake QQ platform behind the transport seams: the token endpoint, the REST API, the gateway socket, and attachment downloads. */

import { EventEmitter } from 'node:events'
import { QqAdapter } from '../../src/adapter.ts'
import { DEFAULT_API_ORIGIN, QqApi } from '../../src/api.ts'
import { INTENT_GROUP_AND_C2C, type SocketLike } from '../../src/gateway.ts'
import { AccessToken, DEFAULT_TOKEN_URL, type FetchLike } from '../../src/token.ts'

export const APP_ID = '102106848'
export const SECRET = 's3cret-value'
const SELF_ID = '3404886050704567073'
const SELF_UNION = '9210BCC6199FD6F694EF11F55C88DF78'

/** The socket surface the adapter drives, as a controllable EventEmitter. */
export class FakeSocket extends EventEmitter implements SocketLike {
  sent: Record<string, unknown>[] = []
  terminated = false

  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>) }
  terminate(): void { this.terminated = true }
  close(): void { this.terminated = true }

  /** Deliver one text frame to the gateway. */
  receive(frame: unknown): void { this.emit('message', JSON.stringify(frame)) }

  /** Deliver raw bytes to the gateway. */
  receiveBytes(data: Uint8Array): void { this.emit('message', Buffer.from(data)) }
}

/** One recorded request. */
export interface QqCall {
  method: string
  origin: string
  path: string
  query: Record<string, string>
  headers: Headers
  json?: unknown
  signal: AbortSignal | null | undefined
}

type Answer =
  | { body?: unknown; status?: number; headers?: Record<string, string> }
  | { raw: Response }
  | { throws: Error }

export interface Resource {
  body: Uint8Array | ReadableStream<Uint8Array> | null
  headers?: Record<string, string>
  status?: number
}

/** The first frame every socket receives. */
export const HELLO = { op: 10, d: { heartbeat_interval: 40_000 } }
export const READY = { op: 0, s: 1, t: 'READY', d: { session_id: 'sess-1', user: { id: SELF_ID, username: 'bot', bot: true } } }

/** A C2C text message as the gateway delivers it. */
export function c2cText(id: string, content: string): Record<string, unknown> {
  return {
    op: 0, s: 2, t: 'C2C_MESSAGE_CREATE', id: `C2C_MESSAGE_CREATE:${id}`,
    d: {
      id, author: { id: 'DD8246C68EC19CAF8D2AA76941180EA4', user_openid: 'DD8246C68EC19CAF8D2AA76941180EA4' },
      content, timestamp: '2026-07-21T10:00:00+08:00',
    },
  }
}

/** A group @-mention as the gateway delivers it. */
export function groupAt(id: string, content: string): Record<string, unknown> {
  return {
    op: 0, s: 2, t: 'GROUP_AT_MESSAGE_CREATE', id: `GROUP_AT_MESSAGE_CREATE:${id}`,
    d: {
      id, author: { id: 'A1B2C3D4', member_openid: 'A1B2C3D4', username: '小明' }, content,
      group_openid: 'B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5', timestamp: '2026-07-21T10:00:00+08:00',
    },
  }
}

/** The fake platform: scripted answers (the last of a script repeats), recorded calls, and served resources. */
export class FakeQq {
  readonly calls: QqCall[] = []
  /** One socket per gateway connection; `socket` is the latest. */
  readonly sockets: FakeSocket[] = []
  readonly resources = new Map<string, Resource>()

  /** The socket of the latest gateway connection. */
  get socket(): FakeSocket {
    return this.sockets.at(-1) ?? new FakeSocket()
  }
  tokens = 0
  private readonly scripts = new Map<string, Answer[]>()

  /** Queue answers for `METHOD path`; the last repeats. */
  script(key: string, ...answers: Answer[]): void {
    this.scripts.set(key, answers)
  }

  /** @returns calls whose path equals or ends with `path`. */
  to(path: string): QqCall[] {
    return this.calls.filter(call => call.path === path || call.path.endsWith(path))
  }

  fetch: FetchLike = async (input, init) => {
    const method = init.method ?? 'GET'
    const headers = new Headers(init.headers)
    const json = typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined
    this.calls.push({
      method, origin: input.origin, path: input.pathname, query: Object.fromEntries(input.searchParams), headers,
      ...(json === undefined ? {} : { json }),
      signal: init.signal,
    })
    const queue = this.scripts.get(`${method} ${input.pathname}`)
    const answer: Answer | undefined = queue === undefined ? undefined : queue.length > 1 ? queue.shift() : queue[0]
    if (answer !== undefined && 'throws' in answer) throw answer.throws
    if (answer !== undefined && 'raw' in answer) return answer.raw
    if (answer !== undefined) {
      const init = { status: answer.status ?? 200, ...(answer.headers === undefined ? {} : { headers: answer.headers }) }
      return Response.json(answer.body ?? {}, init)
    }
    return this.defaults(method, input)
  }

  /** The replaceable transports, as the platform module reads them. */
  get internals(): { fetch: FetchLike; createSocket: (url: string) => SocketLike } {
    return { fetch: this.fetch, createSocket: () => {
      const socket = new FakeSocket()
      this.sockets.push(socket)
      return socket
    } }
  }

  private defaults(method: string, input: URL): Response {
    const path = input.pathname
    if (input.origin === 'https://bots.qq.com') {
      this.tokens += 1
      return Response.json({ access_token: `t-${String(this.tokens)}`, expires_in: 7_200 })
    }
    if (path === '/users/@me') return Response.json({ id: SELF_ID, username: '群pro测试机器人', union_openid: SELF_UNION })
    if (path === '/gateway') return Response.json({ url: 'wss://api.sgroup.qq.com/websocket' })
    if (method === 'POST' && path.endsWith('/messages')) return Response.json({ id: `ROBOT1.0_sent_${String(this.calls.length)}` })
    if (method === 'POST' && path.endsWith('/files')) return Response.json({ file_uuid: 'u1', file_info: 'file_info_1', ttl: 300 })
    const resource = this.resources.get(`${input.origin}${input.pathname}${input.search}`)
    if (resource !== undefined) {
      return new Response(resource.body as BodyInit, { status: resource.status ?? 200, headers: resource.headers ?? {} })
    }
    return Response.json({ code: 404, message: 'not found' }, { status: 404 })
  }
}

/** The token cache and the REST client over the fake, wired as the platform module wires them. */
export interface Connected {
  adapter: QqAdapter
  api: QqApi
  warnings: string[]
}

/** Wire the adapter over the fake as the platform module wires it. */
export function connect(fake: FakeQq, options: { appId?: string; baseUrl?: string; intents?: number } = {}): Connected {
  const tokens = new AccessToken({
    appId: options.appId ?? APP_ID, secret: () => Promise.resolve(SECRET), tokenUrl: DEFAULT_TOKEN_URL, fetch: fake.fetch,
  })
  const api = new QqApi({
    appId: options.appId ?? APP_ID,
    baseUrl: options.baseUrl ?? DEFAULT_API_ORIGIN,
    token: signal => tokens.get(signal),
    invalidateToken: () => { tokens.invalidate() },
    fetch: fake.fetch,
  })
  const warnings: string[] = []
  const adapter = new QqAdapter({
    api, intents: options.intents ?? INTENT_GROUP_AND_C2C, fetch: fake.fetch,
    createSocket: url => fake.internals.createSocket(url),
    warn: (message, error) => { warnings.push(`${message}: ${error instanceof Error ? error.message : String(error)}`) },
  })
  return { adapter, api, warnings }
}
