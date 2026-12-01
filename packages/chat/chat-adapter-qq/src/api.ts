/**
 * REST client of the QQ official bot over `fetch`: token authentication, the one 401 retry,
 * answer and error decoding, and the routes the adapter uses (identity, gateway discovery,
 * message send, file upload).
 *
 * Every failed call raises {@link QqApiError} with the facts the adapter classifies: the HTTP
 * status and platform `code` when the platform answered, `transport` when it did not, and
 * `published` when the route knows whether the message request may have landed.
 *
 * Protocol per the QQ Bot open platform and `@satorijs/adapter-qq` (MIT License, Copyright (c)
 * 2019-present Shigma) as vendored upstream; see THIRD_PARTY_NOTICES.md.
 * @module @deepseek-ai/dsh-chat-adapter-qq/api
 */

import { userAgent } from '@deepseek-ai/dsh-identity'
import type { ChatRoute } from '@deepseek-ai/dsh-chat-adapter'
import { QqApiError } from './error.ts'
import type { FetchLike } from './token.ts'

/** Production API origin. */
export const DEFAULT_API_ORIGIN = 'https://api.sgroup.qq.com'
/** Sandbox API origin. */
export const SANDBOX_API_ORIGIN = 'https://sandbox.api.sgroup.qq.com'
/** Default deadline of one request. */
const DEFAULT_TIMEOUT_MS = 15_000

/** Client construction. */
export interface QqApiOptions {
  /** Bot AppID, sent as `X-Union-Appid`. */
  appId: string
  /** API origin, without a trailing slash requirement. */
  baseUrl: string
  /** Resolves the current access token; rejects while it is unavailable. */
  token(signal?: AbortSignal): Promise<string>
  /** Called when the platform rejects the token, so the next read fetches a fresh one. */
  invalidateToken(): void
  fetch: FetchLike
}

/** One request. */
export interface RequestSpec {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** Path below the API origin. */
  path: string
  query?: Record<string, string>
  json?: unknown
  signal?: AbortSignal | undefined
  timeoutMs?: number
  /** `none` returns undefined instead of the decoded body. */
  expect?: 'json' | 'none'
}

/** The bot's own identity, as `GET /users/@me` reports it. */
export interface QqSelf {
  /** Account id; the gateway's `READY` frame reports the same one. */
  id: string
  username?: string
  /** Cross-application openid; the form a full-mode group message uses to mention the bot. */
  unionOpenid?: string
}

/** Body of `POST /v2/{groups|users}/{id}/messages`. */
export interface QqMessageBody {
  /** `0` text, `7` media. */
  msg_type: 0 | 7
  content?: string
  /** Inbound message id this reply answers, when inside the passive window. */
  msg_id?: string
  /** Reply number inside that window; the platform deduplicates `(msg_id, msg_seq)`. */
  msg_seq?: number
  media?: { file_info: string }
}

/** `file_type` of the upload route: 1 image, 2 video (MP4), 3 voice (SILK), 4 file. */
export type QqFileType = 1 | 2 | 3 | 4

