/** Wire and configuration vocabulary of the network authority service. */
import type {
  AuthorizationInput,
  AuthorizationResult,
  ChangePage,
  ConsumeExpectation,
  HostAccountId,
  HostKey,
  LeaseClock,
  NetworkId,
  NetworkLease,
  NetworkNodeId,
  NetworkEnvelope,
  NetworkOperationName,
  NetworkOpId,
  NetworkPermit,
  NetworkReadProof,
  NetworkReceipt,
  NetworkRejection,
  NetworkSuccessor,
  SignedDecision,
  TopologyView,
} from '@deepseek-ai/dsh-network-governance'

/** A split this home still has to adopt: the new root registered itself and holds the old root's signed decision. */
export interface SubtreeAdoption {
  /** The old root's signed decision that carries the split. */
  readonly record: SignedDecision
  /** The network the subtree came from and the root whose signature the record must carry. */
  readonly predecessor: { readonly networkId: NetworkId; readonly rootId: NetworkNodeId; readonly rootKey: string }
}

/** Network authority configuration. */
export interface NetworkAuthorityConfig {
  /** Harness home holding the identity key; absent means standard `DSH_HOME` resolution. */
  readonly dshHome?: string
  /** Longest offline lease term the root issues in milliseconds; zero, the default, issues none. */
  readonly offlineLeaseMaxMs?: number
  /** Kernel-provided account this root runs under, when no host admission binding supplies it. */
  readonly hostAccountId?: string
  /**
   * Origin nodes reach this root's governance API on: a bare `http:` or `https:` origin without a path.
   * A root reports it in its status and hands it to the nodes it admits.
   */
  readonly controlOrigin?: string
  /**
   * How often a node pulls its root's decisions, in milliseconds; `15000` by default.
   * Zero disables the timer, so the node pulls only when asked.
   */
  readonly syncIntervalMs?: number
}

/** What one home is in its network; the root record is the seed every decision folds over. */
export type AuthorityRecord =
  | { readonly kind: 'none' }
  | {
    readonly kind: 'root'
    readonly networkId: NetworkId
    readonly rootId: NetworkNodeId
    /** Base64url DER SubjectPublicKeyInfo of the root's P-256 key. */
    readonly rootKey: string
    readonly hostAccountId: HostAccountId
    readonly createdAt: number
    /** Host admission services the owner registered when the network was created. */
    readonly hosts: readonly HostKey[]
    /** Set while this root still owes its first command: the adoption of the subtree a split made it the root of. */
    readonly adoption?: SubtreeAdoption
  }
  | {
    readonly kind: 'node'
    readonly networkId: NetworkId
    readonly rootId: NetworkNodeId
    readonly rootKey: string
    readonly hostAccountId: HostAccountId
    readonly nodeId: NetworkNodeId
    readonly joinedAt: number
    /** The node's control channel to its root; absent where the node holds none. */
    readonly control?: NodeControl
  }

/** A node's control channel: the origin it reaches its root on, and the control Grant once the root minted one. */
export interface NodeControl {
  /** Normalized origin of the root's governance API. */
  readonly origin: string
  /** The root's control Grant for this node; absent until the node enrolled, and always where the root serves `bypass` mode. */
  readonly grantId?: string
  /** The highest revision this node accounted for, the decisions its read domain hid included; durable across restarts. */
  readonly throughRevision?: number
}

/** One viewer's highest acknowledged revision. */
export interface AckRecord {
  readonly nodeId: NetworkNodeId
  readonly throughRevision: number
  readonly at: number
}

/** How one permit was spent; a spent permit never runs anything again. */
export type PermitSettlement =
  | { readonly kind: 'pending'; readonly at: number }
  | { readonly kind: 'consumed'; readonly at: number; readonly value: string }
  | { readonly kind: 'failed'; readonly at: number; readonly error: string }

/** One issued permit and, once it reached its executor, how it was spent. */
export interface PermitRecord {
  readonly permit: NetworkPermit
  readonly issuedAt: number
  readonly settlement?: PermitSettlement
}

/** One issued offline lease. */
export interface LeaseRecord {
  readonly lease: NetworkLease
  readonly issuedAt: number
}

/** What one local entry asked for: the type of the operation and the key ids it names; never a proof, a key, or a snapshot. */
export interface EntryRequest {
  /** The type of the operation the entry asked this home to sign. */
  readonly type: NetworkOperationName
  /** Each member of that operation whose name ends in `Id`, with `parent` and `child`, by member name. */
  readonly ids: { readonly [name: string]: string }
}

