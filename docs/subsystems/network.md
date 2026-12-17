# Instance network

English | [中文](network.zh.md)

The instance network is the authority a governed tree of Harniverse instances answers to: which identities exist, how they are related, who may admit or withdraw whom, and which signed command committed each fact. [dsh-network-governance](../../packages/network/network-governance/README.md) is its pure library: it verifies signed commands, evaluates rules, and applies transitions without touching storage or mounting a plugin. A home-anchored identity and its P-256 key come from [the peer subsystem](peer.md); pairing alone creates no relation here. Design rationale lives in [the instance network Agent Note](../../.agents/notes/proposed/architecture/2026-12-16-instance-network-authority-and-gating.md).

Sources: [`types.ts`](../../packages/network/network-governance/src/types.ts), [`canonical.ts`](../../packages/network/network-governance/src/canonical.ts), [`rules.ts`](../../packages/network/network-governance/src/rules.ts), [`topology.ts`](../../packages/network/network-governance/src/topology.ts), [`transition.ts`](../../packages/network/network-governance/src/transition.ts)

## Records

An instance is a `NetworkNode`; a `ParentEdge` relates a parent to a child and is `born` or `joined`; an `Admission` opens one edge for network access and belongs to the network, not to the identity. A node has at most one attached edge, the root has none, and the tree never contains a cycle. Destroying an identity leaves a tombstone and ends every edge it touches; the birth term of each child edge decides whether that child is destroyed with it or survives. Closing an admission never deletes an edge, a node, or a decision.

```ts type-equiv
/** Random identifier of one governed tree; never a root's name or port. */
type NetworkId = Branded<'NetworkId'>
```

```ts type-equiv
/** Identity of one persistent instance; `life` is carried by its node record. */
type NetworkNodeId = Branded<'NetworkNodeId'>
```

```ts type-equiv
/** Identity of one parent-child edge. */
type NetworkEdgeId = Branded<'NetworkEdgeId'>
```

```ts type-equiv
/** Identity of one admission; a re-admission always mints a new one. */
type NetworkAdmissionId = Branded<'NetworkAdmissionId'>
```

```ts type-equiv
/** Identity of one rule. */
type NetworkRuleId = Branded<'NetworkRuleId'>
```

```ts type-equiv
/** Client-minted idempotency key of one command. */
type NetworkOpId = Branded<'NetworkOpId'>
```

```ts type-equiv
/** Kernel-provided OS account identifier of a host slot, such as `uid:1000` or a Windows SID. */
type HostAccountId = Branded<'HostAccountId'>
```

```ts type-equiv
/** The governed tree; the root identity never transfers. */
interface Network {
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
}
```

```ts type-equiv
/** `destroyed` is a tombstone: the id is never born twice and never joins again. */
type NodeLife = 'live' | 'destroyed'
```

```ts type-equiv
/** One instance identity bound to a pinned key and a host account. */
interface NetworkNode {
  readonly nodeId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the instance's P-256 key. */
  readonly identityKey: string
  readonly hostAccountId: HostAccountId
  readonly life: NodeLife
}
```

```ts type-equiv
/** `born` edges record their birth terms; `joined` edges always end by detach. */
type EdgeKind = 'born' | 'joined'
```

```ts type-equiv
/** What happens to a child when its parent identity is destroyed. */
type ParentDeath = 'survive' | 'cascade' | 'detach'
```

```ts type-equiv
/** An ended edge stays for provenance and never carries access. */
type EdgeState = 'attached' | 'ended'
```

```ts type-equiv
/** Where the edge's signatures came from and which decision committed them. */
interface EdgeEvidence {
  /** `birth` lists consumed approvals; `consent` lists the joining endpoint's signature. */
  readonly kind: 'birth' | 'consent'
  readonly revision: number
  readonly signatures: readonly string[]
}
```

