/** Shared peer vocabulary: invite codec, home-anchored identity, proofs, closed errors, and naming conventions. */
export type * from './types.ts'
export {
  PEER_SETTLE_DEFAULT_MS,
  PEER_SETTLE_MAX_MS,
  PEER_TRANSPORT_GRACE_MS,
  peerCallTimeoutMs,
  peerSettleBudget,
} from './budget.ts'
export { PeerError, type PeerErrorReason } from './errors.ts'
export {
  PEER_CHALLENGE_TTL_MS,
  PEER_NONCE_TTL_MS,
  PEER_PROOF_SKEW_MS,
  PEER_STREAM_HEARTBEAT_MS,
  PEER_STREAM_TOKEN_TTL_MS,
  peerHelloMessage,
  peerRequestMessage,
  verifyPeerRequestProof,
  verifyPeerSignature,
} from './proof.ts'
export {
  DEFAULT_INVITE_TTL_MS,
  FULL_PEER_SURFACE,
  PEER_CAPABILITY,
  PEER_ENROLLMENT_KIND,
  PEER_INVITE_SCHEME,
  decodePeerInvite,
  encodePeerInvite,
  instanceIdOfGrantName,
  isDisplayName,
  newPeerInstanceId,
  peerGrantName,
  peerInstanceId,
  validateOrigin,
  validatePeerInvite,
} from './payload.ts'
export {
  type IdentityKey,
  ensureIdentityKey,
  identityKeyPath,
  mintIdentityKey,
  readIdentityKey,
} from './identity-key.ts'
export {
  PEER_LINK_CONSENT_TTL_MS,
  acceptPeerLink,
  closePeerLink,
  consentToPeerLink,
  newPeerLinkId,
  parsePeerLink,
  peerLinkMessage,
  peerLinkOpen,
  verifyPeerLinkConsent,
} from './link.ts'
export { PEER_USE_METHODS, isPeerUseMethod, peerUseResource, type PeerUseMethod, type PeerUseResource } from './use.ts'
export {
  type InstanceIdentity,
  ensureInstanceIdentity,
  instanceIdentityPath,
  parseInstanceIdentity,
  readInstanceIdentity,
  readOrMintInstanceIdentity,
  writeInstanceIdentity,
} from './instance.ts'
