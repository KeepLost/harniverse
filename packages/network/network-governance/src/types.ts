/** Instance network authority vocabulary shared by the root committer, node projections, and executors. */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { CanonicalValue } from './canonical.ts'

/** Random identifier of one governed tree; never a root's name or port. */
export type NetworkId = Branded<'NetworkId'>
/** Identity of one persistent instance; `life` is carried by its node record. */
export type NetworkNodeId = Branded<'NetworkNodeId'>
/** Identity of one parent-child edge. */
export type NetworkEdgeId = Branded<'NetworkEdgeId'>
/** Identity of one admission; a re-admission always mints a new one. */
export type NetworkAdmissionId = Branded<'NetworkAdmissionId'>
/** Identity of one rule. */
export type NetworkRuleId = Branded<'NetworkRuleId'>
/** Identity of one bilateral peer link; a new link between the same endpoints always mints a new one. */
export type NetworkPeerLinkId = Branded<'NetworkPeerLinkId'>
/** Client-minted idempotency key of one command. */
export type NetworkOpId = Branded<'NetworkOpId'>
/** Kernel-provided OS account identifier of a host slot, such as `uid:1000` or a Windows SID. */
export type HostAccountId = Branded<'HostAccountId'>

/** A free instance an approval keeps running under an account it reserves or places; the host binds it to a live launch. */
export interface AccountException {
  readonly instanceId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the instance's P-256 key. */
  readonly identityKey: string
  /** Canonical home the free instance runs under. */
  readonly canonicalHome: string
  /** The host's id of the live launch. */
  readonly launchId: string
}

/** How a command entered its signing instance and where that instance's own session log stood at signing. */
export interface Initiation {
  /** `session` is the instance's own agent run; `caller` a local caller outside any run. */
  readonly entry: 'session' | 'caller'
  /** `session`: the run's session and the log position at signing; a reader reconstructs the run's inputs from there. */
  readonly session?: { readonly id: string; readonly seq: number }
  /** `caller`: the principal its entry boundary authenticated and how; absent where none is known but the signing instance itself. */
  readonly caller?: CallerEntry
}

/** The principal behind a local entry outside any agent run, as the entry boundary that admitted it names it. */
export interface CallerEntry {
  /** The authenticated principal; an opaque name, never a credential. */
  readonly principal: string
  /**
   * How that principal was authenticated, such as `home-lease` for a process holding the home's lease or
   * `identity-key` for the signing instance's own steps.
   */
  readonly auth: string
}

/** The public key of one account's host admission service, which the root verifies reservation tickets against. */
export interface HostKey {
  readonly hostAccountId: HostAccountId
  /** Base64url DER SubjectPublicKeyInfo of the host service's P-256 key. */
  readonly hostKey: string
}

/** A host key the network honors: one its owner registered at creation, or one a `host.bind` decision bound later. */
export interface HostBinding extends HostKey {
  /** Revision of the `host.bind` decision; zero for a key registered at creation. */
  readonly boundRevision: number
}

/** Closed vocabulary of gated network actions; a rule names the subset it covers. */
export type NetworkAction =
  | 'child.create'
  | 'child.join'
  | 'free.start'
  | 'peer.open'
  | 'peer.use'
  | 'queue.publish'
  | 'queue.read'
  | 'queue.subscribe'
  | 'queue.audit'
  | 'rest.call'
  | 'file.export'
  | 'file.import'
  | 'queue.create'

/** Typed object a rule's scope can name. */
export type ScopeTarget =
  | { readonly kind: 'node'; readonly id: NetworkNodeId }
  | { readonly kind: 'subtree'; readonly id: NetworkNodeId }
  | { readonly kind: 'host'; readonly id: HostAccountId }
  | {
    /** A network destination: an outbound request, or an API call forwarded to the instance behind it. */
    readonly kind: 'endpoint'
    /** Normalized origin: lowercase scheme and host, a port only when it is not the scheme's default, no path. */
    readonly id: string
    /** The only HTTP method the target covers; absent covers every method. */
    readonly method?: string
    /** Path-segment prefix the target covers, a leading slash and no trailing slash except for the root `/`; absent covers every path. */
    readonly prefix?: string
    /** The concrete request path; only an authorization request carries it, never a rule. */
    readonly path?: string
  }

/** Actions and objects one rule covers. */
export interface RuleScope {
  /** Non-empty subset of {@link NetworkAction}. */
  readonly actions: readonly NetworkAction[]
  /** Non-empty set of typed objects. */
  readonly targets: readonly ScopeTarget[]
}

/** `delegated` lets the holder act alone inside the scope; `individual` additionally needs the issuer's signed approval per item. */
export type RuleMode = 'delegated' | 'individual'

/** Upper bounds a rule may narrow along a delegation chain; an absent bound is unlimited. */
export interface RuleLimits {
  /** Maximum not-ended direct edges the holder may have as a parent. */
  readonly maxChildren?: number
}

/** The rule an issuer delegated under; the root needs none. */
export type RuleBasis = NetworkRuleId | 'root'

