/**
 * Bilateral peer links: one relation id both endpoints sign, kept by each end, and closed by either end alone.
 * A governed network records the same link as a root decision; without a common root the two records are all there is.
 */
import { randomUUID } from 'node:crypto'
import { PeerError } from './errors.ts'
import { verifyPeerSignature } from './proof.ts'
import type { IdentityKey } from './identity-key.ts'
import type { PeerInstanceId, PeerLink, PeerLinkConsent } from './types.ts'

/** How long one link consent stays redeemable after it is signed. */
export const PEER_LINK_CONSENT_TTL_MS = 5 * 60_000

/**
 * Build the message one endpoint signs to consent to a link.
 * @param linkId - the relation id both endpoints sign.
 * @param left - the endpoint that proposed the link.
 * @param right - the endpoint that accepted it.
 * @param expiresAt - the consent's deadline in epoch milliseconds.
 * @returns the exact string to sign.
 */
export function peerLinkMessage(linkId: string, left: PeerInstanceId, right: PeerInstanceId, expiresAt: number): string {
  return `dsh-peer-link/1:${linkId}:${left}:${right}:${String(expiresAt)}`
}

/**
 * Mint the relation id of one new link.
 * @returns a random lowercase UUID.
 */
export function newPeerLinkId(): string {
  return randomUUID()
}

/**
 * Sign one endpoint's consent to a link. The message is the same for both endpoints; `signer` names the one that signs.
 * @param key - the signing endpoint's identity key.
 * @param linkId - the relation id both endpoints sign.
 * @param left - the endpoint that proposed the link.
 * @param right - the endpoint that accepted it.
 * @param signer - the endpoint whose key signs; it must be `left` or `right`.
 * @param now - the signer's clock in epoch milliseconds.
 * @returns the consent, valid for {@link PEER_LINK_CONSENT_TTL_MS}.
 * @throws a {@link PeerError} with `INVALID_PAYLOAD` for a signer that is neither endpoint.
 */
export async function consentToPeerLink(
  key: IdentityKey, linkId: string, left: PeerInstanceId, right: PeerInstanceId, signer: PeerInstanceId, now: number,
): Promise<PeerLinkConsent> {
  if (signer !== left && signer !== right) throw new PeerError('INVALID_PAYLOAD', 'the signer is not an endpoint of the link')
  const expiresAt = now + PEER_LINK_CONSENT_TTL_MS
  return {
    instanceId: signer,
    publicKey: key.publicKey,
    expiresAt,
    signature: await key.sign(peerLinkMessage(linkId, left, right, expiresAt)),
  }
}

/**
 * Verify one endpoint's consent to one exact link.
 * @param consent - the untrusted consent.
 * @param expected - the link it must name and the endpoint that must have signed.
 * @param now - the verifier's clock in epoch milliseconds.
 * @returns the validated consent.
 * @throws a {@link PeerError} with `INVALID_PROOF` for a malformed, foreign, stale, or unverifiable consent.
 */
export function verifyPeerLinkConsent(
  consent: unknown,
  expected: { readonly linkId: string; readonly left: PeerInstanceId; readonly right: PeerInstanceId; readonly instanceId: PeerInstanceId },
  now: number,
): PeerLinkConsent {
  if (typeof consent !== 'object' || consent === null || Array.isArray(consent)) throw new PeerError('INVALID_PROOF', 'link consent')
  const record = consent as Record<string, unknown>
  if (Object.keys(record).length !== 4 || typeof record.instanceId !== 'string' || typeof record.publicKey !== 'string'
    || record.publicKey.length === 0 || record.publicKey.length > 512 || !Number.isSafeInteger(record.expiresAt)
    || (record.expiresAt as number) < 0 || typeof record.signature !== 'string' || record.signature.length === 0) {
    throw new PeerError('INVALID_PROOF', 'link consent')
  }
  if (record.instanceId !== expected.instanceId) throw new PeerError('INVALID_PROOF', 'the consent names another endpoint')
  const message = peerLinkMessage(expected.linkId, expected.left, expected.right, record.expiresAt as number)
  if (!verifyPeerSignature(record.publicKey, message, record.signature)) throw new PeerError('INVALID_PROOF', 'link consent')
  if (now >= (record.expiresAt as number)) throw new PeerError('INVALID_PROOF', 'the link consent expired')
  return record as unknown as PeerLinkConsent
}

