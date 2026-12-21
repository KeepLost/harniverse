/**
 * Failure localization for the instance network management surface: the
 * closed reasons of the governance kernel and the wider host-admission and
 * peer vocabulary map to operator copy naming the next step their retry class
 * implies; a reason outside that vocabulary keeps the wire message.
 */
import type { RemoteFailure } from '@deepseek-ai/dsh-typert-protocol'
import type { NetworkRelationResult } from '@deepseek-ai/dsh-network-authority/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { NetworkAdminKey, NS } from './locales.ts'

/** The translator face the management surfaces share. */
export type IssueTranslate = PropsLocale<typeof NS>['t']

/** The typed refusal the relation verb answers in band. */
export type NetworkRefusal = Extract<NetworkRelationResult, { readonly ok: false }>['rejection']

/** The closed reasons beyond the governance kernel this surface also localizes: the host admission refusals and the peer vocabulary. */
type WiderReason =
  | 'HOST_NOT_ENFORCED'
  | 'FREE_INSTANCE_CONFLICT'
  | 'HOST_STATE_CHANGED'
  | 'PEER_LINK_CLOSED'
  | 'PEER_LINK_OPEN'
  | 'IDENTITY_MISMATCH'
  | 'LOCAL_CREDENTIALS_LOCKED'

/** Every reason this surface localizes, by its locale key; the governance kernel's closed set is complete by type. */
const REASONS = {
  INVALID_COMMAND: 'reasonInvalidCommand',
  INVALID_PROOF: 'reasonInvalidProof',
  EXPIRED: 'reasonExpired',
  STALE_REVISION: 'reasonStaleRevision',
  OP_ID_CONFLICT: 'reasonOpIdConflict',
  PARENT_CONFLICT: 'reasonParentConflict',
  CYCLE: 'reasonCycle',
  HAS_SUBTREE: 'reasonHasSubtree',
  EXISTING_IDENTITY: 'reasonExistingIdentity',
  BIRTH_IMMUTABLE: 'reasonBirthImmutable',
  ALREADY_DESTROYED: 'reasonAlreadyDestroyed',
  NOT_FOUND: 'reasonNotFound',
  NOT_DECIDER: 'reasonNotDecider',
  ADMISSION_CLOSED: 'reasonAdmissionClosed',
  DENIED: 'reasonDenied',
  APPROVAL_REQUIRED: 'reasonApprovalRequired',
  SCOPE_VIOLATION: 'reasonScopeViolation',
  QUOTA_EXCEEDED: 'reasonQuotaExceeded',
  STATE_CORRUPT: 'reasonStateCorrupt',
  AUTHORITY_UNAVAILABLE: 'reasonAuthorityUnavailable',
  OUTCOME_UNKNOWN: 'reasonOutcomeUnknown',
  NETWORK_FROZEN: 'reasonNetworkFrozen',
  BROKER_UNAVAILABLE: 'reasonBrokerUnavailable',
  BROKER_FULL: 'reasonBrokerFull',
  RETENTION_GAP: 'reasonRetentionGap',
  NO_COMMON_AUTHORITY: 'reasonNoCommonAuthority',
  DEST_EXISTS: 'reasonDestExists',
  SOURCE_CHANGED: 'reasonSourceChanged',
  DIGEST_MISMATCH: 'reasonDigestMismatch',
  NO_SPACE: 'reasonNoSpace',
  DIRECT_PATH_UNAVAILABLE: 'reasonDirectPathUnavailable',
  ENTRY_LOG_UNAVAILABLE: 'reasonEntryLogUnavailable',
  HOST_NOT_ENFORCED: 'reasonHostNotEnforced',
  FREE_INSTANCE_CONFLICT: 'reasonFreeInstanceConflict',
  HOST_STATE_CHANGED: 'reasonHostStateChanged',
  PEER_LINK_CLOSED: 'reasonPeerLinkClosed',
  PEER_LINK_OPEN: 'reasonPeerLinkOpen',
  IDENTITY_MISMATCH: 'reasonIdentityMismatch',
  LOCAL_CREDENTIALS_LOCKED: 'reasonLocalCredentialsLocked',
} as const satisfies Readonly<Record<NetworkRefusal['reason'] | WiderReason, NetworkAdminKey>>

/** Localize one closed reason.
 * @param t - the localized copy face.
 * @param reason - the closed reason as the wire carried it; empty where the wire carried none.
 * @returns the operator copy, or nothing for a reason outside the vocabulary. */
function reasonText(t: IssueTranslate, reason: string): string | undefined {
  const key: NetworkAdminKey | undefined = (REASONS as Readonly<Record<string, NetworkAdminKey>>)[reason]
  return key === undefined ? undefined : t(key)
}

/**
 * A wire failure as operator copy: a known reason localizes, an unknown one keeps the wire message, and no
 * message falls back to the generic copy.
 * @param t - the localized copy face.
 * @param failure - the wire failure to translate.
 * @returns the operator-facing failure text.
 */
export function issueText(t: IssueTranslate, failure: RemoteFailure): string {
  const details = failure.details as { reason?: unknown } | null | undefined
  const known = reasonText(t, typeof details?.reason === 'string' ? details.reason : '')
  if (known !== undefined) return known
  return typeof failure.message === 'string' && failure.message !== '' ? failure.message : t('actionFailed')
}

/**
 * An in-band refusal as operator copy: the localized reason followed by the host's detail; a reason outside the
 * vocabulary keeps the detail as the wire message.
 * @param t - the localized copy face.
 * @param rejection - the typed rejection to translate.
 * @returns the operator-facing refusal text.
 */
export function refusalText(t: IssueTranslate, rejection: NetworkRefusal): string {
  const known = reasonText(t, rejection.reason)
  return known === undefined ? rejection.detail : `${known} (${rejection.detail})`
}
