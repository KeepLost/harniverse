/**
 * The application access token of a QQ official bot.
 *
 * `POST https://bots.qq.com/app/getAppAccessToken` with `{ appId, clientSecret }` answers
 * `{ access_token, expires_in }`. The token is cached until `TOKEN_REFRESH_MARGIN_MS` before it
 * expires, and refreshes are single-flight: concurrent callers share one request, so a burst of
 * sends cannot rotate the token several times. A refresh that fails while the cached token is
 * still accepted keeps that token. Every failure here is marked as a token failure with `published: 'no'`, because no
 * message request has left yet.
 *
 * Protocol per the QQ Bot open platform and `@satorijs/adapter-qq` (MIT License, Copyright (c)
 * 2019-present Shigma) as vendored upstream; see THIRD_PARTY_NOTICES.md.
 * @module @deepseek-ai/dsh-chat-adapter-qq/token
 */

import { userAgent } from '@deepseek-ai/dsh-identity'
import { QqApiError } from './error.ts'

/** Production token endpoint. */
export const DEFAULT_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
/** Lifetime assumed when the answer carries no usable `expires_in`. */
export const DEFAULT_TOKEN_LIFETIME_MS = 7_200_000
/** A cached token is replaced this long before it expires. */
export const TOKEN_REFRESH_MARGIN_MS = 60_000
/** Deadline of one token request. */
const TOKEN_TIMEOUT_MS = 15_000

/** Replaceable transport, for tests and proxies. */
export type FetchLike = (input: URL, init: RequestInit) => Promise<Response>

/** Token construction. */
export interface AccessTokenOptions {
  /** Bot AppID. */
  appId: string
  /** Resolves the current app secret; rejects while the credential is unset. */
  secret(): Promise<string>
  /** Token endpoint. */
  tokenUrl: string
  fetch: FetchLike
}

interface Cached {
  value: string
  expiresAt: number
}

function cancelled(signal: AbortSignal): QqApiError {
  return new QqApiError('the token request was cancelled', { token: true, published: 'no', cause: signal.reason })
}

/** ` (code 100037: invalid appid)` for an answer body that names a code; empty otherwise. */
function detailOf(body: Record<string, unknown>): string {
  const { code } = body
  if (typeof code !== 'number') return ''
  const message = [body.errmsg, body.message, body.msg].find((entry): entry is string => typeof entry === 'string' && entry !== '')
  return message === undefined ? ` (code ${String(code)})` : ` (code ${String(code)}: ${message})`
}

/** Cached application access token with a refresh margin and a single-flight refresh. */
export class AccessToken {
  private cached: Cached | undefined
  private pending: Promise<string> | undefined

  constructor(private readonly options: AccessTokenOptions) {}

  /**
   * The current token, fetching when nothing is cached or the cached token entered the refresh window.
   * @param signal - caller cancellation; it ends this caller's wait, never the shared refresh.
   * @returns the access token.
   * @throws {QqApiError} marked as a token failure, with `published: 'no'`, when no token is available.
   */
  async get(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw cancelled(signal)
    const cached = this.cached
    if (cached !== undefined && Date.now() < cached.expiresAt - TOKEN_REFRESH_MARGIN_MS) return cached.value
    const pending = (this.pending ??= this.refresh().finally(() => { this.pending = undefined }))
    if (signal === undefined) return pending
    const aborted = new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => { reject(cancelled(signal)) }, { once: true })
    })
    return Promise.race([pending, aborted])
  }

  /** Forget the cached token, so the next {@link AccessToken.get} fetches a fresh one. */
  invalidate(): void {
    this.cached = undefined
  }

  /** The cached token while the platform still accepts it, else undefined. */
  private get live(): string | undefined {
    const cached = this.cached
    return cached !== undefined && Date.now() < cached.expiresAt ? cached.value : undefined
  }

  private async refresh(): Promise<string> {
    const previous = this.live
    let secret: string
    try {
      secret = await this.options.secret()
    } catch (error) {
      if (previous !== undefined) return previous
      throw new QqApiError(error instanceof Error ? error.message : String(error), { token: true, published: 'no', cause: error })
    }
    let response: Response
    let text: string
    try {
      response = await this.options.fetch(new URL(this.options.tokenUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': userAgent() },
        body: JSON.stringify({ appId: this.options.appId, clientSecret: secret }),
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        redirect: 'error',
      })
      text = await response.text()
    } catch (error) {
      if (previous !== undefined) return previous
      throw new QqApiError('the access-token request failed', { transport: true, token: true, published: 'no', cause: error })
    }
    let body: unknown
    try {
      body = text === '' ? undefined : JSON.parse(text)
    } catch (error) {
      if (previous !== undefined) return previous
      throw new QqApiError('the access-token endpoint returned an unreadable answer', {
        status: response.status, transport: true, token: true, published: 'no', cause: error,
      })
    }
    const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}
    const { code } = record
    const facts = { status: response.status, token: true, published: 'no' as const, ...(typeof code === 'number' ? { code } : {}) }
    const token = record.access_token
    if (!response.ok || (typeof code === 'number' && code !== 0 && typeof token !== 'string')) {
      if (previous !== undefined) return previous
      throw new QqApiError(`the access-token endpoint refused the app${detailOf(record)}`, facts)
    }
    if (typeof token !== 'string' || token === '') {
      if (previous !== undefined) return previous
      throw new QqApiError(`the access-token answer carried no access_token${detailOf(record)}`, facts)
    }
    const seconds = Number(record.expires_in)
    const lifetime = Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : DEFAULT_TOKEN_LIFETIME_MS
    this.cached = { value: token, expiresAt: Date.now() + lifetime }
    return token
  }
}
