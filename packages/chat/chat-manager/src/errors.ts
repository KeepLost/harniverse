/**
 * Failures of the `chatBots` Remote and of the embedded bridge's startup.
 * @module @deepseek-ai/dsh-chat-manager/errors
 */

import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ChatBotErrorCode } from './types.ts'

/**
 * A `chatBots` call failure. The carrier's error vocabulary is closed, so the
 * wire code is the registered `chat-bot-failed` and the stable
 * {@link ChatBotErrorCode} rides in `details.reason`. Messages are Chinese and
 * never carry a secret.
 */
export class ChatBotError extends RemoteError<'chat-bot-failed'> {
  /** The stable reason a client discriminates on. */
  readonly reason: ChatBotErrorCode

  /**
   * @param reason - stable failure reason.
   * @param message - Chinese, secret-free explanation shown to the user.
   */
  constructor(reason: ChatBotErrorCode, message: string) {
    super('chat-bot-failed', message, { reason })
    this.name = 'ChatBotError'
    this.reason = reason
  }
}

/** Why an owner pairing code was refused; each reason is its own registered wire code. */
export type OwnerCodeErrorCode = 'invalid-code' | 'expired-code'

const OWNER_CODE_MESSAGES: Record<OwnerCodeErrorCode, string> = {
  'invalid-code': 'unknown, malformed, or already used pairing code',
  'expired-code': 'expired pairing code',
}

/**
 * An owner pairing code could not be redeemed. Unlike {@link ChatBotError} it
 * rides the closed vocabulary under its own code, because the bot that
 * received the code answers the person who typed it by that code.
 */
export class OwnerCodeError extends RemoteError<OwnerCodeErrorCode> {
  /**
   * @param code - `invalid-code` for a malformed, unknown, or already used code; `expired-code` for one past its expiry.
   */
  constructor(code: OwnerCodeErrorCode) {
    super(code, OWNER_CODE_MESSAGES[code], {})
    this.name = 'OwnerCodeError'
  }
}

/** The embedded bridge cannot start for an environmental reason the user can fix; `message` is Chinese and secret-free. */
export class BridgeUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'BridgeUnavailableError'
  }
}