```ts type-equiv
/** One parent-child relation; a node has at most one attached edge as the child. */
interface ParentEdge {
  readonly edgeId: NetworkEdgeId
  readonly parentId: NetworkNodeId
  readonly childId: NetworkNodeId
  readonly kind: EdgeKind
  readonly parentDeath: ParentDeath
  readonly evidence: EdgeEvidence
  readonly state: EdgeState
  readonly endedAt?: number
}
```

```ts type-equiv
/** Network membership of one edge; closing it never ends the edge. */
interface Admission {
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
```

## Rules

A rule names the actions and typed objects its holder may act on. `delegated` lets the holder act alone inside the scope; `individual` additionally needs the issuer's signed approval for each item. A rule can only narrow the rule it was delegated under, and the root issues its own.

```ts type-equiv
/** Closed vocabulary of gated network actions; a rule names the subset it covers. */
type NetworkAction =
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
```

```ts type-equiv
/** Typed object a rule's scope can name. */
type ScopeTarget =
  | { readonly kind: 'node'; readonly id: NetworkNodeId }
  | { readonly kind: 'subtree'; readonly id: NetworkNodeId }
  | { readonly kind: 'host'; readonly id: HostAccountId }
```

```ts type-equiv
/** Actions and objects one rule covers. */
interface RuleScope {
  /** Non-empty subset of {@link NetworkAction}. */
  readonly actions: readonly NetworkAction[]
  /** Non-empty set of typed objects. */
  readonly targets: readonly ScopeTarget[]
}
```

```ts type-equiv
/** `delegated` lets the holder act alone inside the scope; `individual` additionally needs the issuer's signed approval per item. */
type RuleMode = 'delegated' | 'individual'
```

```ts type-equiv
/** Upper bounds a rule may narrow along a delegation chain; an absent bound is unlimited. */
interface RuleLimits {
  /** Maximum not-ended direct edges the holder may have as a parent. */
  readonly maxChildren?: number
}
```

```ts type-equiv
/** The rule an issuer delegated under; the root needs none. */
type RuleBasis = NetworkRuleId | 'root'
```

```ts type-equiv
/** Client-authored content of one rule. */
interface RuleSpec {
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
```

```ts type-equiv
/** One persisted authorization; revocation keeps the record and stamps the time. */
interface NetworkRule extends RuleSpec {
  readonly issuer: NetworkNodeId
  readonly basis: RuleBasis
  readonly revokedAt?: number
}
```

## Commands

Every change is one signed command. Its signature covers the canonical digest of the whole command under the `harniverse-network-command/1:` label; an approval or a join consent covers the digest of the operation's proposal fields under `harniverse-network-approval/1:` together with its role and deadline. A digest is taken over `CanonicalValue`, the JSON subset below.

```ts type-equiv
/** Who signed a proposal: the designated approver, or the other endpoint of a join. */
type ApprovalRole = 'approver' | 'parent' | 'child'
```

```ts type-equiv
/** Detached signature over one proposal's digest, its role, and its deadline. */
interface ApprovalProof {
  readonly approverId: NetworkNodeId
  readonly role: ApprovalRole
  /** Unix milliseconds; the proof is stale once `now >= expiresAt`. */
  readonly expiresAt: number
  /** Base64url IEEE-P1363 ECDSA/SHA-256 signature. */
  readonly signature: string
}
```

```ts type-equiv
/** Closed set of state-changing operations. */
type NetworkOperation =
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
```

```ts type-equiv
/** One signed request; unknown fields, foreign networks, and unknown versions are rejected without retry. */
interface NetworkCommand {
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
```

```ts type-equiv
/** Wire form of one submission: the command plus the actor's detached signature. */
interface NetworkEnvelope {
  readonly command: NetworkCommand
  readonly proof: { readonly signature: string }
}
```

```ts type-equiv
/** JSON subset a command can carry: every number is a safe integer and no key holds `undefined`. */
type CanonicalValue =
  | string
  | boolean
  | number
  | null
  | readonly CanonicalValue[]
  | object
```

