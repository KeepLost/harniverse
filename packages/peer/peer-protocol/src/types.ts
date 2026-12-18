/** Shared peer vocabulary types. No runtime code lives in this module. */
/** Stable identity of one Harness home: a minted UUID in canonical lowercase form, validated at every boundary. */
export type PeerInstanceId = string

/** Peer capability surface approved at pairing; each field gates one Remote family. */
export interface PeerSurface {
  /** The peer may start and continue delegated sessions on this instance. */
  delegate: boolean
  /** The peer may deliver messages into sessions it owns on this instance. */
  message: boolean
  /** The peer may enumerate sessions it owns on this instance. */
  list: boolean
  /** The peer may carry file artifacts with its messages and fetch its workspace files. */
  artifacts: boolean
}

/** Origin one paired initiator dials: `https://host:port`, or loopback `http://127.0.0.1:port` behind a tunnel. */
export interface PeerEndpoint {
  /** Absolute origin without path, query, credentials, or fragment. */
  origin: string
}

/** Transport the initiator uses to reach the endpoint. */
export type PeerTransport =
  | { kind: 'direct' }
  | { kind: 'ssh'; /** Name of the initiator-side remote-hosts record that dials and forwards. */ host: string }
  | {
    /** The connected coordinator session of a remote-hosts record carries every call; an offline host reports a transport failure. */
    kind: 'remote-host'
    /** Identity of the initiator-side remote-hosts record whose runtime is the target. */
    host: string
  }

/** How the accepting instance admitted one initiator. */
export type PeerAdmission = 'invitation' | 'coordinator'

/** One endpoint's consent to one bilateral peer link: a signature over the same relation id both endpoints sign. */
export interface PeerLinkConsent {
  /** The consenting instance. */
  instanceId: PeerInstanceId
  /** Base64url DER SubjectPublicKeyInfo of the consenting instance's P-256 key. */
  publicKey: string
  /** Unix milliseconds; the consent is stale once `now >= expiresAt`. */
  expiresAt: number
  /** Base64url IEEE-P1363 ECDSA/SHA-256 signature over the canonical link message. */
  signature: string
}

/** A bilateral peer link: both endpoints signed the same relation id; either endpoint may close it, and a closed link never reopens. */
export interface PeerLink {
  /** Random UUID minted by the endpoint that proposed the link. */
  linkId: string
  /** The endpoint that proposed the link. */
  left: PeerInstanceId
  /** The endpoint that accepted it. */
  right: PeerInstanceId
  /** The proposing endpoint's consent first, then the accepting endpoint's. */
  consents: readonly [PeerLinkConsent, PeerLinkConsent]
  /** ISO time the accepting endpoint committed both consents. */
  openedAt: string
  state: 'open' | 'closed'
  /** ISO time the link was closed. */
  closedAt?: string
  /** The endpoint that closed it; absent when the closing side did not record one. */
  closedBy?: PeerInstanceId
}

/** The initiator's link proposal inside `peer/hello`: the relation id and its own consent to it. */
export interface PeerLinkProposal {
  linkId: string
  consent: PeerLinkConsent
}

/** Invitation payload minted by `peer invite` and pasted to the initiator. */
export interface PeerInvitePayload {
  version: 1
  /** The target instance's home-anchored identity, pinned by the initiator at pairing. */
  instanceId: PeerInstanceId
  /** Target display name recorded by the initiator. */
  displayName: string
  /** Where the initiator reaches the target. */
  endpoint: PeerEndpoint
  /** SHA-256 fingerprint of the target's TLS certificate, base64url, when the origin is HTTPS. */
  tlsFingerprint?: string
  /** One-time `dshi1_` enrollment invitation token; possession acts as pairing approval. */
  token: string
}

/** Self-asserted initiator identity carried by `peer/hello`. */
export interface PeerHelloInput {
  instanceId: PeerInstanceId
  displayName: string
  platform: string
  arch: string
  version: string
}

/** Signature binding one hello to the initiator's pinned identity key. */
export interface PeerHelloProof {
  /** Base64url DER SubjectPublicKeyInfo of the initiator's signing key. */
  publicKey: string
  /** Base64url IEEE-P1363 ECDSA/SHA-256 signature over the canonical hello message. */
  signature: string
}

/** Hello request: the self-asserted identity plus its cryptographic proof. */
export interface PeerHelloRequest {
  /** The single-use nonce minted by `peer/challenge` that the signature covers. */
  challenge: string
  identity: PeerHelloInput
  proof: PeerHelloProof
  /** Declared admission channel of a first hello; absent means the invitation token. An existing record keeps its recorded admission. */
  pairedVia?: Extract<PeerAdmission, 'coordinator'>
  /** The bilateral link this hello proposes or resumes; absent for a legacy hello. */
  link?: PeerLinkProposal
}