/** Client-authored content of one rule. */
export interface RuleSpec {
  readonly ruleId: NetworkRuleId
  /** The node that may act under the rule. */
  readonly holder: NetworkNodeId
  readonly effect: 'allow' | 'deny'
  readonly scope: RuleScope
  readonly mode: RuleMode
  readonly limits: RuleLimits
  /** Unix milliseconds; the rule is effective while `now < validUntil`. */
  readonly validUntil: number
  /** Whether the holder may issue rules of its own under this one. */
  readonly redelegable: boolean
}

/** One persisted authorization; revocation keeps the record and stamps the time. */
export interface NetworkRule extends RuleSpec {
  readonly issuer: NetworkNodeId
  readonly basis: RuleBasis
  readonly revokedAt?: number
}

/** The governed tree; the root identity never transfers and the host keys its owner registered at creation stay its seed. */
export interface Network {
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
  /** Host admission services the owner registered when the network was created; a later binding is a decision. */
  readonly hosts: readonly HostKey[]
}

/** `destroyed` is a tombstone: the id is never born twice and never joins again. */
export type NodeLife = 'live' | 'destroyed'

/** Identity of one one-time execution permit. */
export type NetworkPermitId = Branded<'NetworkPermitId'>
/** Identity of one offline lease. */
export type NetworkLeaseId = Branded<'NetworkLeaseId'>

/** One instance identity bound to a pinned key and a host account. */
export interface NetworkNode {
  readonly nodeId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the instance's P-256 key. */
  readonly identityKey: string
  readonly hostAccountId: HostAccountId
  readonly life: NodeLife
}

/** `born` edges record their birth terms; `joined` edges always end by detach. */
export type EdgeKind = 'born' | 'joined'

/** What happens to a child when its parent identity is destroyed. */
export type ParentDeath = 'survive' | 'cascade' | 'detach'

/** An ended edge stays for provenance and never carries access. */
export type EdgeState = 'attached' | 'ended'

/** Where the edge's signatures came from and which decision committed them. */
export interface EdgeEvidence {
  /** `birth` lists consumed approvals; `consent` lists the joining endpoint's signature. */
  readonly kind: 'birth' | 'consent'
  readonly revision: number
  readonly signatures: readonly string[]
  /**
   * The network and revision this edge was first committed in, when that was another network: an edge a subtree
   * merge or a split carried in keeps its birth or consent evidence and names where it came from.
   */
  readonly origin?: { readonly networkId: NetworkId; readonly revision: number }
}

/** One parent-child relation; a node has at most one attached edge as the child. */
export interface ParentEdge {
  readonly edgeId: NetworkEdgeId
  readonly parentId: NetworkNodeId
  readonly childId: NetworkNodeId
  readonly kind: EdgeKind
  readonly parentDeath: ParentDeath
  readonly evidence: EdgeEvidence
  readonly state: EdgeState
  readonly endedAt?: number
}

/** Network membership of one edge; closing it never ends the edge. */
export interface Admission {
  readonly admissionId: NetworkAdmissionId
  readonly edgeId: NetworkEdgeId
  /** The node that may withdraw this admission. */
  readonly deciderId: NetworkNodeId
  readonly basis: RuleBasis
  /** Every issuer whose individual approval the admission needed, nearest to the root first. */
  readonly approvers: readonly NetworkNodeId[]
  readonly openedRevision: number
  readonly closedRevision?: number
}

/** Who signed a proposal: the designated approver, or the other endpoint of a join. */
export type ApprovalRole = 'approver' | 'parent' | 'child'

/** The endpoint of a peer link that did not sign the `peer.open` command; its consent was given at pairing. */
export interface LinkConsent {
  /** The registered node that consented; it must be the endpoint opposite the command's actor. */
  readonly endpointId: NetworkNodeId
  /** Unix milliseconds; the consent is stale once `now >= expiresAt`. */
  readonly expiresAt: number
  /** Base64url IEEE-P1363 signature over the peer link message, made with the endpoint's pinned key. */
  readonly signature: string
}

/** Detached signature over one proposal's digest, its role, and its deadline. */
export interface ApprovalProof {
  readonly approverId: NetworkNodeId
  readonly role: ApprovalRole
  /** Unix milliseconds; the proof is stale once `now >= expiresAt`. */
  readonly expiresAt: number
  /** Base64url IEEE-P1363 ECDSA/SHA-256 signature. */
  readonly signature: string
}