/** One command a local entry outside any agent run asked this home to sign, as the entry log holds it. */
export interface EntryRecord {
  readonly kind: 'entry'
  /** One-based position in the log; every append consumes one, whether or not it landed. */
  readonly seq: number
  /** Unix milliseconds by this home's clock when the entry reached the signing instance. */
  readonly at: number
  /** The network the request named. */
  readonly networkId: NetworkId
  /** The authenticated principal behind the entry; this home's own identity where the entry boundary named none. */
  readonly principal: string
  /** How that principal was authenticated, as the entry boundary named it. */
  readonly auth: string
  /** The operation id the request was signed under; a refused request names one that no decision carries. */
  readonly opId: NetworkOpId
  /** What was requested. */
  readonly request: EntryRequest
}

/** Why one period of the entry log accounts for nothing. */
export type EntryGapCause =
  /** Appends failed throughout the period: the medium was full or damaged. */
  | 'append-failed'
  /** Records of the period are missing from the log or cannot be read. */
  | 'damaged'
  /** The log itself could not be read when it was asked for. */
  | 'unreadable'

/** A period the entry log cannot account for; a read names every such period beside the entries it holds. */
export interface EntryGap {
  /** Unix milliseconds the period opens at. */
  readonly from: number
  /** Unix milliseconds the period closes at; the time of the read while its cause still holds. */
  readonly to: number
  /** Why the period accounts for nothing. */
  readonly cause: EntryGapCause
  /** Short non-secret context. */
  readonly detail: string
}

/** The marker the log persists ahead of the first record that lands after a window of failed appends. */
export interface EntryGapMarker {
  readonly kind: 'gap'
  readonly seq: number
  /** Unix milliseconds by this home's clock when the marker landed. */
  readonly at: number
  /**
   * The last position the log held a record at before the window opened; every position after it and below `seq` is
   * an append that failed, not a record the medium lost.
   */
  readonly after: number
  /** The window of failed appends that just closed. */
  readonly gap: EntryGap
}

/** One record of the entry log: a local entry, or the marker of a window of failed appends. */
export type EntryLogRecord = EntryRecord | EntryGapMarker

/** One period of the entry log, both ends included: the entries that landed inside it, and every gap that overlaps it. */
export interface EntryLogPage {
  /** Unix milliseconds the period opens at. */
  readonly from: number
  /** Unix milliseconds the period closes at, included. */
  readonly to: number
  /** The entries that landed inside the period, earliest first. */
  readonly entries: readonly EntryRecord[]
  /** Every gap overlapping the period, earliest first. */
  readonly gaps: readonly EntryGap[]
}

/** Why the authority serves reads only; it never treats a damaged medium as an empty network. */
export interface RecoveryState {
  readonly reason: 'STATE_CORRUPT' | 'WATERMARK_BEHIND'
  readonly detail: string
}

/** The host's durable memory of the revisions it has seen for one network, kept outside every home. */
export interface NetworkWatermark {
  /**
   * Read the highest revision the host has seen.
   * @param networkId - the network the memory belongs to.
   * @returns the revision, zero when the host remembers none.
   */
  highestRevision(networkId: NetworkId): Promise<number>
  /**
   * Record that the host saw one revision.
   * @param networkId - the network the revision belongs to.
   * @param revision - the revision now seen.
   */
  observed(networkId: NetworkId, revision: number): Promise<void>
}

/** A typed in-band refusal; the state stays with the authority. */
export interface NetworkRefusal {
  readonly ok: false
  readonly rejection: NetworkRejection
}

