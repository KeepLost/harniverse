/**
 * The failure a QQ request raises before the adapter classifies it.
 * @module @deepseek-ai/dsh-chat-adapter-qq/error
 */

/** Facts of one failed QQ request. */
export interface QqApiFacts {
  /** HTTP status of the answer; absent when no answer arrived. */
  status?: number
  /** Numeric platform `code` of the answer body, when it carried one. */
  code?: number
  /** Delay the platform asked for before a retry, from `Retry-After`. */
  retryAfterMs?: number
  /** The request never produced an answer (network, timeout, unreadable body). */
  transport?: boolean
  /** Publication verdict when the raiser knows it: `'no'` for a request that never left or was refused. */
  published?: 'no' | 'unknown'
  /** The failed request was the token request, so a refusal speaks about the app credentials. */
  token?: boolean
  cause?: unknown
}

/** A failed QQ request, before the adapter classifies it. */
export class QqApiError extends Error {
  /** HTTP status of the answer, when one arrived. */
  readonly status?: number
  /** Numeric platform `code` of the answer body, when it carried one. */
  readonly code?: number
  /** Delay the platform asked for before a retry. */
  readonly retryAfterMs?: number
  /** Whether the request never produced an answer. */
  readonly transport: boolean
  /** Publication verdict the raiser recorded, when it knows better than the transport rule. */
  readonly published?: 'no' | 'unknown'
  /** Whether the failed request was the token request. */
  readonly token: boolean

  constructor(message: string, facts: QqApiFacts = {}) {
    super(message, facts.cause === undefined ? undefined : { cause: facts.cause })
    if (facts.status !== undefined) this.status = facts.status
    if (facts.code !== undefined) this.code = facts.code
    if (facts.retryAfterMs !== undefined) this.retryAfterMs = facts.retryAfterMs
    this.transport = facts.transport === true
    if (facts.published !== undefined) this.published = facts.published
    this.token = facts.token === true
  }
}
