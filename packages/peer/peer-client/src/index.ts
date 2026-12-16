/** Initiating side of instance pairing: identity keys, target store, and the enroll-redeem-hello orchestration. */
export type * from './types.ts'
export { type PeerKeyMaterial, ensurePeerIdentityKey, peerIdentityKeyPath } from './keys.ts'
export { findPeerTarget, findPeerTargetBySelector, parsePeerTarget, peerTargetsPath, readPeerTargets, writePeerTargets } from './targets.ts'
export { type AdmitOptions, type PairOptions, pairWithGrant, pairWithPeer } from './pairing.ts'
export {
  type PeerCallIdentity,
  type PeerCallOptions,
  type PeerLocalFile,
  type PeerStreamOptions,
  accessFor,
  callPeerRemote,
  downloadPeerFile,
  openPeerEventStream,
  parsePeerEventFrame,
  peerFailureMessage,
  provenHello,
  requestProofFor,
  runPeerCancel,
  runPeerDelegate,
  runPeerFollowup,
  runPeerResult,
  runPeerSessions,
  runPeerSubscribe,
  runPeerSurface,
  validatePeerHello,
  validateRunResult,
  validateSessionSummaries,
} from './remote.ts'
export {
  type PeerTransportRoute,
  pinnedFetchFor,
  remoteHostIdOf,
  withRemoteHost,
  pinnedIdentityChecker,
  verifyTlsFingerprint,
  withPeerOrigin,
  withPeerTransport,
} from './transport.ts'
