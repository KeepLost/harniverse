/** Wire and configuration vocabulary of the network authority service. */
import type {
  AuthorizationInput,
  AuthorizationResult,
  ChangePage,
  ConsumeExpectation,
  EdgeKind,
  HostAccountId,
  NetworkAction,
  HostKey,
  LeaseClock,
  NetworkAdmissionId,
  NetworkEdgeId,
  NetworkEndpoint,
  NetworkEnvelope,
  NetworkId,
  NetworkLease,
  NetworkNodeId,
  NetworkOperationName,
  NetworkOpId,
  NetworkPeerLink,
  NetworkPermit,
  NetworkQueueRegistration,
  NetworkRule,
  NetworkReadProof,
  NetworkReceipt,
  NetworkRejection,
  NetworkSuccessor,
  NodeLife,
  ScopeTarget,
  SignedDecision,
  TopologyView,
} from '@deepseek-ai/dsh-network-governance'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Emitted after one signed command's record is durable; the authority's state already holds it.
     * @mode emit
     * @param record - the committed decision and the root's signature.
     */
    'network/decision'(record: SignedDecision): void
    /**
     * Emitted after one viewer's acknowledgement is durable.
     * @mode emit
     * @param record - the acknowledgement.
     */
    'network/ack'(record: AckRecord): void
  }
}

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

/** One node of the tree as the management plane lists it. */
export interface NetworkNodeRow {
  readonly nodeId: NetworkNodeId
  readonly identityKey: string
  readonly hostAccountId: HostAccountId
  readonly life: NodeLife
  /**
   * `root` for the root; under an attached edge, `attached` while the edge's admission is open and `withdrawn` while it
   * is closed; `ended` where the node's edge ended and for a node that never had one.
   */
  readonly relation: 'root' | 'attached' | 'withdrawn' | 'ended'
  /** The node's attached edge; absent for the root and for a node whose edge ended. */
  readonly edge?: { readonly edgeId: NetworkEdgeId; readonly parentId: NetworkNodeId; readonly kind: EdgeKind }
  /** The edge's open admission and the instance that decides over it; absent while the admission is closed. */
  readonly admission?: { readonly admissionId: NetworkAdmissionId; readonly deciderId: NetworkNodeId }
  /** Decisions addressed to the node after the last one it acknowledged; the root holds every decision, so it counts none. */
  readonly unconfirmed: number
  /** The revision the node last acknowledged, and when; absent where it never acknowledged one. */
  readonly acknowledged?: { readonly throughRevision: number; readonly at: number }
}

/** Operational facts of one queue this instance keeps a log for. */
export interface QueueFigures {
  readonly queueId: string
  /** The offset the next accepted message takes: the length of the log. */
  readonly nextOffset: number
  /** Deliveries the log still holds as pending: never delivered, or delivered and not yet acknowledged. */
  readonly pendingDeliveries: number
  /** Delivery attempts that did not settle, summed over the log since it was kept. */
  readonly redeliveries: number
  /** Deliveries the log holds as skipped, by reason. */
  readonly skipped: { readonly expired: number; readonly unsubscribed: number; readonly pathClosed: number }
}

/** Operational facts of the message queues this instance takes part in. */
export interface QueueOverview {
  /** Each queue this instance keeps a log for. */
  readonly queues: readonly QueueFigures[]
  /** Entries this instance's inbox holds that no session has taken yet. */
  readonly inboxPending: number
  /** Entries this instance's inbox holds, taken and skipped alike. */
  readonly inboxEntries: number
  /** Audit reads this instance answered below what retention kept. */
  readonly retentionGaps: number
  /** UTF-8 body bytes this instance still keeps, and the budget it may hold. */
  readonly keptBytes: number
  readonly diskBudgetBytes: number
}

/** Operational facts of the file transfers this instance takes part in. */
export interface TransferOverview {
  /** Records this instance holds in each state. */
  readonly authorized: number
  readonly copying: number
  readonly committed: number
  readonly cancelled: number
  readonly failed: number
  /** Bytes staged for the copies this instance receives and has not finished. */
  readonly stagingBytes: number
  /** Staged bytes older than the staging term; the next pass fails their transfers as `staging-expired`. */
  readonly expiredStagingBytes: number
  /** Exports this instance holds pinned for the copies it serves. */
  readonly pins: number
  readonly stagingTtlMs: number
}