/** Closed set of state-changing operations. */
export type NetworkOperation =
  | {
    readonly type: 'child.create'
    readonly edgeId: NetworkEdgeId
    readonly admissionId: NetworkAdmissionId
    readonly parent: NetworkNodeId
    readonly child: NetworkNodeId
    /** Pinned key of the new identity; the host reservation binds it. */
    readonly childKey: string
    readonly hostAccountId: HostAccountId
    readonly parentDeath: 'survive' | 'cascade'
    readonly basis: RuleBasis
    readonly approvals: readonly ApprovalProof[]
    /** Free instances the same approval keeps running under the account; the host checks them when it reserves. */
    readonly freeExceptions: readonly AccountException[]
  }
  | {
    readonly type: 'child.join'
    readonly edgeId: NetworkEdgeId
    readonly admissionId: NetworkAdmissionId
    readonly parent: NetworkNodeId
    readonly child: NetworkNodeId
    /** The joining identity's pinned key; it registers the identity and must match a registered one. */
    readonly childKey: string
    /** The account the joining identity runs under. */
    readonly hostAccountId: HostAccountId
    readonly basis: RuleBasis
    /** The endpoint that did not sign the command consents here. */
    readonly consent: ApprovalProof
    readonly approvals: readonly ApprovalProof[]
    /** Free instances the same approval keeps running under the joining identity's account. */
    readonly freeExceptions: readonly AccountException[]
  }
  | { readonly type: 'host.bind'; readonly hostAccountId: HostAccountId; readonly hostKey: string }
  | { readonly type: 'op.abort'; readonly reason: string }
  | { readonly type: 'rule.delegate'; readonly rule: RuleSpec; readonly basis: RuleBasis }
  | { readonly type: 'rule.revoke'; readonly ruleId: NetworkRuleId; readonly reason: string }
  | { readonly type: 'admission.withdraw'; readonly admissionId: NetworkAdmissionId; readonly reason: string }
  | {
    readonly type: 'admission.changeMode'
    readonly basis: RuleBasis
    /** The rule that governs future admissions in its scope. */
    readonly rule: RuleSpec
    /** Existing admissions whose decider becomes the actor; empty changes the future only. */
    readonly existing: readonly NetworkAdmissionId[]
    readonly reason: string
  }
  | {
    readonly type: 'admission.readmit'
    readonly admissionId: NetworkAdmissionId
    readonly edgeId: NetworkEdgeId
    readonly basis: RuleBasis
    readonly approvals: readonly ApprovalProof[]
  }
  | { readonly type: 'edge.detach'; readonly edgeId: NetworkEdgeId; readonly reason: string }
  | { readonly type: 'node.destroy'; readonly nodeId: NetworkNodeId; readonly reason: string }
  | {
    readonly type: 'peer.open'
    readonly linkId: NetworkPeerLinkId
    /** The endpoint that proposed the link. */
    readonly left: NetworkNodeId
    /** The endpoint that accepted it. */
    readonly right: NetworkNodeId
    readonly basis: RuleBasis
    readonly approvals: readonly ApprovalProof[]
    /** The endpoint opposite the actor consents here; the actor's own command signature is its consent. */
    readonly consent: LinkConsent
  }
  | { readonly type: 'peer.close'; readonly linkId: NetworkPeerLinkId; readonly reason: string }
  | {
    readonly type: 'endpoint.register'
    /** Normalized origin this node serves business routes on, or `instance:<uuid>` for a runtime outside the network. */
    readonly endpointId: string
    /** The node that owns the endpoint; absent names the actor. */
    readonly ownerId?: NetworkNodeId
    /** The registered node that serves an origin endpoint; absent names the owner. */
    readonly instanceId?: NetworkNodeId
  }
  | { readonly type: 'endpoint.release'; readonly endpointId: string; readonly reason: string }
  | {
    /**
       * Join a whole tree: `child` is the root of another network and `snapshot` is that tree as its root signed it
       * over. Every member is registered here with fresh admissions, and the old domain is told to freeze.
       */
    readonly type: 'subtree.join'
    readonly edgeId: NetworkEdgeId
    readonly admissionId: NetworkAdmissionId
    readonly parent: NetworkNodeId
    readonly child: NetworkNodeId
    readonly childKey: string
    readonly hostAccountId: HostAccountId
    readonly basis: RuleBasis
    /** The joining root's signature over {@link subtreeHandoverMessage}: its consent to hand its whole tree over. */
    readonly consent: ApprovalProof
    readonly approvals: readonly ApprovalProof[]
    readonly freeExceptions: readonly AccountException[]
    readonly snapshot: SubtreeSnapshot
  }
  | {
    /** Freeze this network around one pending merge; only the root signs it, and nothing else commits until it ends. */
    readonly type: 'subtree.freeze'
    /** The operation id the joining parent will commit in the target network. */
    readonly opId: NetworkOpId
    readonly target: { readonly networkId: NetworkId; readonly rootId: NetworkNodeId; readonly rootKey: string }
    /** Digest of this root's whole tree at the freeze; the target must commit exactly that snapshot. */
    readonly digest: string
  }
  | {
    /** Record that the target network committed the merge; the root verifies the target's signed record. */
    readonly type: 'subtree.succeed'
    readonly record: SignedDecision
  }
  | {
    /** Unfreeze after the target network sealed the merge's operation id without committing it. */
    readonly type: 'subtree.restore'
    readonly termination: SignedDecision
  }
  | {
    /** Register one queue this node keeps as a subtree broker; the root's registry is what audit and publish resolve. */
    readonly type: 'queue.register'
    readonly queueId: string
    readonly basis: RuleBasis
    readonly approvals: readonly ApprovalProof[]
  }
  | {
    /** Close one registered queue: publishing stops, the audit log stays. The root names the broker it closes. */
    readonly type: 'queue.close'
    readonly queueId: string
    /** The broker whose queue closes; absent names the actor. */
    readonly brokerId?: NetworkNodeId
    readonly reason: string
  }
  | {
    /**
       * The first command of a network a split created: the new root adopts the subtree the old root's signed
       * decision cut loose under it, with fresh admissions.
       */
    readonly type: 'subtree.adopt'
    /** The old root's signed decision that carries the split. */
    readonly record: SignedDecision
    /** The network the subtree came from and the root whose signature the record must carry. */
    readonly predecessor: { readonly networkId: NetworkId; readonly rootId: NetworkNodeId; readonly rootKey: string }
  }

