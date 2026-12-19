/** Link fixtures of the gate suites: consenting keys and an open link both endpoints signed. */
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { PEER_LINK_CONSENT_TTL_MS, acceptPeerLink, peerLinkMessage } from '@deepseek-ai/dsh-peer-protocol'
import type { IdentityKey, PeerInstanceId, PeerLink, PeerLinkConsent } from '@deepseek-ai/dsh-peer-protocol'

/** One freshly generated P-256 identity key, in the shape the shared protocol signs and verifies with. */
function linkKey(): IdentityKey {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return {
    publicKey: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: async message => sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  }
}

/** One endpoint's consent to one link; both endpoints sign the same message, which names the proposing endpoint first. */
async function consentOf(
  key: IdentityKey, linkId: string, left: PeerInstanceId, right: PeerInstanceId, signer: PeerInstanceId, now: number,
): Promise<PeerLinkConsent> {
  const expiresAt = now + PEER_LINK_CONSENT_TTL_MS
  return {
    instanceId: signer, publicKey: key.publicKey, expiresAt,
    signature: await key.sign(peerLinkMessage(linkId, left, right, expiresAt)),
  }
}

/** One open link both endpoints consented to, `left` having proposed it. */
export async function linkBetween(left: PeerInstanceId, right: PeerInstanceId, linkId: string, now = Date.now()): Promise<PeerLink> {
  return acceptPeerLink(linkId,
    { instanceId: left, consent: await consentOf(linkKey(), linkId, left, right, left, now) },
    { instanceId: right, consent: await consentOf(linkKey(), linkId, left, right, right, now) }, new Date(now))
}

/** One closed link both endpoints consented to, closed by `by`. */
export async function closedBetween(left: PeerInstanceId, right: PeerInstanceId, linkId: string, by: PeerInstanceId): Promise<PeerLink> {
  const open = await linkBetween(left, right, linkId, 1_000)
  return { ...open, state: 'closed', closedAt: new Date(2_000).toISOString(), closedBy: by }
}