/** Timestamp-windowed signature authenticating one peer Remote request. */
export interface PeerRequestProof {
  /** The caller's home-anchored identity; resolves the pinned record. */
  instanceId: PeerInstanceId
  /** Claim time in epoch milliseconds; the host rejects values outside the skew window. */
  timestamp: number
  /** Single-use nonce minted per request; the host rejects any replayed nonce inside the skew window. */
  nonce: string
  /** Base64url IEEE-P1363 ECDSA/SHA-256 signature over the canonical request message. */
  signature: string
}

/** Delegation request: start one peer-owned session with an initial prompt. */
export interface PeerDelegateRequest {
  proof: PeerRequestProof
  /** The network root's one-time permit for this use; absent for an ungoverned peer. */
  permit?: unknown
  /** Initial user prompt delivered as the session's first turn. */
  prompt: string
  /** Working directory relative to the caller's peer root; absent means the root itself. */
  cwd?: string
  /** Agent profile id to compose the session with; absent means the deployment default. */
  profile?: string
  /** Settlement-wait budget in milliseconds; past it the run reports `running` instead. */
  timeoutMs?: number
  /** Staged uploads to admit as the delivered message's file artifacts. */
  uploads?: readonly PeerUploadRef[]
}

/** Follow-up request: deliver the next turn into one session the caller owns. */
export interface PeerFollowupRequest {
  proof: PeerRequestProof
  /** The network root's one-time permit for this use; absent for an ungoverned peer. */
  permit?: unknown
  /** Session id of the caller's own delegated session. */
  sessionId: string
  /** User prompt delivered as the session's next FIFO turn. */
  prompt: string
  /** Settlement-wait budget in milliseconds; past it the run reports `running` instead. */
  timeoutMs?: number
  /** Staged uploads to admit as the delivered message's file artifacts. */
  uploads?: readonly PeerUploadRef[]
}

/** Enumeration request for the caller's own delegated sessions. */
export interface PeerSessionsRequest {
  proof: PeerRequestProof
  /** The network root's one-time permit for this use; absent for an ungoverned peer. */
  permit?: unknown
}

/** Settlement-read request for one turn the caller owns. */
export interface PeerResultRequest {
  proof: PeerRequestProof
  /** The network root's one-time permit for this use; absent for an ungoverned peer. */
  permit?: unknown
  /** Session id of the caller's own delegated session. */
  sessionId: string
  /** Message id of the accepted turn whose settlement is read. */
  messageId: string
}

/** Cancellation request for the current turn of one session the caller owns. */
export interface PeerCancelRequest {
  proof: PeerRequestProof
  /** The network root's one-time permit for this use; absent for an ungoverned peer. */
  permit?: unknown
  /** Session id of the caller's own delegated session. */
  sessionId: string
}

/** Surface-change request: the caller states a complete desired surface. */
export interface PeerSurfaceRequest {
  proof: PeerRequestProof
  /** The network root's one-time permit for this use; absent for an ungoverned peer. */
  permit?: unknown
  /** Complete desired surface; a pure narrowing commits immediately, any expansion awaits owner approval. */
  surface: PeerSurface
}

/** Outcome of one surface-change request. */
export interface PeerSurfaceResult {
  /** The surface in force after the request; the committed narrowing, or the unchanged current surface while pending. */
  surface: PeerSurface
  /** Whether the desired surface is parked as a pending owner approval. */
  pending: boolean
}

/** Subscription grant returned by `peer/subscribe`; opens the caller's event stream. */
export interface PeerSubscribeResult {
  /** Single-use stream token redeemable once at the event-stream route inside its TTL. */
  streamToken: string
  /** Heartbeat cadence the stream maintains, in milliseconds. */
  heartbeatMs: number
}

/** One complete artifact-upload manifest; the accepting side enforces its own file limits. */
export interface PeerUploadManifest {
  /** Display name recorded with the artifact; never interpreted as a path. */
  name: string
  /** Caller-declared media type recorded as given. */
  mediaType?: string
  /** Exact byte length of the artifact. */
  bytes: number
  /** Base64url SHA-256 digest of the complete bytes. */
  sha256: string
}

/** Upload-begin request: reserve one transient staging slot for one artifact. */
export interface PeerUploadBeginRequest {
  proof: PeerRequestProof
  /** The network root's one-time permit for this use; absent for an ungoverned peer. */
  permit?: unknown
  /** Complete upload manifest. */
  manifest: PeerUploadManifest
}

/** Upload-begin outcome; the accepting side advertises its own limits. */
export interface PeerUploadBeginResult {
  /** Opaque staging slot id for the append calls and the message's upload reference. */
  uploadId: string
  /** Maximum decoded bytes one append call may carry. */
  maxChunkBytes: number
  /** The accepting side's generic-file byte cap, when it accepts generic files. */
  maxFileBytes?: number
}