/** Operation name of one {@link NetworkOperation}. */
export type NetworkOperationName = NetworkOperation['type']

/** The `child.create` operation. */
export type BirthOperation = Extract<NetworkOperation, { readonly type: 'child.create' }>
/** The `child.join` operation. */
export type JoinOperation = Extract<NetworkOperation, { readonly type: 'child.join' }>
/** The `rule.delegate` operation. */
export type DelegateOperation = Extract<NetworkOperation, { readonly type: 'rule.delegate' }>
/** The `rule.revoke` operation. */
export type RevokeOperation = Extract<NetworkOperation, { readonly type: 'rule.revoke' }>
/** The `admission.withdraw` operation. */
export type WithdrawOperation = Extract<NetworkOperation, { readonly type: 'admission.withdraw' }>
/** The `admission.changeMode` operation. */
export type ChangeModeOperation = Extract<NetworkOperation, { readonly type: 'admission.changeMode' }>
/** The `admission.readmit` operation. */
export type ReadmitOperation = Extract<NetworkOperation, { readonly type: 'admission.readmit' }>
/** The `edge.detach` operation. */
export type DetachOperation = Extract<NetworkOperation, { readonly type: 'edge.detach' }>
/** The `node.destroy` operation. */
export type DestroyOperation = Extract<NetworkOperation, { readonly type: 'node.destroy' }>
/** The `host.bind` operation. */
export type HostBindOperation = Extract<NetworkOperation, { readonly type: 'host.bind' }>
/** The `op.abort` operation. */
export type AbortOperation = Extract<NetworkOperation, { readonly type: 'op.abort' }>
/** The `peer.open` operation. */
export type PeerOpenOperation = Extract<NetworkOperation, { readonly type: 'peer.open' }>
/** The `peer.close` operation. */
export type PeerCloseOperation = Extract<NetworkOperation, { readonly type: 'peer.close' }>
/** The `endpoint.register` operation. */
export type EndpointRegisterOperation = Extract<NetworkOperation, { readonly type: 'endpoint.register' }>
/** The `endpoint.release` operation. */
export type EndpointReleaseOperation = Extract<NetworkOperation, { readonly type: 'endpoint.release' }>
/** The `subtree.join` operation. */
export type SubtreeJoinOperation = Extract<NetworkOperation, { readonly type: 'subtree.join' }>
/** The `subtree.freeze` operation. */
export type SubtreeFreezeOperation = Extract<NetworkOperation, { readonly type: 'subtree.freeze' }>
/** The `subtree.succeed` operation. */
export type SubtreeSucceedOperation = Extract<NetworkOperation, { readonly type: 'subtree.succeed' }>
/** The `subtree.restore` operation. */
export type SubtreeRestoreOperation = Extract<NetworkOperation, { readonly type: 'subtree.restore' }>
/** The `queue.register` operation. */
export type QueueRegisterOperation = Extract<NetworkOperation, { readonly type: 'queue.register' }>
/** The `queue.close` operation. */
export type QueueCloseOperation = Extract<NetworkOperation, { readonly type: 'queue.close' }>
/** The `subtree.adopt` operation. */
export type SubtreeAdoptOperation = Extract<NetworkOperation, { readonly type: 'subtree.adopt' }>

/** A whole tree as its root handed it over: every node, every edge, and the digest both roots signed. */
export interface SubtreeSnapshot {
  /** The network the tree is handed over from. */
  readonly networkId: NetworkId
  /** {@link subtreeSnapshotDigest} of the nodes and edges. */
  readonly digest: string
  readonly nodes: readonly NetworkNode[]
  readonly edges: readonly ParentEdge[]
}

/**
 * A surviving node with children that a detach or a destruction cut loose: it becomes the root of a new network
 * that takes over the relations still attached under it.
 */