/**
 * Complete one link the accepting endpoint consented to.
 * @param linkId - the relation id both endpoints signed.
 * @param left - the endpoint that proposed the link, with its verified consent.
 * @param right - the endpoint that accepted it, with its fresh consent.
 * @param now - the accepting endpoint's clock.
 * @returns the open link.
 */
export function acceptPeerLink(
  linkId: string,
  left: { readonly instanceId: PeerInstanceId; readonly consent: PeerLinkConsent },
  right: { readonly instanceId: PeerInstanceId; readonly consent: PeerLinkConsent },
  now: Date,
): PeerLink {
  return {
    linkId,
    left: left.instanceId,
    right: right.instanceId,
    consents: [left.consent, right.consent],
    openedAt: now.toISOString(),
    state: 'open',
  }
}

/**
 * Close one open link from one endpoint; a closed link never reopens.
 * @param link - the open link.
 * @param by - the endpoint that closes it.
 * @param now - the closing endpoint's clock.
 * @returns the closed link.
 * @throws a {@link PeerError} with `PEER_LINK_CLOSED` when the link is already closed.
 */
export function closePeerLink(link: PeerLink, by: PeerInstanceId, now: Date): PeerLink {
  if (link.state === 'closed') throw new PeerError('PEER_LINK_CLOSED')
  return { ...link, state: 'closed', closedAt: now.toISOString(), closedBy: by }
}

/**
 * Whether one stored link is open: an absent link is not.
 * @param link - the stored link, when the record holds one.
 * @returns whether business use may ride it.
 */
export function peerLinkOpen(link: PeerLink | undefined): boolean {
  return link?.state === 'open'
}

/**
 * Parse and validate one stored link, verifying both consents against their own keys.
 * @param value - the untrusted stored value.
 * @returns the validated link.
 * @throws a {@link PeerError} with `CORRUPT_INSTANCE` for a malformed or unverifiable link.
 */
export function parsePeerLink(value: unknown): PeerLink {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PeerError('CORRUPT_INSTANCE', 'peer link')
  const record = value as Record<string, unknown>
  const required = ['linkId', 'left', 'right', 'consents', 'openedAt', 'state']
  if (required.some(key => !(key in record))
    || Object.keys(record).some(key => !required.includes(key) && key !== 'closedAt' && key !== 'closedBy')) {
    throw new PeerError('CORRUPT_INSTANCE', 'peer link fields')
  }
  if (typeof record.linkId !== 'string' || !INSTANCE_ID.test(record.linkId)) throw new PeerError('CORRUPT_INSTANCE', 'peer link id')
  const left = storedInstanceId(record.left)
  const right = storedInstanceId(record.right)
  if (!Array.isArray(record.consents) || record.consents.length !== 2) throw new PeerError('CORRUPT_INSTANCE', 'peer link consents')
  try {
    record.consents.forEach((consent, index) => verifyPeerLinkConsent(consent, {
      linkId: record.linkId as string, left, right, instanceId: index === 0 ? left : right,
    }, 0))
  } catch {
    // A stored link is this home's own record: a consent that does not verify is damage, not a refusal.
    throw new PeerError('CORRUPT_INSTANCE', 'peer link consents')
  }
  if (typeof record.openedAt !== 'string' || Number.isNaN(Date.parse(record.openedAt))
    || (record.state !== 'open' && record.state !== 'closed')) {
    throw new PeerError('CORRUPT_INSTANCE', 'peer link state')
  }
  const closure = ['closedAt', 'closedBy'].filter(key => key in record)
  if (record.state === 'open') {
    if (closure.length > 0) throw new PeerError('CORRUPT_INSTANCE', 'an open link carries no closure')
  } else if (!('closedAt' in record) || typeof record.closedAt !== 'string' || Number.isNaN(Date.parse(record.closedAt))
    || closure.some(key => key !== 'closedAt' && key !== 'closedBy')
    || (record.closedBy !== undefined && record.closedBy !== left && record.closedBy !== right)) {
    throw new PeerError('CORRUPT_INSTANCE', 'peer link closure')
  }
  return record as unknown as PeerLink
}

const INSTANCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

function storedInstanceId(value: unknown): PeerInstanceId {
  if (typeof value !== 'string' || !INSTANCE_ID.test(value)) throw new PeerError('CORRUPT_INSTANCE', 'peer link endpoint')
  return value
}
