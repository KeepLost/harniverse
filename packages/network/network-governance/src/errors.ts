/** Internal carrier for one closed rejection; the public outcome carries the plain record. */
import type { NetworkErrorReason, NetworkRetry } from './types.ts'

/** One rejection raised by a validator or a transition. */
export class NetworkError extends Error {
  /** Closed rejection reason. */
  readonly reason: NetworkErrorReason
  /** Short non-secret context. */
  readonly detail: string
  /**
   * @param reason - closed rejection reason.
   * @param detail - short non-secret context.
   */
  constructor(reason: NetworkErrorReason, detail: string) {
    super(`network: ${reason} (${detail})`)
    this.reason = reason
    this.detail = detail
  }
}

/**
 * What the author may do next after one rejection.
 * @param reason - the rejection's closed reason.
 * @returns the retry class: a stale revision is worth a refresh, an unreachable authority a reconnect, and a missing approval a wait.
 */
export function retryOf(reason: NetworkErrorReason): NetworkRetry {
  if (reason === 'AUTHORITY_UNAVAILABLE' || reason === 'BROKER_UNAVAILABLE') return 'reconnect'
  if (reason === 'STALE_REVISION') return 'refresh'
  if (reason === 'APPROVAL_REQUIRED') return 'afterApproval'
  return 'never'
}