export interface SubtreeSplit {
  /** Derived from the ending decision; no two splits name the same network. */
  readonly networkId: NetworkId
  /** The surviving node that becomes the root. */
  readonly rootId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the surviving node's key. */
  readonly rootKey: string
  /** The attached edges inside the new root's subtree, which the new network carries over with their evidence. */
  readonly edges: readonly ParentEdge[]
  /** The members' nodes as the old tree registered them, the new root included. */
  readonly nodes: readonly NetworkNode[]
  /** Every host admission service the members' accounts are bound to, as the old tree bound them. */
  readonly hosts: readonly HostKey[]
}

/** A business address a node registered: where an instance, or a runtime outside the network, is reached. */
export interface NetworkEndpoint {
  /** Normalized origin, or `instance:<uuid>` for a runtime outside the network. */
  readonly endpointId: string
  /** The node that registered the endpoint and answers for the traffic it carries. */
  readonly ownerId: NetworkNodeId
  /** The registered node that serves this endpoint, when it is one. */
  readonly instanceId?: NetworkNodeId
  readonly registeredRevision: number
  readonly releasedRevision?: number
}

/** A queue one subtree broker keeps; the root's registry of it is what audit and publish resolve. */
export interface NetworkQueueRegistration {
  readonly networkId: NetworkId
  /** The node that keeps the queue's log. */
  readonly brokerId: NetworkNodeId
  readonly queueId: string
  readonly registeredRevision: number
  readonly closedRevision?: number
}

/** The network a frozen domain hands itself over to. */
export interface NetworkSuccessor {
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
  readonly rootKey: string
  /** The operation id the target network commits or seals the merge under. */
  readonly opId: NetworkOpId
  /** Digest of this network's tree at the freeze. */
  readonly digest: string
  /** `frozen` until this network records that the target committed, `succeeded` afterwards. */
  readonly phase: 'frozen' | 'succeeded'
}

/**
 * The operations that open an admission, a peer link, or a subtree broker's queue, and therefore carry signatures
 * over their proposal.
 */
export type AdmissionOperation =
  BirthOperation | JoinOperation | ReadmitOperation | PeerOpenOperation | SubtreeJoinOperation | QueueRegisterOperation

/** One bilateral peer link between two registered nodes; either endpoint may close it, and a closed link never reopens. */
export interface NetworkPeerLink {
  readonly linkId: NetworkPeerLinkId
  readonly left: NetworkNodeId
  readonly right: NetworkNodeId
  readonly openedRevision: number
  /** The consent the opening decision carried: the signature of the endpoint that did not sign the command. */
  readonly consent: LinkConsent
  readonly closedRevision?: number
  /** The endpoint that closed it. */
  readonly closedBy?: NetworkNodeId
}

/** One signed request; unknown fields, foreign networks, and unknown versions are rejected without retry. */
export interface NetworkCommand {
  readonly v: 1
  readonly networkId: NetworkId
  readonly opId: NetworkOpId
  /** Revision the author read before signing; a mismatch reports the current one. */
  readonly expectedRevision: number
  readonly actorId: NetworkNodeId
  /** The network the author declares as recipient. */
  readonly audience: NetworkId
  /** How this command entered the signing instance; taken from the trusted entry, never from the caller. */
  readonly initiation: Initiation
  readonly operation: NetworkOperation
}

/** Wire form of one submission: the command plus the actor's detached signature, and a birth's host reservation. */
export interface NetworkEnvelope {
  readonly command: NetworkCommand
  readonly proof: { readonly signature: string }
  /** A birth carries the host's reservation of the account slot; it binds the command's digest from outside the command. */
  readonly reservation?: ReservationTicket
}

/** Before and after of one admission whose decider changed. */
export interface AdmissionChange {
  readonly before: Admission
  readonly after: Admission
}

/** Where an adopted subtree came from: the old root's signed decision that cut it loose. */
export interface SubtreeSource {
  readonly networkId: NetworkId
  /** The root of the network the subtree came from. */
  readonly rootId: NetworkNodeId
  readonly rootKey: string
  /** Revision of the decision that ended the subtree's old parent edge. */
  readonly revision: number
  /** The old root's signature over that decision. */
  readonly signature: string
}

