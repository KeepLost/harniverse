/** Access token: fetch, cache, refresh window, single-flight refresh, and failure facts. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { QqApiError } from '../src/error.ts'
import type { FetchLike } from '../src/token.ts'
import { AccessToken, DEFAULT_TOKEN_LIFETIME_MS, DEFAULT_TOKEN_URL, TOKEN_REFRESH_MARGIN_MS } from '../src/token.ts'

const APP_ID = '102106848'
const SECRET = 's3cret-value'

type Answer = { token?: string; expiresIn?: number | string; status?: number; body?: unknown } | { throws: Error }

/** A token endpoint recording every request and answering from a script; the last answer repeats. */
class FakeTokenEndpoint {
  readonly requests: Array<{ origin: string; body: unknown; authorization: string | null }> = []
  private readonly answers: Answer[] = []

  script(...answers: Answer[]): void {
    this.answers.push(...answers)
  }

  fetch = async (input: URL, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers)
    this.requests.push({
      origin: input.origin,
      body: JSON.parse(init.body as string) as unknown,
      authorization: headers.get('authorization'),
    })
    const answer = this.answers.length > 1 ? this.answers.shift() : this.answers[0]
    if (answer !== undefined && 'throws' in answer) throw answer.throws
    if (answer === undefined) return Response.json({ access_token: `t-${String(this.requests.length)}`, expires_in: 7_200 })
    return Response.json(
      answer.body ?? {
        access_token: answer.token ?? `t-${String(this.requests.length)}`,
        ...(answer.expiresIn === undefined ? {} : { expires_in: answer.expiresIn }),
      },
      { status: answer.status ?? 200 },
    )
  }
}

afterEach(() => { vi.useRealTimers() })

function token(endpoint: { fetch: FetchLike }, secret = () => Promise.resolve(SECRET)): AccessToken {
  return new AccessToken({ appId: APP_ID, secret, tokenUrl: DEFAULT_TOKEN_URL, fetch: endpoint.fetch })
}

async function failure(promise: Promise<unknown>): Promise<QqApiError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(QqApiError)
  return error as QqApiError
}