## Decisions

Every applied command appends exactly one decision. The history is the only authority: nodes, edges, admissions, and rules are projections of it, and a projection is rebuilt by folding the decisions in order.

```ts type-equiv
/** Before and after of one admission whose decider changed. */
interface AdmissionChange {
  readonly before: Admission
  readonly after: Admission
}
```

```ts type-equiv
/** What one committed decision changed. */
type DecisionDelta =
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
```

```ts type-equiv
/** One immutable committed record; the sequence of decisions is the network's history. */
interface NetworkDecision {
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
```

```ts type-equiv
/** Full in-memory authority of one network, rebuilt by folding its decisions. */
interface NetworkState {
  readonly network: Network
  readonly nodes: readonly NetworkNode[]
  readonly edges: readonly ParentEdge[]
  readonly admissions: readonly Admission[]
  readonly rules: readonly NetworkRule[]
  readonly decisions: readonly NetworkDecision[]
}
```

## Outcomes

A submission returns the receipt of the decision it produced, or a typed rejection that leaves the state untouched. `retry` tells the author what to do next: rebuild the command against the current revision, wait for an approval, or give up.

```ts type-equiv
/** What the author of a rejected command may do next. */
type NetworkRetry = 'never' | 'refresh' | 'reconnect' | 'afterApproval'
```

```ts type-equiv
/** Closed rejection reasons; clients match on the value, never on `detail`. */
type NetworkErrorReason =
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
```

```ts type-equiv
/** Typed rejection with no secret material. */
interface NetworkRejection {
  readonly reason: NetworkErrorReason
  readonly opId?: NetworkOpId
  readonly observedRevision?: number
  readonly retry: NetworkRetry
  /** Short non-secret context. */
  readonly detail: string
}
```

```ts type-equiv
/** Original answer of one committed command; a replay returns the same values. */
interface NetworkReceipt {
  readonly opId: NetworkOpId
  readonly revision: number
  readonly affectedIds: readonly string[]
}
```

```ts type-equiv
/** Result of submitting one envelope; either branch carries the state to continue from. */
type NetworkOutcome =
  | { readonly ok: true; readonly replayed: boolean; readonly receipt: NetworkReceipt; readonly state: NetworkState }
  | { readonly ok: false; readonly rejection: NetworkRejection; readonly state: NetworkState }
```

## Derived views

`ancestorsOf` lists a node's ancestors root first, `subtreeOf` lists the nodes reachable through attached edges, and `lowestCommonAncestor` finds the nearest node whose subtree holds two nodes, or nothing when they share no root. `parentEdgeOf` returns the edge a node is currently a child of, `openAdmissionOf` the admission that currently opens an edge, and `admissionPathOpen` whether every edge from the root down to a node is open. `subtreeDigest` hashes a subtree's member nodes and internal edges.

## Authorization

`authorize` scores the effective rules one actor holds against one action and its typed targets. Deny wins, then individual, which names every required approver nearest to the root first, then delegated, then nothing.

```ts type-equiv
/** One evaluation request. */
interface AuthorizationRequest {
  readonly actorId: NetworkNodeId
  readonly action: NetworkAction
  /** Typed objects the operation touches; a rule matches when it covers any of them. */
  readonly targets: readonly ScopeTarget[]
  readonly now: number
}
```

```ts type-equiv
/** Outcome of policy evaluation for one actor, action, and set of objects. */
type AuthorizationVerdict =
  | { readonly kind: 'deny' }
  | { readonly kind: 'individual'; readonly rules: readonly NetworkRuleId[]; readonly approvers: readonly [NetworkNodeId, ...NetworkNodeId[]] }
  | { readonly kind: 'delegated'; readonly rules: readonly NetworkRuleId[] }
  | { readonly kind: 'none' }
```