/** What one committed decision changed. */
export type DecisionDelta =
  | {
    readonly kind: 'admission.opened'
    readonly edge: ParentEdge
    readonly admission: Admission
    /** The identity this decision registered: every birth, and a join whose child was unknown. */
    readonly node?: NetworkNode
    /** The free instances the same approval kept running; absent for a re-admission. */
    readonly exceptions?: readonly AccountException[]
    /** The host reservation a birth was committed against. */
    readonly reservation?: { readonly reservationId: string; readonly hostGeneration: string }
  }
  | { readonly kind: 'admission.closed'; readonly admission: Admission }
  | {
    readonly kind: 'admission.modeChanged'
    readonly rule: NetworkRule
    readonly changed: readonly AdmissionChange[]
  }
  | { readonly kind: 'rule.issued'; readonly rule: NetworkRule }
  | { readonly kind: 'rule.revoked'; readonly rule: NetworkRule }
  | {
    readonly kind: 'edge.ended'
    readonly edge: ParentEdge
    readonly admissions: readonly Admission[]
    /** Surviving nodes under the detached child that become roots of their own networks. */
    readonly splits?: readonly SubtreeSplit[]
  }
  | { readonly kind: 'host.bound'; readonly host: HostBinding }
  /** The record that seals one operation id: nothing may commit under it afterwards. */
  | { readonly kind: 'op.aborted'; readonly opId: NetworkOpId }
  | {
    readonly kind: 'node.destroyed'
    readonly nodes: readonly NetworkNode[]
    readonly edges: readonly ParentEdge[]
    readonly admissions: readonly Admission[]
    /** Surviving nodes with children that become roots of their own networks. */
    readonly splits?: readonly SubtreeSplit[]
  }
  | { readonly kind: 'endpoint.registered'; readonly endpoint: NetworkEndpoint }
  | { readonly kind: 'endpoint.released'; readonly endpoint: NetworkEndpoint }
  | {
    readonly kind: 'subtree.joined'
    /** The joined edge from the new parent to the old root. */
    readonly edge: ParentEdge
    readonly admission: Admission
    /** Every node of the old tree, the old root included. */
    readonly nodes: readonly NetworkNode[]
    /** Every edge inside the old tree, carried over with its original evidence. */
    readonly edges: readonly ParentEdge[]
    /** Fresh admissions of the carried edges; nothing the old root issued carries over. */
    readonly admissions: readonly Admission[]
    /** The network the tree came from, the digest both roots signed, and the joining root's consent. */
    readonly source: { readonly networkId: NetworkId; readonly digest: string; readonly consent: string }
  }
  | {
    readonly kind: 'subtree.adopted'
    readonly nodes: readonly NetworkNode[]
    readonly edges: readonly ParentEdge[]
    readonly admissions: readonly Admission[]
    readonly source: SubtreeSource
  }
  | { readonly kind: 'subtree.frozen'; readonly successor: NetworkSuccessor }
  | { readonly kind: 'subtree.succeeded'; readonly successor: NetworkSuccessor; readonly record: SignedDecision }
  | { readonly kind: 'subtree.restored'; readonly successor: NetworkSuccessor; readonly termination: SignedDecision }
  | { readonly kind: 'queue.registered'; readonly registration: NetworkQueueRegistration }
  | { readonly kind: 'queue.closed'; readonly registration: NetworkQueueRegistration }
  | { readonly kind: 'peerLink.opened'; readonly link: NetworkPeerLink }
  | { readonly kind: 'peerLink.closed'; readonly link: NetworkPeerLink }

/** One immutable committed record; the sequence of decisions is the network's history. */
export interface NetworkDecision {
  readonly networkId: NetworkId
  /** One-based position in the history. */
  readonly revision: number
  /** Unix milliseconds by the root's clock when the record became durable; a fact for audit, never an order. */
  readonly committedAt: number
  readonly opId: NetworkOpId
  /** Digest of the exact command bytes this decision committed. */
  readonly commandDigest: string
  readonly actor: NetworkNodeId
  /** How the committed command entered its signing instance; it is part of the signed command. */
  readonly initiation: Initiation
  readonly operation: NetworkOperationName
  /** Id of the primary object the decision touched. */
  readonly subject: string
  readonly basis: RuleBasis
  /** Every id the decision created, changed, or closed. */
  readonly affectedIds: readonly string[]
  /** Nodes that must see this decision. */
  readonly recipients: readonly NetworkNodeId[]
  readonly reason?: string
  /** Signatures of the approvals this decision consumed; each is spent once. */
  readonly consumedApprovals: readonly string[]
  readonly delta: DecisionDelta
}

/** Full in-memory authority of one network, rebuilt by folding its decisions. */
export interface NetworkState {
  readonly network: Network
  readonly nodes: readonly NetworkNode[]
  readonly edges: readonly ParentEdge[]
  readonly admissions: readonly Admission[]
  readonly rules: readonly NetworkRule[]
  /** Host admission services whose reservation tickets the root honors, by account. */
  readonly hosts: readonly HostBinding[]
  /** Bilateral peer links between registered nodes; a projection of the decisions that opened and closed them. */
  readonly peerLinks: readonly NetworkPeerLink[]
  /** Business addresses nodes registered; released ones keep their record and carry no traffic. */
  readonly endpoints: readonly NetworkEndpoint[]
  /** Queues subtree brokers keep, as they registered them at the root. */
  readonly registrations: readonly NetworkQueueRegistration[]
  /** Set while this domain is frozen for, or handed over to, another network; nothing here signs business then. */
  readonly successor?: NetworkSuccessor
  readonly decisions: readonly NetworkDecision[]
  /**
   * The highest revision this holder has accounted for, visible or not. A root holds every decision, so it is the last
   * one's revision; a node skips the decisions its read domain hides and still advances to the cursor the root reported.
   */
  readonly throughRevision?: number
}

/** What the author of a rejected command may do next. */
export type NetworkRetry = 'never' | 'refresh' | 'reconnect' | 'afterApproval'

