/** Settlement budgets: how long an initiator waits for one delegated turn, shared by every peer caller. */

/** Ceiling for one delegated turn's settlement budget. */
export const PEER_SETTLE_MAX_MS = 120_000

/** Budget applied when a caller names none. */
export const PEER_SETTLE_DEFAULT_MS = 120_000

/**
 * Transport time added to a settlement budget. The accepting host answers at
 * the budget's expiry; without this margin that answer loses to the
 * initiator's own deadline, which starts first.
 */
export const PEER_TRANSPORT_GRACE_MS = 5_000

/**
 * Resolve one caller's requested settlement budget.
 * @param requested - caller-named budget in milliseconds, if any.
 * @returns the caller's budget, or the protocol default, capped at the ceiling.
 */
export function peerSettleBudget(requested: number | undefined): number {
  return Math.min(requested ?? PEER_SETTLE_DEFAULT_MS, PEER_SETTLE_MAX_MS)
}

/**
 * Transport timeout that carries one settlement budget.
 * @param budget - a resolved settlement budget in milliseconds.
 * @returns the per-call transport timeout in milliseconds.
 */
export function peerCallTimeoutMs(budget: number): number {
  return budget + PEER_TRANSPORT_GRACE_MS
}
