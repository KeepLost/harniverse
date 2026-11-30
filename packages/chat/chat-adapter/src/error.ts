/**
 * Classified adapter failure. The bridge core maps each {@link ChatAdapterErrorCode}
 * to user-visible behavior instead of retrying blind.
 * @module @deepseek-ai/dsh-chat-adapter/error
 */

import type { ChatPlatformId } from './types.ts'

/** Closed classification of everything a platform transport can fail with. */
export type ChatAdapterErrorCode =
  | 'auth-failed'
  | 'rate-limited'
  | 'send-failed'
  | 'edit-failed'
  | 'file-too-large'
  | 'file-type'
  | 'poll-conflict'
  | 'network'

/** Adapter-thrown error carrying the classification the core routes on. */
export class ChatAdapterError extends Error {
  /** Classification the bridge core maps to user-visible behavior. */
  readonly code: ChatAdapterErrorCode
  /** Platform-advised backoff in ms, when provided (HTTP 429 `retry_after`). */
  readonly retryAfterMs?: number
  /**
   * Whether the platform may hold the message of a failed `send-failed` or `edit-failed` call: `'no'` when the
   * platform answered with a refusal or the adapter refused before sending, `'unknown'` when the call produced no
   * usable answer. Absent for every other code.
   */
  readonly published?: 'no' | 'unknown'

  constructor(
    code: ChatAdapterErrorCode, platform: ChatPlatformId, message: string,
    options?: { retryAfterMs?: number; cause?: unknown; published?: 'no' | 'unknown' },
  ) {
    super(`chat-adapter(${platform}): ${message}`, options)
    this.code = code
    if (options?.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs
    if (options?.published !== undefined) this.published = options.published
  }
}