/** Closed rejection reasons; clients match on the value, never on `detail`. */
export type NetworkErrorReason =
  | 'INVALID_COMMAND'
  | 'INVALID_PROOF'
  | 'EXPIRED'
  | 'STALE_REVISION'
  | 'OP_ID_CONFLICT'
  | 'PARENT_CONFLICT'
  | 'CYCLE'
  | 'HAS_SUBTREE'
  | 'EXISTING_IDENTITY'
  | 'BIRTH_IMMUTABLE'
  | 'ALREADY_DESTROYED'
  | 'NOT_FOUND'
  | 'NOT_DECIDER'
  | 'ADMISSION_CLOSED'
  | 'DENIED'
  | 'APPROVAL_REQUIRED'
  | 'SCOPE_VIOLATION'
  | 'QUOTA_EXCEEDED'
  | 'STATE_CORRUPT'
  | 'AUTHORITY_UNAVAILABLE'
  | 'OUTCOME_UNKNOWN'
  | 'NETWORK_FROZEN'
  | 'BROKER_UNAVAILABLE'
  | 'BROKER_FULL'
  | 'RETENTION_GAP'
  | 'NO_COMMON_AUTHORITY'
  | 'DEST_EXISTS'
  | 'SOURCE_CHANGED'
  | 'DIGEST_MISMATCH'
  | 'NO_SPACE'
  | 'DIRECT_PATH_UNAVAILABLE'
  /** The entry log could not hold a local entry's command durably; nothing was signed for it. */
  | 'ENTRY_LOG_UNAVAILABLE'

/** Typed rejection with no secret material. */
export interface NetworkRejection {
  readonly reason: NetworkErrorReason
  readonly opId?: NetworkOpId
  readonly observedRevision?: number
  readonly retry: NetworkRetry
  /** Short non-secret context. */
  readonly detail: string
}

/** Original answer of one committed command; a replay returns the same values. */
export interface NetworkReceipt {
  readonly opId: NetworkOpId
  readonly revision: number
  readonly affectedIds: readonly string[]
}

/** Result of submitting one envelope; either branch carries the state to continue from. */
export type NetworkOutcome =
  | { readonly ok: true; readonly replayed: boolean; readonly receipt: NetworkReceipt; readonly state: NetworkState }
  | { readonly ok: false; readonly rejection: NetworkRejection; readonly state: NetworkState }

/** Outcome of policy evaluation for one actor, action, and set of objects. */
export type AuthorizationVerdict =
  | { readonly kind: 'deny' }
  | { readonly kind: 'individual'; readonly rules: readonly NetworkRuleId[]; readonly approvers: readonly [NetworkNodeId, ...NetworkNodeId[]] }
  | { readonly kind: 'delegated'; readonly rules: readonly NetworkRuleId[] }
  | { readonly kind: 'none' }

/** One evaluation request. */
export interface AuthorizationRequest {
  readonly actorId: NetworkNodeId
  readonly action: NetworkAction
  /** Typed objects the operation touches; a rule matches when it covers any of them. */
  readonly targets: readonly ScopeTarget[]
  readonly now: number
}

/** One committed decision as the root stores and publishes it; a node verifies the signature before folding. */
export interface SignedDecision {
  readonly decision: NetworkDecision
  /** The root's signature over {@link decisionMessage}. */
  readonly signature: string
}

/** An approver's signature over one exact data request, spent with the permit it helps issue. */
export interface RequestApproval {
  readonly approverId: NetworkNodeId
  /** Unix milliseconds; the approval is stale once `now >= expiresAt`. */
  readonly expiresAt: number
  /** Base64url IEEE-P1363 ECDSA/SHA-256 signature over {@link requestApprovalMessage}. */
  readonly signature: string
}

/** One gated data operation submitted for a permit or a lease. */
export interface AuthorizationInput {
  readonly actorId: NetworkNodeId
  readonly action: NetworkAction
  /** Typed objects the operation touches; a rule matches when it covers any of them. */
  readonly targets: readonly ScopeTarget[]
  /** Canonical description of the exact resource; its digest is bound into every token. */
  readonly resource: CanonicalValue
  /** Approvals the actor carries for rules in `individual` mode. */
  readonly approvals: readonly RequestApproval[]
}

/** A host's durable reservation of one account slot for a birth that has not committed at the root yet. */
export interface HostReservation {
  /** Random identifier of the reservation. */
  readonly reservationId: string
  readonly networkId: NetworkId
  /** The operation the reservation is held for. */
  readonly opId: NetworkOpId
  /** The node that will submit the birth. */
  readonly actorId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the submitting parent's key. */
  readonly parentKey: string
  /** The network's root identity. */
  readonly rootId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the network's root. */
  readonly rootKey: string
  /** Digest of the exact command the reservation covers. */
  readonly commandDigest: string
  readonly childId: NetworkNodeId
  readonly childKey: string
  readonly hostAccountId: HostAccountId
  /** Canonical home the host reserved for the new identity. */
  readonly canonicalHome: string
  /** Digest of the account's running instance set when the reservation was made. */
  readonly runningSetDigest: string
  /** Generation of the admitting host service. */
  readonly hostGeneration: string
  /** Unix milliseconds; the reservation is void once `now >= expiresAt`. */
  readonly expiresAt: number
}

