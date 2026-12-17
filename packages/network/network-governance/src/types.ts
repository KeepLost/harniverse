/** Instance network authority vocabulary shared by the root committer, node projections, and executors. */
import type { Branded } from '@deepseek-ai/dsh-brand'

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
/** Client-minted idempotency key of one command. */
export type NetworkOpId = Branded<'NetworkOpId'>
/** Kernel-provided OS account identifier of a host slot, such as `uid:1000` or a Windows SID. */
export type HostAccountId = Branded<'HostAccountId'>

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

/** Typed object a rule's scope can name. */
export type ScopeTarget =
  | { readonly kind: 'node'; readonly id: NetworkNodeId }
  | { readonly kind: 'subtree'; readonly id: NetworkNodeId }
  | { readonly kind: 'host'; readonly id: HostAccountId }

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

/** The governed tree; the root identity never transfers. */
export interface Network {
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
}

/** `destroyed` is a tombstone: the id is never born twice and never joins again. */
export type NodeLife = 'live' | 'destroyed'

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
  }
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

/** The operations that open an admission and therefore carry signatures over their proposal. */
export type AdmissionOperation = BirthOperation | JoinOperation | ReadmitOperation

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
  readonly operation: NetworkOperation
}

/** Wire form of one submission: the command plus the actor's detached signature. */
export interface NetworkEnvelope {
  readonly command: NetworkCommand
  readonly proof: { readonly signature: string }
}

/** Before and after of one admission whose decider changed. */
export interface AdmissionChange {
  readonly before: Admission
  readonly after: Admission
}

/** What one committed decision changed. */
export type DecisionDelta =
  | { readonly kind: 'network.create'; readonly node: NetworkNode }
  | { readonly kind: 'admission.opened'; readonly edge: ParentEdge; readonly admission: Admission }
  | { readonly kind: 'admission.closed'; readonly admission: Admission }
  | {
    readonly kind: 'admission.modeChanged'
    readonly rule: NetworkRule
    readonly changed: readonly AdmissionChange[]
  }
  | { readonly kind: 'rule.issued'; readonly rule: NetworkRule }
  | { readonly kind: 'rule.revoked'; readonly rule: NetworkRule }
  | { readonly kind: 'edge.ended'; readonly edge: ParentEdge; readonly admissions: readonly Admission[] }
  | {
    readonly kind: 'node.destroyed'
    readonly nodes: readonly NetworkNode[]
    readonly edges: readonly ParentEdge[]
    readonly admissions: readonly Admission[]
  }

/** One immutable committed record; the sequence of decisions is the network's history. */
export interface NetworkDecision {
  readonly networkId: NetworkId
  /** One-based position in the history. */
  readonly revision: number
  readonly opId: NetworkOpId
  /** Digest of the exact command bytes this decision committed. */
  readonly commandDigest: string
  readonly actor: NetworkNodeId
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
  readonly decisions: readonly NetworkDecision[]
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