/** What the management plane shows of one network: the status, each node with its last confirmation, and the operational facts. */
export interface NetworkOverview {
  readonly status: AuthorityStatus
  /** The host's revision memory against the committed revision; absent where no host admission provider is bound. */
  readonly host?: { readonly watermark: number; readonly applied: boolean }
  readonly nodes: readonly NetworkNodeRow[]
  readonly endpoints: readonly NetworkEndpoint[]
  readonly registrations: readonly NetworkQueueRegistration[]
  readonly peerLinks: readonly NetworkPeerLink[]
  /** Every rule the network holds, revoked ones beside the rules in force. */
  readonly rules: readonly NetworkRule[]
  /** Every period the entry log cannot account for. */
  readonly entryGaps: readonly EntryGap[]
  /** Facts of the message queues; absent where the composition mounts no queue service. */
  readonly queue?: QueueOverview
  /** Facts of the file transfers; absent where the composition mounts no transfer service. */
  readonly transfer?: TransferOverview
}

/** The relation operations the owner submits through the management plane, each named as the governance kernel names it. */
export type NetworkRelationOperation =
  | 'admission.withdraw'
  | 'admission.readmit'
  | 'edge.detach'
  | 'node.destroy'
  | 'endpoint.register'
  | 'endpoint.release'
  | 'rule.delegate'
  | 'rule.revoke'

/** A rule the owner issues through the management plane, as the kernel's rule specification names it. */
export interface NetworkRuleInput {
  /** The id the rule takes; the home mints one where the request names none. */
  readonly ruleId?: string
  /** The node that may act under the rule. */
  readonly holder: string
  readonly actions: readonly NetworkAction[]
  /** What the rule covers; the holder's own node where the request names none. */
  readonly targets?: readonly ScopeTarget[]
  readonly mode: 'delegated' | 'individual'
  /** The most not-ended direct edges the holder may have as a parent; absent leaves it unlimited. */
  readonly maxChildren?: number
  /** Unix milliseconds; the rule is effective while `now` is below it. */
  readonly validUntil: number
  /** Whether the holder may issue rules of its own under this one. */
  readonly redelegable: boolean
}

/** The owner's submission of one relation operation as this home; each operation reads its own fields. */
export interface NetworkRelationRequest {
  readonly operation: NetworkRelationOperation
  /** `admission.withdraw`: the open admission to close. */
  readonly admissionId?: string
  /** `admission.readmit` and `edge.detach`: the attached edge. */
  readonly edgeId?: string
  /** `node.destroy`: the node. */
  readonly nodeId?: string
  /** `endpoint.register` and `endpoint.release`: the address. */
  readonly endpointId?: string
  /** `endpoint.register`: the runtime outside the network the address is registered for. */
  readonly instanceId?: string
  /** `admission.readmit` and `rule.delegate`: the basis the issuer holds; the root names `root`. */
  readonly basis?: string
  /** `rule.delegate`: the rule to issue. */
  readonly rule?: NetworkRuleInput
  /** `rule.revoke`: the rule to revoke. */
  readonly ruleId?: string
  /** The reason the operation names. */
  readonly reason?: string
}

/** The answer to one submitted relation operation: the receipt, or the typed refusal. */
export type NetworkRelationResult = { readonly ok: true; readonly replayed: boolean; readonly receipt: NetworkReceipt } | NetworkRefusal

/** The owner's read of one queue's audit body, answered by the broker that keeps the log. */
export interface NetworkAuditRequest {
  /** The instance that keeps the queue's log. */
  readonly brokerId: string
  readonly queueId: string
  /** The first offset to read, inclusive. */
  readonly fromOffset: number
  /** The last offset to read, inclusive; the broker cuts a missing end at its page. */
  readonly toOffset?: number
  /** Why the log is read; the broker records it beside the page. */
  readonly reason: string
}

/** One message of a queue's audit body. */
export interface NetworkAuditEntry {
  readonly offset: number
  readonly sender: NetworkNodeId
  readonly messageId: string
  readonly target: 'subscribers' | { readonly kind: 'instance'; readonly id: NetworkNodeId }
  readonly body: string
  /** Unix milliseconds of the commit. */
  readonly acceptedAt: number
  readonly deliverUntil: number
}

/** The record of one audit read, returned beside its page. */
export interface NetworkAuditRead {
  /** The instance that read. */
  readonly caller: NetworkNodeId
  readonly reason: string
  /** Unix milliseconds of the read. */
  readonly at: number
  /** The first offset requested. */
  readonly fromOffset: number
  /** The last offset served: the requested end, cut at the end of the log. */
  readonly toOffset: number
  /** How many entries the page holds. */
  readonly count: number
}

/** One page of a queue's audit body with the record of the read; the same page the queue service answers `auditRead` with. */
export interface NetworkAuditPage {
  readonly entries: readonly NetworkAuditEntry[]
  readonly audit: NetworkAuditRead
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
