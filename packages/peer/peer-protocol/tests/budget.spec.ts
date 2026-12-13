import { describe, expect, it } from 'vitest'
import {
  PEER_SETTLE_DEFAULT_MS,
  PEER_SETTLE_MAX_MS,
  PEER_TRANSPORT_GRACE_MS,
  peerCallTimeoutMs,
  peerSettleBudget,
} from '../src/index.ts'

describe('settlement budgets', () => {
  it('applies the protocol default when a caller names no budget', () => {
    expect(peerSettleBudget(undefined)).toBe(PEER_SETTLE_DEFAULT_MS)
    expect(PEER_SETTLE_DEFAULT_MS).toBe(PEER_SETTLE_MAX_MS)
  })

  it('caps a named budget at the ceiling and passes a smaller one through unchanged', () => {
    expect(peerSettleBudget(1)).toBe(1)
    expect(peerSettleBudget(45_000)).toBe(45_000)
    expect(peerSettleBudget(2_000_000)).toBe(PEER_SETTLE_MAX_MS)
  })

  it('always gives the transport the grace beyond the budget', () => {
    expect(peerCallTimeoutMs(1)).toBe(1 + PEER_TRANSPORT_GRACE_MS)
    expect(peerCallTimeoutMs(PEER_SETTLE_MAX_MS)).toBe(PEER_SETTLE_MAX_MS + PEER_TRANSPORT_GRACE_MS)
  })
})
