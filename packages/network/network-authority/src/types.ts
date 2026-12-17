/** Wire and configuration vocabulary of the network authority service. */
import type {
  ChangePage,
  ConsumeExpectation,
  HostAccountId,
  HostKey,
  LeaseClock,
  NetworkId,
  NetworkLease,
  NetworkNodeId,
  NetworkEnvelope,
  NetworkPermit,
  NetworkReadProof,
  NetworkReceipt,
  NetworkRejection,
  TopologyView,
} from '@deepseek-ai/dsh-network-governance'

/** Network authority configuration. */
export interface NetworkAuthorityConfig {
  /** Harness home holding the identity key; absent means standard `DSH_HOME` resolution. */
  readonly dshHome?: string
  /** Longest offline lease term the root issues in milliseconds; zero, the default, issues none. */
  readonly offlineLeaseMaxMs?: number
  /** Kernel-provided account this root runs under, when no host admission binding supplies it. */
  readonly hostAccountId?: string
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
  }
  | {
    readonly kind: 'node'
    readonly networkId: NetworkId
    readonly rootId: NetworkNodeId
    readonly rootKey: string
    readonly hostAccountId: HostAccountId
    readonly nodeId: NetworkNodeId
    readonly joinedAt: number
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

/** The answer to one submitted command. */
export type NetworkApplyResult =
  | { readonly ok: true; readonly replayed: boolean; readonly receipt: NetworkReceipt }
  | NetworkRefusal

/** Whether one operation id ever committed. */
export type NetworkOperationResult =
  | { readonly ok: true; readonly status: 'committed'; readonly receipt: NetworkReceipt }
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
  readonly revision: number
  readonly acks: readonly AckRecord[]
  readonly offlineLeaseMaxMs: number
}

/** Options of an in-process authorization. */
export interface AuthorizeOptions {
  /** The node that will execute the request; defaults to this instance. */
  readonly executorId?: NetworkNodeId
}

/** The host's binding of this process: the kernel account it runs under and how the host admitted this start. */
export interface NetworkHostBinding {
  readonly hostAccountId: HostAccountId
  /** `managed` is the governed launch of the pinned identity, `exception` one more launch under a ticket, `free` an ungoverned account. */
  readonly launch: 'free' | 'managed' | 'exception'
  /** A managed launch: the network slot the host holds for this identity, from which the authority binds this home as a node. */
  readonly slot?: { readonly networkId: NetworkId; readonly rootId: NetworkNodeId; readonly rootKey: string }
}

/** The network a home is bound to as a node. */
export interface NodeBinding {
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
  readonly rootKey: string
  readonly hostAccountId: HostAccountId
}

/** What an executor presents with the operation it was asked to run. */
export interface ConsumeRequest {
  readonly expected: ConsumeExpectation
  /** The executor's time and whether it is trusted; defaults to the wall clock, trusted. */
  readonly clock?: LeaseClock
}