/** The answer to one submitted command: the committed record beside its original receipt, or the typed refusal. */
export type NetworkApplyResult =
  | { readonly ok: true; readonly replayed: boolean; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | NetworkRefusal

/** Whether one operation id ever committed; a committed operation answers with its record beside the original receipt. */
export type NetworkOperationResult =
  | { readonly ok: true; readonly status: 'committed'; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | { readonly ok: true; readonly status: 'absent' }
  | NetworkRefusal

/** One viewer's acknowledgement after it is durable. */
export type NetworkAckResult = { readonly ok: true; readonly throughRevision: number } | NetworkRefusal

/** One submitted envelope: the command, the actor's detached signature, and a birth's host reservation; rebuilt field by field. */
export interface NetworkApplyRequest {
  readonly envelope: NetworkEnvelope
}

/** The owner's act of creating a network: the host admission services whose reservations the root will honor from the first decision on. */
export interface NetworkCreateRequest {
  readonly hosts?: readonly HostKey[]
}

/** A request carrying the viewer's signature over its exact parameters; the authority verifies it against a pinned key. */
export interface NetworkProofRequest {
  readonly proof: NetworkReadProof
}

/** One operation lookup. */
export interface NetworkOperationRequest extends NetworkProofRequest {
  readonly opId: string
}

/** One topology read. */
export interface NetworkTopologyRequest extends NetworkProofRequest {
  readonly subtree?: string
  readonly atRevision?: number
}

/** One history page request. */
export interface NetworkChangesRequest extends NetworkProofRequest {
  readonly afterRevision: number
  readonly limit?: number
}

/** One acknowledgement. */
export interface NetworkAckRequest extends NetworkProofRequest {
  readonly throughRevision: number
}

/** A JSON value as a resource description crosses the wire: every number a safe integer, and no key holding `undefined`. */
export type NetworkResource =
  | string
  | boolean
  | number
  | null
  | readonly NetworkResource[]
  | { readonly [key: string]: NetworkResource }

/** One authorization request as it crosses the wire: the governance request, with its resource as the JSON value it is. */
export type NetworkAuthorizeInput = Omit<AuthorizationInput, 'resource'> & { readonly resource: NetworkResource }

/** One authorization a node asks its root for over the link; the proof covers these exact members. */
export interface NetworkAuthorizeRequest extends NetworkProofRequest {
  /** The request exactly as the signer presents it; the root rebuilds it field by field. */
  readonly input: NetworkAuthorizeInput
  /** The node that will execute the request; absent names the asking node. */
  readonly executorId?: NetworkNodeId
  /** Ask for an offline lease instead of a one-time permit. */
  readonly lease?: boolean
}

/** The root's answer to one authorization asked over the link: the local answers, a lease beside them, or the typed refusal. */
export type NetworkAuthorizeResult = AuthorizationResult | { readonly kind: 'lease'; readonly lease: NetworkLease } | NetworkRefusal

/** The topology as one viewer may see it, with the authority's serving mode. */
export interface NetworkTopologyView extends TopologyView {
  readonly recovery?: RecoveryState
}

/** A history page with the authority's serving mode. */
export interface NetworkChangePage extends ChangePage {
  readonly recovery?: RecoveryState
}

/** The owner's view of this authority. */
export interface AuthorityStatus {
  /** `none` until the owner registers a root. */
  readonly mode: 'none' | 'normal' | 'read-only'
  readonly recovery?: RecoveryState
  readonly networkId?: NetworkId
  readonly rootId?: NetworkNodeId
  /** The origin nodes reach the network's root on: a root's configured control origin, a node's own control channel. */
  readonly controlOrigin?: string
  /** Set while this network is frozen for a merge or has been handed over to another network. */
  readonly successor?: NetworkSuccessor
  /** Base64url DER SubjectPublicKeyInfo of the network's root: a root's own key, the key a node pins. */
  readonly rootKey?: string
  readonly revision: number
  readonly acks: readonly AckRecord[]
  readonly offlineLeaseMaxMs: number
}

/** Options of an in-process authorization. */
export interface AuthorizeOptions {
  /** The node that will execute the request; defaults to this instance. */
  readonly executorId?: NetworkNodeId
}

/** The answer to one offline lease: the lease, or the typed rejection. */
export type LeaseAnswer = { readonly lease: NetworkLease } | { readonly rejection: NetworkRejection }

/** The host's binding of this process: the kernel account it runs under and how the host admitted this start. */
export interface NetworkHostBinding {
  readonly hostAccountId: HostAccountId
  /** `managed` is the governed launch of the pinned identity, `exception` one more launch under a ticket, `free` an ungoverned account. */
  readonly launch: 'free' | 'managed' | 'exception'
  /**
   * A managed launch: the network slot the host holds for this identity, from which the authority binds this home as a node.
   * The slot carries the control origin and the root-signed decision that activated it, so a managed start enrolls.
   */
  readonly slot?: {
    readonly networkId: NetworkId
    readonly rootId: NetworkNodeId
    readonly rootKey: string
    readonly controlOrigin?: string
    readonly admission?: SignedDecision
  }
}

/** The network a home is bound to as a node. */
export interface NodeBinding {
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
  readonly rootKey: string
  readonly hostAccountId: HostAccountId
  /** Origin this node reaches its root's governance API on; absent where the node holds no control channel. */
  readonly controlOrigin?: string
  /** The control Grant the root already minted for this node; absent lets the node enroll with `admission`. */
  readonly grantId?: string
  /**
   * The root-signed `admission.opened` decision that admitted this node: the credential it enrolls with
   * while it holds no Grant.
   */
  readonly admission?: SignedDecision
}

/** What an executor presents with the operation it was asked to run. */
export interface ConsumeRequest {
  readonly expected: ConsumeExpectation
  /** The executor's time and whether it is trusted; defaults to the wall clock, trusted. */
  readonly clock?: LeaseClock
}