/** Upload-append request: extend one staging slot with the next ordered chunk. */
export interface PeerUploadAppendRequest {
  proof: PeerRequestProof
  /** The network root's one-time permit for this use; absent for an ungoverned peer. */
  permit?: unknown
  /** Staging slot id from the begin result. */
  uploadId: string
  /** Absolute byte offset this chunk must extend; out-of-order appends reject. */
  offset: number
  /** Canonical base64 of exactly the chunk's bytes. */
  dataBase64: string
}

/** Upload-append outcome. */
export interface PeerUploadAppendResult {
  /** Bytes the staging slot holds after this append. */
  received: number
  /** Whether the slot now holds the complete manifest bytes and passed its digest check. */
  ready: boolean
}

/** One artifact reference inside a delegate or follow-up request. */
export interface PeerUploadRef {
  /** Staging slot id whose complete bytes the message admits. */
  uploadId: string
  /** Base64url SHA-256 the accepting side re-verifies before admitting the artifact. */
  sha256: string
}

/** Workspace-file download request: read one bounded file from the caller's peer root. */
export interface PeerDownloadRequest {
  proof: PeerRequestProof
  /** The network root's one-time permit for this use; absent for an ungoverned peer. */
  permit?: unknown
  /** File path relative to the caller's peer root; absolute or escaping paths reject. */
  path: string
}

/** Workspace-file download outcome. */
export interface PeerDownloadResult {
  /** File name derived from the requested path. */
  name: string
  /** Exact byte length of the file. */
  bytes: number
  /** Base64url SHA-256 digest of the complete bytes. */
  sha256: string
  /** Canonical base64 of the complete file bytes. */
  dataBase64: string
}

/** One push frame on the peer event stream; a wake-up signal, never the settlement's source of truth. */
export type PeerEventFrame =
  | { kind: 'settled'; sessionId: string }

/** Terminal state of one observed turn. */
export type PeerRunState = 'settled' | 'running'

/** Result of one delegate or follow-up call. */
export interface PeerRunResult {
  /** Session id that owns the turn; safe to reference in later calls. */
  sessionId: string
  /** Accepted prompt message id. */
  messageId: string
  /** Whether the turn settled within the budget. */
  state: PeerRunState
  /** Concatenated assistant text of the turn, present once settled. */
  reply?: string
  /** Why the turn ended, present once settled; `completed` names success. */
  endReason?: string
}

/** Lifecycle state of one delegated session, derived from agent residency. */
export type PeerSessionState = 'running' | 'idle' | 'ended'

/** One delegated session row of the caller's own namespace. */
export interface PeerSessionSummary {
  sessionId: string
  createdAt: string
  lastActivityAt: string
  state: PeerSessionState
  /** Creation label: the initial prompt truncated to its first line. */
  label: string
}

/** Target identity readback returned by `peer/hello`. */
export interface PeerHello {
  instanceId: PeerInstanceId
  displayName: string
  platform: string
  arch: string
  version: string
  surface: PeerSurface
  /** The accepting endpoint's countersignature to the link the hello proposed; absent for a legacy hello. */
  link?: PeerLinkConsent
}

/** Paired-peer record persisted by the accepting instance. */
export interface PeerRecord {
  /** The initiator's home-anchored identity, a minted lowercase UUID. */
  instanceId: PeerInstanceId
  displayName: string
  platform: string
  arch: string
  version: string
  /** Peer capability surface approved at pairing; each field gates one Remote family. */
  surface: PeerSurface
  /** Complete desired surface parked by a peer request that widens any field; owner approval commits it. */
  pendingSurface?: PeerSurface
  /** How the accepting instance admitted the peer at its first hello. */
  pairedVia: PeerAdmission
  status: 'active' | 'revoked'
  /** Base64url SPKI pinned at the first proof-bearing hello; absent only in pre-proof records. */
  identityPublicKey?: string
  /** The bilateral link with this peer; absent until a v1 hello, and kept after it closes so the old link stays refused. */
  link?: PeerLink
  firstSeenAt: string
  lastSeenAt: string
}

/** Durable file shape of the accepting instance's peer store. */
export interface PeerStoreFile { version: 1; peers: PeerRecord[] }

/** Pairing target persisted by the initiating instance. */
export interface PeerTarget {
  targetInstanceId: PeerInstanceId
  displayName: string
  /** Origin the transport dials; absent for a remote-host target, whose coordinator session supplies it. */
  endpoint?: PeerEndpoint
  transport: PeerTransport
  /** Grant name convention `peer-<instanceId>` on the target. */
  grantName: string
  grantId: string
  tlsFingerprint?: string
  status: 'active' | 'revoked'
  addedAt: string
  /** This end's copy of the bilateral link; absent until a v1 hello, and kept after it closes. */
  link?: PeerLink
}

/** Durable file shape of the initiating instance's target store. */
export interface PeerTargetFile { version: 1; targets: PeerTarget[] }