function recordOf(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** ` (code 40034105: 主动消息失败, 无权限)` for an answer that names a code; empty otherwise. */
function detailOf(record: Record<string, unknown>): string {
  const { code } = record
  if (typeof code !== 'number') return ''
  const message = [record.message, record.errmsg, record.msg].find((entry): entry is string => typeof entry === 'string' && entry !== '')
  return message === undefined ? ` (code ${String(code)})` : ` (code ${String(code)}: ${message})`
}

function retryAfterOf(response: Response): number | undefined {
  const seconds = Number(response.headers.get('retry-after'))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : undefined
}

/** REST client of one QQ application. */
export class QqApi {
  private readonly baseUrl: string

  constructor(private readonly options: QqApiOptions) {
    this.baseUrl = `${options.baseUrl.replace(/\/+$/, '')}/`
  }

  /** The AppID every request is stamped with; the adapter uses it as its bot id. */
  get appId(): string {
    return this.options.appId
  }

  /**
   * Call one endpoint with the current token, replacing a rejected token once.
   * @param spec - the request.
   * @returns the decoded answer, or undefined for `expect: 'none'`.
   * @throws {QqApiError} for a transport failure, a non-2xx answer, or a platform `code` in a 2xx body that carries no `id`.
   */
  async request<T = unknown>(spec: RequestSpec): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.options.token(spec.signal)
      const url = new URL(spec.path, this.baseUrl)
      for (const [key, value] of Object.entries(spec.query ?? {})) url.searchParams.set(key, value)
      const deadline = AbortSignal.timeout(spec.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      let response: Response
      let body: string
      try {
        response = await this.options.fetch(url, {
          method: spec.method,
          headers: {
            authorization: `QQBot ${token}`,
            'x-union-appid': this.options.appId,
            'user-agent': userAgent(),
            ...(spec.json === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(spec.json === undefined ? {} : { body: JSON.stringify(spec.json) }),
          signal: spec.signal === undefined ? deadline : AbortSignal.any([spec.signal, deadline]),
          redirect: 'error',
        })
        body = await response.text()
      } catch (error) {
        throw new QqApiError(`${spec.method} ${spec.path} failed`, { transport: true, published: 'unknown', cause: error })
      }
      let parsed: unknown
      try {
        parsed = body === '' ? undefined : JSON.parse(body)
      } catch (error) {
        throw new QqApiError(`${spec.method} ${spec.path} returned an unreadable answer`, {
          status: response.status, transport: true, published: 'unknown', cause: error,
        })
      }
      const record = recordOf(parsed)
      const { code } = record
      const retryAfterMs = retryAfterOf(response)
      const facts = {
        status: response.status,
        ...(typeof code === 'number' ? { code } : {}),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      }
      if (response.status === 401 && attempt === 0) {
        this.options.invalidateToken()
        continue
      }
      if (response.status >= 400 || (typeof code === 'number' && code !== 0 && !('id' in record))) {
        throw new QqApiError(`${spec.method} ${spec.path} answered ${String(response.status)}${detailOf(record)}`, {
          ...facts,
          published: response.status >= 500 && code === undefined ? 'unknown' : 'no',
        })
      }
      return (spec.expect === 'none' ? undefined : parsed) as T
    }
  }

  /**
   * The access token the client authenticates with, for a consumer that needs it outside a request
   * (the gateway's identify and resume frames).
   * @param signal - cancellation.
   * @returns the current access token.
   */
  accessToken(signal?: AbortSignal): Promise<string> {
    return this.options.token(signal)
  }

  /**
   * The bot's own identity (`GET /users/@me`).
   * @param signal - cancellation.
   * @returns the identity; only `id` is guaranteed.
   */
  async self(signal?: AbortSignal): Promise<QqSelf> {
    const self = await this.request<Record<string, unknown>>({ method: 'GET', path: '/users/@me', signal })
    const username = text(self.username)
    const unionOpenid = text(self.union_openid)
    return {
      id: text(self.id) ?? '',
      ...(username === undefined ? {} : { username }),
      ...(unionOpenid === undefined ? {} : { unionOpenid }),
    }
  }

  /**
   * The WebSocket gateway of this application (`GET /gateway`).
   * @param signal - cancellation.
   * @returns the gateway URL.
   */
  async gateway(signal?: AbortSignal): Promise<string> {
    const answer = await this.request<Record<string, unknown>>({ method: 'GET', path: '/gateway', signal })
    const url = text(answer.url)
    if (url === undefined) throw new QqApiError('the gateway answer carried no url', { published: 'no' })
    return url
  }

  /**
   * Send one message to a group or a C2C chat.
   * @param route - destination; `group` addresses `/v2/groups/{id}`, anything else `/v2/users/{id}`.
   * @param body - the message body.
   * @param signal - cancellation.
   * @returns the platform id of the created message.
   * @throws {QqApiError} `published: 'unknown'` when the answer carries no id.
   */
  async sendMessage(route: ChatRoute, body: QqMessageBody, signal?: AbortSignal): Promise<string> {
    const path = this.collection(route)
    const answer = await this.request<Record<string, unknown>>({ method: 'POST', path: `${path}/messages`, json: body, signal })
    const id = text(answer.id)
    if (id === undefined) throw new QqApiError(`POST ${path}/messages answered without a message id`, { status: 200, published: 'unknown' })
    return id
  }

  /**
   * Upload one file as base64 for a chat; the key it answers is only valid in that chat.
   * @param route - destination chat.
   * @param fileType - platform file type.
   * @param fileData - base64 of the file.
   * @param signal - cancellation.
   * @returns the `file_info` a `msg_type: 7` message carries.
   * @throws {QqApiError} `published: 'no'` when the answer carries no `file_info`.
   */
  async uploadFile(route: ChatRoute, fileType: QqFileType, fileData: string, signal?: AbortSignal): Promise<string> {
    const path = this.collection(route)
    const answer = await this.request<Record<string, unknown>>({
      method: 'POST', path: `${path}/files`, json: { file_type: fileType, file_data: fileData, srv_send_msg: false }, signal,
    })
    const info = text(answer.file_info)
    if (info === undefined) throw new QqApiError(`POST ${path}/files answered without file_info`, { status: 200, published: 'no' })
    return info
  }

  /** `/v2/groups/{id}` for a group route, `/v2/users/{id}` for any other. */
  private collection(route: ChatRoute): string {
    return route.kind === 'group' ? `/v2/groups/${encodeURIComponent(route.chatId)}` : `/v2/users/${encodeURIComponent(route.chatId)}`
  }
}
