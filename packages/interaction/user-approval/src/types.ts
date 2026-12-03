/**
 * Wire-safe approval identifiers and outcome vocabulary, free of
 * cordis/service imports so browser type chains (apiproxy api → client) can
 * consume them without loading this package's Context augmentation.
 * @module @deepseek-ai/dsh-user-approval/types
 */

import type { Branded } from '@deepseek-ai/dsh-brand'

/**
 * Pairs one `approval/asked` audit event with its `approval/decided`.
 * Service-issued (one fresh id per {@link ApprovalService.request} call).
 */
export type ApprovalRequestId = Branded<'ApprovalRequestId'>

/**
 * Brand a string as an {@link ApprovalRequestId}.
 * @param id - the raw id string to brand.
 * @returns the same string carrying the brand.
 */
export function ApprovalRequestId(id: string): ApprovalRequestId {
  return id as ApprovalRequestId
}

/**
 * Closed approval outcomes: a one-shot grant, explicit rejection, withdrawn
 * request, or unavailable answerer. Callers fail closed on `unavailable`.
 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/**
 * One answer option a requester brought with its request, offered to the person
 * as it came: an external agent's own "allow once", "always allow", or
 * anything else it names.
 */
export interface ApprovalChoice {
  readonly id: string
  /** What the person reads. */
  readonly label: string
  /** The requester's own category of the option, such as `allow_once`; kept with the audit. */
  readonly kind?: string
}

/**
 * A grant of the one requested action in which the person picked one of the
 * requester's own choices. Whatever that choice means later is the
 * requester's to keep; the harness grants this action alone.
 */
export interface AllowedChoice {
  readonly outcome: 'allowed-once'
  /** The picked choice's `id`. */
  readonly choice: string
}

/** What an answerer may return, and what a request that offered choices settles as. */
export type ApprovalDecision = ApprovalOutcome | AllowedChoice