/** One reservation with the host admission service's signature over {@link reservationMessage}. */
export interface ReservationTicket {
  readonly reservation: HostReservation
  readonly signature: string
}

/** A single-launch admission for one more free instance under a governed account, signed by the managed instance's parent. */
export interface FreeStartTicket {
  readonly ticketId: string
  /** The host-issued challenge this ticket redeems. */
  readonly challenge: string
  readonly hostAccountId: HostAccountId
  /** Canonical home the free instance runs under. */
  readonly canonicalHome: string
  readonly instanceId: NetworkNodeId
  /** Unix milliseconds; the ticket is void once `now >= expiresAt`. */
  readonly expiresAt: number
  /** The parent's signature over {@link freeStartMessage}. */
  readonly signature: string
}

/** A single-use execution permit bound to one request; it expires within five seconds and is never a session right. */
export interface NetworkPermit {
  readonly permitId: NetworkPermitId
  readonly actorId: NetworkNodeId
  /** The network the permit is presented in. */
  readonly audience: NetworkId
  /** The only node that may consume the permit. */
  readonly executorId: NetworkNodeId
  readonly action: NetworkAction
  /** Digest of the request's canonical resource description. */
  readonly resourceDigest: string
  /** Open admissions on the actor's and the executor's paths at issuance, root first. */
  readonly pathAdmissionIds: readonly NetworkAdmissionId[]
  /** Revision at issuance; a path admission closed afterwards voids the permit. */
  readonly revision: number
  /** Unix milliseconds; the permit is stale once `now >= expiresAt`. */
  readonly expiresAt: number
  /** The root's signature over {@link permitMessage}. */
  readonly signature: string
}

/** A time-bounded offline authorization for one business action, valid only while the holder has received no later decision. */
export interface NetworkLease {
  readonly leaseId: NetworkLeaseId
  /** The node that may act under the lease while the root is unreachable. */
  readonly holder: NetworkNodeId
  /** The network the lease is presented in. */
  readonly audience: NetworkId
  /** The only node that may honor the lease. */
  readonly executorId: NetworkNodeId
  readonly action: NetworkAction
  /** Digest of the request's canonical resource description. */
  readonly resourceDigest: string
  /** Open admissions on the holder's and the executor's paths at issuance, root first. */
  readonly pathAdmissionIds: readonly NetworkAdmissionId[]
  /** Revision at issuance; any later decision the holder receives voids the lease. */
  readonly revision: number
  readonly issuedAt: number
  /** Unix milliseconds; the lease is stale once `now >= expiresAt`. */
  readonly expiresAt: number
  /** The root's signature over {@link leaseMessage}. */
  readonly signature: string
}

/** Result of asking the authority for a data operation. */
export type AuthorizationResult =
  | { readonly kind: 'permit'; readonly permit: NetworkPermit }
  | { readonly kind: 'rejected'; readonly rejection: NetworkRejection }

/** Signature a reader or an acknowledger puts on one exact `network.*` read request. */
export interface NetworkReadProof {
  /** The registered node whose key signed the request. */
  readonly viewerId: NetworkNodeId
  /** Unix milliseconds; the proof is stale outside {@link READ_PROOF_SKEW_MS}. */
  readonly timestamp: number
  /** Random nonce distinguishing two reads issued in the same millisecond. */
  readonly nonce: string
  /** Base64url IEEE-P1363 ECDSA/SHA-256 signature over {@link readRequestMessage}. */
  readonly signature: string
}

/** Cursor fields shared by one cut of the history. */
interface ChangeCursor {
  readonly networkId: NetworkId
  /** Revision the page was cut at. */
  readonly asOfRevision: number
  /** Cursor the viewer may advance to; invisible decisions still count. */
  readonly throughRevision: number
}

/** One page of the committed history as one viewer may see it; the root attaches each signature before publishing. */
export interface ChangeSlice extends ChangeCursor {
  readonly decisions: readonly NetworkDecision[]
}

/** One published page of the committed history. */
export interface ChangePage extends ChangeCursor {
  readonly decisions: readonly SignedDecision[]
}

/** The committed tree as one viewer may see it, cut at one revision. */
export interface TopologyView {
  readonly networkId: NetworkId
  readonly asOfRevision: number
  readonly nodes: readonly NetworkNode[]
  readonly edges: readonly ParentEdge[]
  readonly admissions: readonly Admission[]
  readonly rules: readonly NetworkRule[]
  /** Peer links with an endpoint among the visible nodes. */
  readonly peerLinks: readonly NetworkPeerLink[]
  /** Every active business address of the network: routing clues any node may read. */
  readonly endpoints: readonly NetworkEndpoint[]
  /** Every open queue registration of the network. */
  readonly registrations: readonly NetworkQueueRegistration[]
}