describe('AccessToken', () => {
  it('posts the app id and secret without authorization, and caches the token', async () => {
    const endpoint = new FakeTokenEndpoint()
    const tokens = token(endpoint)
    expect(await tokens.get()).toBe('t-1')
    expect(await tokens.get()).toBe('t-1')
    expect(endpoint.requests).toEqual([
      { origin: 'https://bots.qq.com', body: { appId: APP_ID, clientSecret: SECRET }, authorization: null },
    ])
  })

  it('refreshes once the token enters the margin and keeps it before that', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const endpoint = new FakeTokenEndpoint()
    const tokens = token(endpoint)
    await tokens.get()
    vi.setSystemTime(Date.now() + 7_200_000 - TOKEN_REFRESH_MARGIN_MS - 1_000)
    expect(await tokens.get()).toBe('t-1')
    vi.setSystemTime(Date.now() + 2_000)
    expect(await tokens.get()).toBe('t-2')
    expect(endpoint.requests).toHaveLength(2)
  })

  it('shares one refresh between concurrent callers', async () => {
    const endpoint = new FakeTokenEndpoint()
    const tokens = token(endpoint)
    expect(await Promise.all([tokens.get(), tokens.get(), tokens.get()])).toEqual(['t-1', 't-1', 't-1'])
    expect(endpoint.requests).toHaveLength(1)
  })

  it('assumes the default lifetime for an unusable expires_in and reads a numeric string', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const endpoint = new FakeTokenEndpoint()
    endpoint.script({ token: 'string-life', expiresIn: '3600' }, { token: 'no-life' })
    const tokens = token(endpoint)
    expect(await tokens.get()).toBe('string-life')
    vi.setSystemTime(Date.now() + 3_600_000 - TOKEN_REFRESH_MARGIN_MS + 1_000)
    expect(await tokens.get()).toBe('no-life')
    vi.setSystemTime(Date.now() + DEFAULT_TOKEN_LIFETIME_MS - TOKEN_REFRESH_MARGIN_MS + 1_000)
    expect(await tokens.get()).toBe('no-life')
    expect(endpoint.requests).toHaveLength(3)
  })

  it('keeps a still-valid token when the refresh fails inside the window, and fails when nothing is live', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const endpoint = new FakeTokenEndpoint()
    endpoint.script({ throws: new TypeError('fetch failed') })
    const tokens = token(endpoint)
    const offline = await failure(tokens.get())
    expect(offline).toMatchObject({ transport: true, published: 'no' })
    expect(offline.cause).toBeInstanceOf(TypeError)
    vi.useRealTimers()
    const live = new FakeTokenEndpoint()
    live.script(
      { expiresIn: 120 },
      { throws: new TypeError('fetch failed') },
      { status: 401, body: { code: 100037, errmsg: 'invalid appid' } },
    )
    const warm = token(live)
    await warm.get()
    vi.setSystemTime(Date.now() + 120_000 - TOKEN_REFRESH_MARGIN_MS + 1_000)
    expect(await warm.get()).toBe('t-1')
    expect(await warm.get()).toBe('t-1')
    expect(live.requests).toHaveLength(3)
    vi.setSystemTime(Date.now() + 120_000)
    const refused = await failure(warm.get())
    expect(refused).toMatchObject({ status: 401, code: 100037, published: 'no' })
    expect(refused.message).toContain('invalid appid')
  })

  it('refuses an answer without a token', async () => {
    const endpoint = new FakeTokenEndpoint()
    endpoint.script({ body: { expires_in: 7_200 } }, { body: 'not an object' })
    const tokens = token(endpoint)
    expect(await failure(tokens.get())).toMatchObject({ status: 200, published: 'no' })
    expect(await failure(tokens.get())).toMatchObject({ status: 200, code: undefined, published: 'no' })
  })

  it('records an unreadable answer as a transport failure', async () => {
    const endpoint = new FakeTokenEndpoint()
    endpoint.fetch = async () => new Response('not json', { status: 200 })
    expect(await failure(token(endpoint).get())).toMatchObject({ transport: true, published: 'no' })
  })

  it('rejects a caller that is already aborted and one that aborts while the shared refresh runs', async () => {
    const endpoint = new FakeTokenEndpoint()
    let release: () => void = () => undefined
    endpoint.fetch = async () => new Promise<Response>((resolve) => {
      release = () => { resolve(Response.json({ access_token: 'slow', expires_in: 7_200 })) }
    })
    const tokens = token(endpoint)
    const stopped = new AbortController()
    stopped.abort()
    expect(await failure(tokens.get(stopped.signal))).toMatchObject({ published: 'no' })
    const waiting = new AbortController()
    const mine = failure(tokens.get(waiting.signal))
    const theirs = tokens.get()
    waiting.abort()
    expect(await mine).toMatchObject({ published: 'no' })
    release()
    expect(await theirs).toBe('slow')
  })

  it('keeps a live token through every kind of failed refresh, and names a code without a sentence', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let secret = () => Promise.resolve(SECRET)
    let answer: () => Promise<Response> = () => Promise.resolve(Response.json({ access_token: 'live', expires_in: 120 }))
    const tokens = token({ fetch: () => answer() }, () => secret())
    expect(await tokens.get()).toBe('live')
    vi.setSystemTime(Date.now() + 61_000)
    answer = () => Promise.resolve(Response.json({ code: 5, expires_in: 7_200 }))
    expect(await tokens.get()).toBe('live')
    answer = () => Promise.resolve(Response.json({ expires_in: 7_200 }))
    expect(await tokens.get()).toBe('live')
    answer = () => Promise.resolve(new Response('<html>', { status: 200 }))
    expect(await tokens.get()).toBe('live')
    answer = () => Promise.resolve(new Response('', { status: 200 }))
    expect(await tokens.get()).toBe('live')
    secret = () => Promise.reject(new Error('credential gone'))
    expect(await tokens.get()).toBe('live')
    secret = () => Promise.resolve(SECRET)
    vi.setSystemTime(Date.now() + 120_000)
    answer = () => Promise.resolve(new Response('', { status: 200 }))
    expect(await failure(tokens.get())).toMatchObject({ status: 200, published: 'no' })
    answer = () => Promise.resolve(Response.json({ code: 5 }, { status: 400 }))
    expect((await failure(tokens.get())).message).toBe('the access-token endpoint refused the app (code 5)')
    answer = () => Promise.resolve(new Response('', { status: 200 }))
    expect((await failure(tokens.get())).message).toBe('the access-token answer carried no access_token')
    secret = () => Promise.reject(new Error('credential gone'))
    expect((await failure(tokens.get())).message).toBe('credential gone')
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- a credential store may reject with anything
    secret = () => Promise.reject('credential gone')
    expect((await failure(tokens.get())).message).toBe('credential gone')
  })

  it('fetches again after invalidate and reports an unset secret as unpublished', async () => {
    const endpoint = new FakeTokenEndpoint()
    const tokens = token(endpoint)
    await tokens.get()
    tokens.invalidate()
    expect(await tokens.get()).toBe('t-2')
    const unset = token(endpoint, () => Promise.reject(new Error('credential QQ_SECRET is unset')))
    expect(await failure(unset.get())).toMatchObject({ published: 'no' })
    expect(endpoint.requests).toHaveLength(2)
  })
})
