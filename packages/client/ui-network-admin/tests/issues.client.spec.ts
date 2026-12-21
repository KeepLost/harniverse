import { describe, expect, it } from 'vitest'
import type { RemoteFailure } from '@deepseek-ai/dsh-typert-protocol'
import { issueText, refusalText, type NetworkRefusal } from '../src/client/issues.ts'
import { en, zh } from '../src/client/locales.ts'

const t = (dict: Record<string, string>) => (key: string): string => {
  const hit = dict[key]
  if (hit === undefined) throw new Error(`no copy for ${key}`)
  return hit
}

/** The governance kernel's closed reasons; the record shape makes a missing one a compile error. */
const KERNEL = {
  INVALID_COMMAND: true, INVALID_PROOF: true, EXPIRED: true, STALE_REVISION: true, OP_ID_CONFLICT: true,
  PARENT_CONFLICT: true, CYCLE: true, HAS_SUBTREE: true, EXISTING_IDENTITY: true, BIRTH_IMMUTABLE: true,
  ALREADY_DESTROYED: true, NOT_FOUND: true, NOT_DECIDER: true, ADMISSION_CLOSED: true, DENIED: true,
  APPROVAL_REQUIRED: true, SCOPE_VIOLATION: true, QUOTA_EXCEEDED: true, STATE_CORRUPT: true, AUTHORITY_UNAVAILABLE: true,
  OUTCOME_UNKNOWN: true, NETWORK_FROZEN: true, BROKER_UNAVAILABLE: true, BROKER_FULL: true, RETENTION_GAP: true,
  NO_COMMON_AUTHORITY: true, DEST_EXISTS: true, SOURCE_CHANGED: true, DIGEST_MISMATCH: true, NO_SPACE: true,
  DIRECT_PATH_UNAVAILABLE: true, ENTRY_LOG_UNAVAILABLE: true,
} satisfies Record<NetworkRefusal['reason'], true>

/** The wider vocabulary the surface localizes beside the kernel: host admission refusals and peer link reasons. */
const WIDER = [
  'HOST_NOT_ENFORCED', 'FREE_INSTANCE_CONFLICT', 'HOST_STATE_CHANGED', 'PEER_LINK_CLOSED', 'PEER_LINK_OPEN',
  'IDENTITY_MISMATCH', 'LOCAL_CREDENTIALS_LOCKED',
] as const

const REASONS: readonly string[] = [...Object.keys(KERNEL), ...WIDER]

/** The locale key that names one closed reason, derived the way the dictionary spells it. */
function keyOf(reason: string): string {
  return `reason${reason.split('_').map(word => `${word.charAt(0)}${word.slice(1).toLowerCase()}`).join('')}`
}

/** One typed refusal carrying a reason, as the relation verb answers it in band. */
function rejection(reason: string): NetworkRefusal {
  return { reason, retry: 'never', detail: 'the tree moved' } as NetworkRefusal
}

/** One wire failure carrying a reason in its details, as the authority's guard raises it. */
function failed(reason: unknown, message: unknown = `network: ${String(reason)} (wire)`, details: unknown = { reason }): RemoteFailure {
  return { code: 'network-failed', message: message as string, details: details as object }
}

describe('closed network reasons localize in both languages', () => {
  it('carries every kernel reason and every wider reason as its own dictionary entry', () => {
    expect(REASONS).toHaveLength(39)
    for (const reason of REASONS) {
      const key = keyOf(reason)
      expect(key in en, `${reason} lacks English copy`).toBe(true)
      expect(key in zh, `${reason} lacks Chinese copy`).toBe(true)
    }
  })

  it('names the next step of the refresh, reconnect, and approval retry classes in every language', () => {
    for (const copy of [en, zh]) {
      expect(copy.reasonStaleRevision).toMatch(/refresh|刷新/)
      expect(copy.reasonAuthorityUnavailable).toMatch(/reconnect|重新连接/)
      expect(copy.reasonBrokerUnavailable).toMatch(/reconnect|重新连接/)
      expect(copy.reasonApprovalRequired).toMatch(/approval|批准/)
      expect(copy.reasonEntryLogUnavailable).toMatch(/nothing was signed|未签署/)
    }
  })

  it('localizes every reason a wire failure carries, beside its fallbacks', () => {
    for (const reason of REASONS) {
      expect(issueText(t(zh), failed(reason))).toBe(zh[keyOf(reason) as keyof typeof zh])
      expect(issueText(t(en), failed(reason))).toBe(en[keyOf(reason) as keyof typeof en])
    }
    expect(issueText(t(zh), failed('FUTURE_REASON'))).toBe('network: FUTURE_REASON (wire)')
    expect(issueText(t(zh), failed(undefined, 'wire without a reason', {}))).toBe('wire without a reason')
    expect(issueText(t(zh), failed(undefined, '', undefined))).toBe(zh.actionFailed)
    expect(issueText(t(zh), failed(undefined, 42, null))).toBe(zh.actionFailed)
    expect(issueText(t(zh), failed(7, 'numeric reason'))).toBe('numeric reason')
  })

  it('localizes every in-band refusal with the host detail in parentheses', () => {
    for (const reason of REASONS) {
      expect(refusalText(t(zh), rejection(reason))).toBe(`${zh[keyOf(reason) as keyof typeof zh]} (the tree moved)`)
      expect(refusalText(t(en), rejection(reason))).toBe(`${en[keyOf(reason) as keyof typeof en]} (the tree moved)`)
    }
    expect(refusalText(t(zh), rejection('FUTURE_REASON'))).toBe('the tree moved')
  })
})
