# Instance network

English | [中文](network.zh.md)

The instance network is the authority a governed tree of Harniverse instances answers to: which identities exist, how they are related, who may admit or withdraw whom, and which signed command committed each fact. [dsh-network-governance](../../packages/network/network-governance/README.md) is its pure library: it verifies signed commands, evaluates rules, and applies transitions without touching storage or mounting a plugin. A home-anchored identity and its P-256 key come from [the peer subsystem](peer.md); pairing alone creates no relation here. Design rationale lives in [the instance network Agent Note](../../.agents/notes/proposed/architecture/2026-12-16-instance-network-authority-and-gating.md). The library also holds the enrollment sequences that commit a birth or a join at the host and at the root.

Sources: [`types.ts`](../../packages/network/network-governance/src/types.ts), [`canonical.ts`](../../packages/network/network-governance/src/canonical.ts), [`rules.ts`](../../packages/network/network-governance/src/rules.ts), [`topology.ts`](../../packages/network/network-governance/src/topology.ts), [`transition.ts`](../../packages/network/network-governance/src/transition.ts), [`host.ts`](../../packages/network/network-governance/src/host.ts), [`enroll.ts`](../../packages/network/network-governance/src/enroll.ts)

## Records

An instance is a `NetworkNode`; a `ParentEdge` relates a parent to a child and is `born` or `joined`; an `Admission` opens one edge for network access and belongs to the network, not to the identity. A node has at most one attached edge, the root has none, and the tree never contains a cycle. Destroying an identity leaves a tombstone and ends every edge it touches; the birth term of each child edge decides whether that child is destroyed with it or survives. Closing an admission never deletes an edge, a node, or a decision.

The root honors a reservation ticket only from a host admission service it knows. A `HostKey` names one account's service by its P-256 public key: the owner registers these keys when the network is created, `Network.hosts` keeps them as the seed, and a `host.bind` decision binds or rotates one later as a `HostBinding` that carries the revision which bound it. `NetworkState.hosts` holds the honored key of each account, a key registered at creation included at revision zero; a birth under an account that has no binding is refused with `NOT_FOUND`.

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
/** The governed tree; the root identity never transfers and the host keys its owner registered at creation stay its seed. */
interface Network {
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
  /** Host admission services the owner registered when the network was created; a later binding is a decision. */
  readonly hosts: readonly HostKey[]
}
```

```ts type-equiv
/** The public key of one account's host admission service, which the root verifies reservation tickets against. */
interface HostKey {
  readonly hostAccountId: HostAccountId
  /** Base64url DER SubjectPublicKeyInfo of the host service's P-256 key. */
  readonly hostKey: string
}
```

```ts type-equiv
/** A host key the network honors: one its owner registered at creation, or one a `host.bind` decision bound later. */
interface HostBinding extends HostKey {
  /** Revision of the `host.bind` decision; zero for a key registered at creation. */
  readonly boundRevision: number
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

Every command carries an `Initiation`: `entry` is `session` when it entered its signing instance through the instance's own agent run, which also names the session and the log position at signing, or `caller` for a local caller outside any run. The author takes the record from its trusted entry, never from the caller; the parser refuses a `session` entry that carries no position and a `caller` entry that carries one. It is part of the signed command, the decision copies it, and the network keeps it as a fact for audit: it labels no human and no agent, and a reader reconstructs the run's inputs from the session and the log position.

`child.create` and `child.join` carry `freeExceptions`, the free instances the same approval keeps running under the account, each an `AccountException` naming the instance, its key, its canonical home, and the host's launch id. The list is part of the proposal an approver signs and the decision records it; the host admission service refuses to reserve or place the account's slot unless every live free instance is among it ([dsh-network-host-admission](../../packages/network/network-host-admission/README.md)). A birth cannot name its own child among its exceptions.

`host.bind` is root-only; another actor is refused with `DENIED`. `op.abort` seals one operation id: it changes no projection and appends one decision whose only recipient is the sealing actor. A seal reuses the operation id of the operation it terminates and is signed by the same actor; an operation id is unique per actor, so whichever of the two commits first makes the other `OP_ID_CONFLICT`.

A birth carries the host's reservation beside its command. `NetworkEnvelope.reservation` is the `ReservationTicket` the host admission service signed over `reservationMessage`; it stays outside the signed command while binding the digest of exactly that command. The root verifies the signature against the key bound to the operation's `hostAccountId`, refuses with `INVALID_PROOF` a ticket that does not name this network, root, operation id, actor, child, child key, account, parent key, and command digest, and refuses an expired one with `EXPIRED`.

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
/** How a command entered its signing instance and where that instance's own session log stood at signing. */
interface Initiation {
  /** `session` is the instance's own agent run; `caller` a local caller outside any run. */
  readonly entry: 'session' | 'caller'
  /** `session`: the run's session and the log position at signing; a reader reconstructs the run's inputs from there. */
  readonly session?: { readonly id: string; readonly seq: number }
}
```

```ts type-equiv
/** A free instance an approval keeps running under an account it reserves or places; the host binds it to a live launch. */
interface AccountException {
  readonly instanceId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the instance's P-256 key. */
  readonly identityKey: string
  /** Canonical home the free instance runs under. */
  readonly canonicalHome: string
  /** The host's id of the live launch. */
  readonly launchId: string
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
  /** How this command entered the signing instance; taken from the trusted entry, never from the caller. */
  readonly initiation: Initiation
  readonly operation: NetworkOperation
}
```

```ts type-equiv
/** Wire form of one submission: the command plus the actor's detached signature, and a birth's host reservation. */
interface NetworkEnvelope {
  readonly command: NetworkCommand
  readonly proof: { readonly signature: string }
  /** A birth carries the host's reservation of the account slot; it binds the command's digest from outside the command. */
  readonly reservation?: ReservationTicket
}
```

```ts type-equiv
/** A host's durable reservation of one account slot for a birth that has not committed at the root yet. */
interface HostReservation {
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
```

```ts type-equiv
/** One reservation with the host admission service's signature over {@link reservationMessage}. */
interface ReservationTicket {
  readonly reservation: HostReservation
  readonly signature: string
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

`NetworkDecision.committedAt` is the root's clock when the decision committed. It is a fact for audit; `revision` alone orders the history. The decision also copies the `initiation` of the command it committed.

An `admission.opened` delta records the free instances the decision kept running and, for a birth, the reservation id and host generation of the reservation the birth was committed against. A `host.bind` decision stores its `HostBinding` in a `host.bound` delta; an `op.aborted` delta names the sealed operation id and changes no projection.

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
  | { readonly kind: 'edge.ended'; readonly edge: ParentEdge; readonly admissions: readonly Admission[] }
  | { readonly kind: 'host.bound'; readonly host: HostBinding }
  /** The record that seals one operation id: nothing may commit under it afterwards. */
  | { readonly kind: 'op.aborted'; readonly opId: NetworkOpId }
  | {
    readonly kind: 'node.destroyed'
    readonly nodes: readonly NetworkNode[]
    readonly edges: readonly ParentEdge[]
    readonly admissions: readonly Admission[]
  }
  | { readonly kind: 'peerLink.opened'; readonly link: NetworkPeerLink }
  | { readonly kind: 'peerLink.closed'; readonly link: NetworkPeerLink }
```

```ts type-equiv
/** One immutable committed record; the sequence of decisions is the network's history. */
interface NetworkDecision {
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
```

```ts type-equiv
/** Full in-memory authority of one network, rebuilt by folding its decisions. */
interface NetworkState {
  readonly network: Network
  readonly nodes: readonly NetworkNode[]
  readonly edges: readonly ParentEdge[]
  readonly admissions: readonly Admission[]
  readonly rules: readonly NetworkRule[]
  /** Host admission services whose reservation tickets the root honors, by account. */
  readonly hosts: readonly HostBinding[]
  /** Bilateral peer links between registered nodes; a projection of the decisions that opened and closed them. */
  readonly peerLinks: readonly NetworkPeerLink[]
  readonly decisions: readonly NetworkDecision[]
  /**
   * The highest revision this holder has accounted for, visible or not. A root holds every decision, so it is the last
   * one's revision; a node skips the decisions its read domain hides and still advances to the cursor the root reported.
   */
  readonly throughRevision?: number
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
  | 'STATE_CORRUPT'
  | 'AUTHORITY_UNAVAILABLE'
  | 'OUTCOME_UNKNOWN'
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

## Committed records and read domains

Every applied command is one root-signed `SignedDecision`; nodes, edges, admissions, and rules are folded back from these records alone, and host bindings from them and the keys registered at creation. A reader proves its identity with a `NetworkReadProof` over its exact request and sees only its ancestor path, its own subtree, and the decisions that touch them; a `host.bound` or `op.aborted` decision reaches its recipients alone. A data operation needs a `NetworkPermit` from the root, which is bound to one request and expires within five seconds, or a `NetworkLease` for a configured offline term.

```ts type-equiv
/** One committed decision as the root stores and publishes it; a node verifies the signature before folding. */
interface SignedDecision {
  readonly decision: NetworkDecision
  /** The root's signature over {@link decisionMessage}. */
  readonly signature: string
}
```

```ts type-equiv
/** One published page of the committed history. */
interface ChangePage extends ChangeCursor {
  readonly decisions: readonly SignedDecision[]
}
```

```ts type-equiv
/** The committed tree as one viewer may see it, cut at one revision. */
interface TopologyView {
  readonly networkId: NetworkId
  readonly asOfRevision: number
  readonly nodes: readonly NetworkNode[]
  readonly edges: readonly ParentEdge[]
  readonly admissions: readonly Admission[]
  readonly rules: readonly NetworkRule[]
  /** Peer links with an endpoint among the visible nodes. */
  readonly peerLinks: readonly NetworkPeerLink[]
}
```

```ts type-equiv
/** Signature a reader or an acknowledger puts on one exact `network.*` read request. */
interface NetworkReadProof {
  /** The registered node whose key signed the request. */
  readonly viewerId: NetworkNodeId
  /** Unix milliseconds; the proof is stale outside {@link READ_PROOF_SKEW_MS}. */
  readonly timestamp: number
  /** Random nonce distinguishing two reads issued in the same millisecond. */
  readonly nonce: string
  /** Base64url IEEE-P1363 ECDSA/SHA-256 signature over {@link readRequestMessage}. */
  readonly signature: string
}
```

```ts type-equiv
/** Identity of one one-time execution permit. */
type NetworkPermitId = Branded<'NetworkPermitId'>
```

```ts type-equiv
/** Identity of one offline lease. */
type NetworkLeaseId = Branded<'NetworkLeaseId'>
```

```ts type-equiv
/** One gated data operation submitted for a permit or a lease. */
interface AuthorizationInput {
  readonly actorId: NetworkNodeId
  readonly action: NetworkAction
  /** Typed objects the operation touches; a rule matches when it covers any of them. */
  readonly targets: readonly ScopeTarget[]
  /** Canonical description of the exact resource; its digest is bound into every token. */
  readonly resource: CanonicalValue
  /** Approvals the actor carries for rules in `individual` mode. */
  readonly approvals: readonly RequestApproval[]
}
```

```ts type-equiv
/** A single-use execution permit bound to one request; it expires within five seconds and is never a session right. */
interface NetworkPermit {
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
```

```ts type-equiv
/** A time-bounded offline authorization for one business action, valid only while the holder has received no later decision. */
interface NetworkLease {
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
```

```ts type-equiv
/** Result of asking the authority for a data operation. */
type AuthorizationResult =
  | { readonly kind: 'permit'; readonly permit: NetworkPermit }
  | { readonly kind: 'rejected'; readonly rejection: NetworkRejection }
```

```ts type-equiv
/** Signer holding the root's P-256 identity key. */
interface NetworkSigner {
  /** Sign one exact message and return its base64url IEEE-P1363 signature. */
  sign(message: string): string | Promise<string>
}
```

```ts type-equiv
/** What the consuming node presents for one token: itself, the actor, and the exact request. */
interface ConsumeExpectation {
  /** The node consuming the token; it must be the token's executor. */
  readonly executorId: NetworkNodeId
  readonly actorId: NetworkNodeId
  readonly action: NetworkAction
  /** Digest of the request's canonical resource description. */
  readonly resourceDigest: string
}
```

```ts type-equiv
/** The clock an offline evaluation trusts. */
interface LeaseClock {
  readonly now: number
  /** Whether the holder's time source is trusted and not rolled back. */
  readonly trusted: boolean
}
```

## Enrollment

A birth and a join each commit in two places: the account's host admission service holds the slot while the root commits the decision, and the host honors only the root-signed record. [dsh-network-governance](../../packages/network/network-governance/README.md) holds both sequences as pure functions over injected ports, `RootPort` for the root and `SlotPort` for the account's host service, so the same order serves an in-process authority and a host reached through a carrier.

`enrollBirth` signs the `child.create` command first, so a key that cannot sign holds no slot; the host then `reserve`s the account's slot and answers a ticket binding the command's digest; the root then commits `child.create` against that ticket; the host then `activate`s the slot only against the root-signed record.

The birth's recovery follows what the root did. A transport failure of the submission is settled by the root's record of the operation id: a record continues to the activation, and no record answers `unknown` and releases nothing. `STALE_REVISION` releases the reservation and seals nothing. Any other refusal seals the operation id first and releases the reservation afterwards. A committed birth whose activation the host refused is answered as `committed` for the caller to finish.

`enrollJoin` signs first as well; the host then `prepareJoin`s and governs the account from that step on; the root then commits `child.join`; the host then `confirmJoin`s the placed slot only against the root-signed record. The placed slot remembers the operation id it waits on.

Every refusal of a join seals the operation id under the same actor first and then hands the sealed record to the host's `release`, both steps best effort, so the account stops being governed with nowhere to belong; only the `refused` answer reports whether the host took the release. An unknown outcome leaves the slot placed. A committed join whose confirmation the host refused is answered as `committed`.

`BirthResult` and `JoinResult` name these outcomes. A rejected `reserve`, `prepareJoin`, `sign`, or `abort` call, and an `activate` or `confirmJoin` rejection that is not a typed host refusal, reject the sequence with no answer; a typed refusal of the host service is a `SlotRefusal`.

`RemoteHosts.createChild(id, input)` in [dsh-remote-hosts](../../packages/ssh/remote-hosts/README.md#birthing-a-child-under-a-remote-account) is the explicit birth path, and an upgrade, a `connect`, and a Grant bootstrap never create an edge: this home must be the root of its network, the connected host's SSH login must be the target account, and the result is the birth outcome beside the minted `opId`. SSH is only the carrier; the slot port runs `dsh host-slot <operation>` on the host under that account, the one account able to enter its socket directory, as [`dsh`](../../apps/cli/README.md#host-account-admission) documents.

```ts type-equiv
/** The network root as an enrollment reaches it. */
interface RootPort {
  /** Submit one signed envelope; a transport failure rejects the promise. */
  apply(envelope: NetworkEnvelope): Promise<RootAnswer>
  /** The record committed under one operation id, or `undefined` when nothing did. */
  committed(opId: NetworkOpId): Promise<SignedDecision | undefined>
}
```

```ts type-equiv
/** The root's answer to one envelope: the committed record beside its original receipt, or the typed rejection. */
type RootAnswer =
  | { readonly ok: true; readonly replayed: boolean; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | { readonly ok: false; readonly rejection: NetworkRejection }
```

```ts type-equiv
/** The typed refusal of one host admission call, exactly as the host service reported it. */
interface SlotRefusal {
  /** The host service's closed refusal reason. */
  readonly reason: string
  /** Short non-secret context. */
  readonly detail: string
  /** What the author may do next. */
  readonly retry: string
}
```

```ts type-equiv
/** One endpoint of the edge an enrollment opens. */
interface Endpoint {
  readonly nodeId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the instance's P-256 key. */
  readonly publicKey: string
}
```

```ts type-equiv
/**
 * What a birth and a join share.
 * A sequence derives its command, its request to the host, and the seal of a refused operation id from these fields alone.
 */
interface EnrollmentPlan {
  readonly networkId: NetworkId
  /** The network's root identity. */
  readonly rootId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the network's root. */
  readonly rootKey: string
  /** Revision the author read before planning; the command carries it, and a mismatch is answered as stale. */
  readonly revision: number
  /** Client-minted idempotency key of the command, and of the seal when the root refuses it. */
  readonly opId: NetworkOpId
  readonly edgeId: NetworkEdgeId
  readonly admissionId: NetworkAdmissionId
  /** The node whose child the other endpoint becomes. */
  readonly parent: Endpoint
  /** The node that becomes the child. */
  readonly child: Endpoint
  /** The account the child runs under. */
  readonly hostAccountId: HostAccountId
  /** Canonical home the child runs under. */
  readonly canonicalHome: string
  /** The rule the parent rests on, or `root`. */
  readonly basis: RuleBasis
  readonly approvals: readonly ApprovalProof[]
  /** Free instances the same approval keeps running under the account; the command carries them and the host checks them. */
  readonly freeExceptions: readonly AccountException[]
  /**
   * The origin the network's root serves its control channel on, as the author knows it;
   * the request to the host carries it, the command never does.
   */
  readonly controlOrigin?: string
  /**
   * How the command entered the signing instance, captured by the caller at its trusted entry right before;
   * never read from the wire.
   */
  readonly initiation: Initiation
  /** Signs one message with the identity key of the node that authors the command. */
  readonly sign: (message: string) => Promise<string>
}
```

```ts type-equiv
/** Everything the birth sequence needs. */
interface BirthPlan extends EnrollmentPlan {
  /** What happens to the child when its parent identity is destroyed; a born edge never detaches. */
  readonly parentDeath: 'survive' | 'cascade'
}
```

```ts type-equiv
/** Everything the join sequence needs. */
interface JoinPlan extends EnrollmentPlan {
  /** The endpoint that signs the command; the other endpoint consents. */
  readonly signer: 'parent' | 'child'
  /** The consent of the endpoint that does not sign the command. */
  readonly consent: ApprovalProof
  /** Launch ids of every free instance the requester saw under the account; the host refuses when the set moved. */
  readonly expectedLaunches: readonly string[]
}
```

```ts type-equiv
/**
 * How one birth ended.
 * `born`: the account is governed by the new identity.
 * `committed`: the network holds the birth but the host refused to activate the slot.
 * `refused`: the root refused the command; `sealed` says whether its operation id was sealed afterwards.
 * `stale`: the author read an older revision and the reservation is released; `observedRevision` is the revision the
 * root reported, when its rejection named one.
 * `unknown`: the root could not be asked whether it committed, so the reservation stays.
 */
type BirthResult =
  | { readonly kind: 'born'; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | { readonly kind: 'committed'; readonly record: SignedDecision; readonly refusal: SlotRefusal }
  | { readonly kind: 'refused'; readonly rejection: NetworkRejection; readonly sealed: boolean }
  | { readonly kind: 'stale'; readonly observedRevision: number | undefined }
  | { readonly kind: 'unknown'; readonly committed: false }
```

```ts type-equiv
/**
 * How one join ended.
 * `joined`: the slot is confirmed.
 * `committed`: the network holds the join but the host refused to confirm the slot.
 * `refused`: the root refused the command; `released` says whether the host took the placed slot back afterwards.
 * `stale`: the author read an older revision, reported as the root gave it; the slot was released the same way.
 * `unknown`: the root could not be asked whether it committed, and the slot stays.
 */
type JoinResult =
  | { readonly kind: 'joined'; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | { readonly kind: 'committed'; readonly record: SignedDecision; readonly refusal: SlotRefusal }
  | { readonly kind: 'refused'; readonly rejection: NetworkRejection; readonly released: boolean }
  | { readonly kind: 'stale'; readonly observedRevision: number | undefined }
  | { readonly kind: 'unknown'; readonly committed: false }
```

```ts type-equiv
/**
 * The account's host admission service as an enrollment reaches it.
 * A host refusal rejects the promise with a {@link SlotRefusal}, or with an error that exposes it as `rejection`;
 * every other rejection is a transport failure of the service.
 */
interface SlotPort {
  /** Reserve the account's slot for a birth that has not committed, and answer the ticket binding the command's digest. */
  reserve(request: ReserveRequest): Promise<ReservationTicket>
  /** Turn a pending reservation into the account's slot against the root-signed decision that committed the birth. */
  activate(ticket: ReservationTicket, decision: SignedDecision): Promise<unknown>
  /** Abort a pending reservation; a later activation with the same ticket is refused. */
  abort(ticket: ReservationTicket): Promise<unknown>
  /** Place the account under governance for a join; the slot waits on that join until it is confirmed. */
  prepareJoin(request: JoinRequest): Promise<unknown>
  /** Mark the placed slot as joined against the root-signed decision that committed its join. */
  confirmJoin(decision: SignedDecision): Promise<unknown>
  /** Release the placed slot against the root-signed decision that ended its relation or aborted its unconfirmed join. */
  release(decision: SignedDecision): Promise<unknown>
}
```

## The authority service

The `networkAuthority` service commits commands durably before it answers them, exposes them through the capability-gated `network` Remote, and keeps the ledger its executors settle permits in. The records below are its wire shapes and its owner's view.

`network.create` is the owner's act behind the `harniverse.administer` capability: it registers this home as the root of a new network, idempotent once done, and takes a `NetworkCreateRequest`, whose `hosts` are the host admission services whose reservation tickets the root honors from the first decision on.

A start the host admission service admits as `managed` is the governed instance of its OS account. The boot publishes `networkHost` with `launch: 'managed'` and the slot the start was admitted against; the authority then binds the home as a node of the slot's network when it mounts with no record. The launcher layers the governance rows and the storage rows the authority injects (`composeGovernance` in [dsh-app-boot](../../packages/boot/app-boot/README.md)), `assertGovernanceComposed` refuses a governed start whose `network-authority` row is absent or disabled, and [dsh-remote-runtime](../../packages/ssh/remote-runtime/README.md#managed-service) runs as a managed service: no ownerless watchdog, unlocked from `DSH_REMOTE_LOCAL_KEY_FILE`, and locked under `LOCAL_CREDENTIALS_LOCKED` when it cannot.

```ts type-equiv
/** One viewer's highest acknowledged revision. */
interface AckRecord {
  readonly nodeId: NetworkNodeId
  readonly throughRevision: number
  readonly at: number
}
```

```ts type-equiv
/** Why the authority serves reads only; it never treats a damaged medium as an empty network. */
interface RecoveryState {
  readonly reason: 'STATE_CORRUPT' | 'WATERMARK_BEHIND'
  readonly detail: string
}
```

```ts type-equiv
/** A typed in-band refusal; the state stays with the authority. */
interface NetworkRefusal {
  readonly ok: false
  readonly rejection: NetworkRejection
}
```

```ts type-equiv
/** The answer to one submitted command: the committed record beside its original receipt, or the typed refusal. */
type NetworkApplyResult =
  | { readonly ok: true; readonly replayed: boolean; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | NetworkRefusal
```

```ts type-equiv
/** Whether one operation id ever committed; a committed operation answers with its record beside the original receipt. */
type NetworkOperationResult =
  | { readonly ok: true; readonly status: 'committed'; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | { readonly ok: true; readonly status: 'absent' }
  | NetworkRefusal
```

```ts type-equiv
/** One viewer's acknowledgement after it is durable. */
type NetworkAckResult = { readonly ok: true; readonly throughRevision: number } | NetworkRefusal
```

```ts type-equiv
/** One submitted envelope: the command, the actor's detached signature, and a birth's host reservation; rebuilt field by field. */
interface NetworkApplyRequest {
  readonly envelope: NetworkEnvelope
}
```

```ts type-equiv
/** The owner's act of creating a network: the host admission services whose reservations the root will honor from the first decision on. */
interface NetworkCreateRequest {
  readonly hosts?: readonly HostKey[]
}
```

```ts type-equiv
/** A request carrying the viewer's signature over its exact parameters; the authority verifies it against a pinned key. */
interface NetworkProofRequest {
  readonly proof: NetworkReadProof
}
```

```ts type-equiv
/** One operation lookup. */
interface NetworkOperationRequest extends NetworkProofRequest {
  readonly opId: string
}
```

```ts type-equiv
/** One topology read. */
interface NetworkTopologyRequest extends NetworkProofRequest {
  readonly subtree?: string
  readonly atRevision?: number
}
```

```ts type-equiv
/** One history page request. */
interface NetworkChangesRequest extends NetworkProofRequest {
  readonly afterRevision: number
  readonly limit?: number
}
```

```ts type-equiv
/** One acknowledgement. */
interface NetworkAckRequest extends NetworkProofRequest {
  readonly throughRevision: number
}
```

```ts type-equiv
/** The topology as one viewer may see it, with the authority's serving mode. */
interface NetworkTopologyView extends TopologyView {
  readonly recovery?: RecoveryState
}
```

```ts type-equiv
/** A history page with the authority's serving mode. */
interface NetworkChangePage extends ChangePage {
  readonly recovery?: RecoveryState
}
```

```ts type-equiv
/** The owner's view of this authority. */
interface AuthorityStatus {
  /** `none` until the owner registers a root. */
  readonly mode: 'none' | 'normal' | 'read-only'
  readonly recovery?: RecoveryState
  readonly networkId?: NetworkId
  readonly rootId?: NetworkNodeId
  /** The origin nodes reach the network's root on: a root's configured control origin, a node's own control channel. */
  readonly controlOrigin?: string
  /** Base64url DER SubjectPublicKeyInfo of the network's root: a root's own key, the key a node pins. */
  readonly rootKey?: string
  readonly revision: number
  readonly acks: readonly AckRecord[]
  readonly offlineLeaseMaxMs: number
}
```

```ts type-equiv
/** Options of an in-process authorization. */
interface AuthorizeOptions {
  /** The node that will execute the request; defaults to this instance. */
  readonly executorId?: NetworkNodeId
}
```

```ts type-equiv
/** The network a home is bound to as a node. */
interface NodeBinding {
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
```

```ts type-equiv
/** What an executor presents with the operation it was asked to run. */
interface ConsumeRequest {
  readonly expected: ConsumeExpectation
  /** The executor's time and whether it is trusted; defaults to the wall clock, trusted. */
  readonly clock?: LeaseClock
}
```

```ts type-equiv
/** The host's binding of this process: the kernel account it runs under and how the host admitted this start. */
interface NetworkHostBinding {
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
```


## Node channel, permits, and leases

A home that is not the root reaches its root over one control channel. A managed start binds the home as a node with a `NodeBinding` — the network, the root's id and key, and the control origin the root announced when it activated the slot — and on that origin the node enrolls once per process: it posts the root-signed admission decision with a proof of possession of its own key and receives a control Grant. It then pulls history pages from the cursor it acknowledged and acknowledges what it projected; the cursor lets it step over a decision a read domain hid from it while the root's own history stays strictly consecutive. A node issues nothing over its own Remote: every permit, lease, and command travels the channel to the root, which alone signs.

```ts type-equiv
/** One authorization a node asks its root for over the link; the proof covers these exact members. */
interface NetworkAuthorizeRequest extends NetworkProofRequest {
  /** The request exactly as the signer presents it; the root rebuilds it field by field. */
  readonly input: NetworkAuthorizeInput
  /** The node that will execute the request; absent names the asking node. */
  readonly executorId?: NetworkNodeId
  /** Ask for an offline lease instead of a one-time permit. */
  readonly lease?: boolean
}
```

A permit is spent once by the executor it names; a lease is the root's explicit grant of an offline term, bounded by the network's `offlineLeaseMaxMs` and bound to one actor, one executor, one action, and one resource digest. While the root cannot be reached, a node falls back on a lease it holds for exactly that use and otherwise reports the authority unavailable; an expired lease is refused with `EXPIRED`, and a restart keeps the original deadline.

```ts type-equiv
/** The root's answer to one authorization asked over the link: the local answers, a lease beside them, or the typed refusal. */
type NetworkAuthorizeResult = AuthorizationResult | { readonly kind: 'lease'; readonly lease: NetworkLease } | NetworkRefusal
```

```ts type-equiv
/** The answer to one offline lease: the lease, or the typed rejection. */
type LeaseAnswer = { readonly lease: NetworkLease } | { readonly rejection: NetworkRejection }
```

The root port is what a submission rides: the root's own committer at a root, the control link on a node. A command a node submits is signed with the node's key, and the initiation it records is taken from the agent run or session that asked.


<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxnetworkauthority--networkauthority"></a>

### `ctx.networkAuthority` — `NetworkAuthority`

The network authority; one storage domain holds its records and one queue orders every write.

```ts cordis-catalog
/**
 * Read the signed record of one committed revision.
 * @param revision - a committed revision.
 * @returns the decision with the root's signature, or `undefined` for a revision never committed here.
 */
recordAt(revision: number): SignedDecision | undefined

/**
 * Report this authority as its owner sees it.
 * @returns the serving mode; the network, its root, the root's pinned key, and the control origin when registered;
 *   the revision, the lease term, and every acknowledgement.
 */
view(): AuthorityStatus

/**
 * Submit one signed envelope at the root.
 * The command commits once its record is durable; a replay returns its original receipt and a refusal names the reason.
 * @param input - the untrusted envelope.
 * @returns the receipt, or the typed rejection.
 */
@Remote({ requiredCapability: 'harniverse.network' }) async apply(input: NetworkApplyRequest): Promise<NetworkApplyResult>

/**
 * Report whether one operation id ever committed for the viewer.
 * A committed operation answers with its signed record beside the original receipt; a node settles a lost answer with it.
 * @param input - the viewer's proof and the operation id.
 * @returns the committed record with its receipt, or that nothing committed under that id.
 */
@Remote({ requiredCapability: 'harniverse.network' }) async operation(input: NetworkOperationRequest): Promise<NetworkOperationResult>

/**
 * Read the committed tree as the viewer may see it.
 * @param input - the viewer's proof and the optional subtree and revision.
 * @returns the visible nodes, edges, admissions, and rules, or the typed rejection.
 */
@Remote({ requiredCapability: 'harniverse.network' }) async topology(input: NetworkTopologyRequest): Promise<NetworkTopologyView | NetworkRefusal>

/**
 * Cut one page of the committed history for the viewer.
 * The proof covers the effective `{ afterRevision, limit }`; the cursor advances past invisible decisions.
 * @param input - the viewer's proof, its cursor, and the optional page size.
 * @returns the signed decisions the viewer may read and the cursor to advance to.
 */
@Remote({ requiredCapability: 'harniverse.network' }) async changes(input: NetworkChangesRequest): Promise<NetworkChangePage | NetworkRefusal>

/**
 * Record how far one viewer has read; acknowledgements are durable, monotone, and refused while the medium is untrusted.
 * @param input - the viewer's proof and the last revision it holds.
 * @returns the cursor now recorded, or the typed rejection.
 */
@Remote({ requiredCapability: 'harniverse.network' }) async ack(input: NetworkAckRequest): Promise<NetworkAckResult>

/**
 * Ask this root for a permit, or for a lease, on behalf of the signing node.
 * The proof must cover `network/authorize` and the exact `{ input, executorId?, lease? }` the node signed, and its
 * viewer must be the asking actor: a node asks only for itself. The request is then judged and answered as the local
 * `authorize` and `lease` answer it, the ledger writes included.
 * @param input - the node's proof, its request, the optional executor, and whether it asks for a lease.
 * @returns the permit, the lease, the typed rejection, or the typed refusal.
 */
@Remote({ requiredCapability: 'harniverse.network', exportName: 'authorize' }) async authorizeOverLink(input: NetworkAuthorizeRequest): Promise<NetworkAuthorizeResult>

/**
 * Register this home as the root of a new network; the owner's explicit act, idempotent once done.
 * @param input - the host admission services whose reservations the root honors from the first decision on.
 * @returns the authority's status.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async create(input: NetworkCreateRequest): Promise<AuthorityStatus>

/**
 * Report this authority to its owner.
 * @returns the status.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) status(): Promise<AuthorityStatus>

/**
 * Ask the root for a permit to run one data operation.
 * The permit is durable before it is returned and expires within five seconds.
 * A root issues locally; a node asks over its control channel, and a root it cannot reach answers
 * `{ kind: 'rejected', rejection: { reason: 'AUTHORITY_UNAVAILABLE', retry: 'reconnect' } }`.
 * @param input - the request and the approvals it carries.
 * @param options - the node that will execute it; defaults to this instance.
 * @returns the permit, or the typed rejection.
 */
async authorize(input: AuthorizationInput, options: AuthorizeOptions = {}): Promise<AuthorizationResult>

/**
 * Ask the root for an offline lease on a business action, for the configured term.
 * A root issues locally; a node asks over its control channel and keeps the lease it is issued, with its original
 * deadline, so {@link heldLease} finds it while the root is unreachable.
 * @param input - the request and the approvals it carries.
 * @param options - the node that will honor it; defaults to this instance.
 * @returns the lease, or the typed rejection.
 */
async lease(input: AuthorizationInput, options: AuthorizeOptions = {}): Promise<LeaseAnswer>

/**
 * Find a lease the root issued to this node that an executor may present while the root is unreachable.
 * The lease is returned as it was issued; whether it still holds is judged where it is consumed.
 * @param expected - what the executor was asked to run.
 * @param now - the caller's clock in Unix milliseconds.
 * @returns the newest unexpired lease matching the executor, the holder, the action, and the resource digest.
 */
heldLease(expected: ConsumeExpectation, now: number): NetworkLease | undefined

/**
 * Run one operation under a presented permit or lease, only at the token's executor.
 * A permit runs its operation once; every later presentation answers with the recorded result or failure.
 * @param token - the untrusted permit or lease.
 * @param request - what the executor was asked to run, and optionally its clock.
 * @param run - the operation itself; its result must be JSON-serializable.
 * @returns the operation's result, or the result recorded for a repeated permit.
 */
async consume<T>(token: unknown, request: ConsumeRequest, run: () => Promise<T>): Promise<T>

/**
 * Bind this home as a node of a network; its tree starts empty and fills through {@link ingest}.
 * The home's existing identity names the node: a managed home never mints one here.
 * A binding with a control origin gives the node its control channel: it enrolls at the root unless a Grant was handed
 * directly, and from then on it pulls the root's decisions on the sync timer.
 * @param binding - the network, its root, the root's key, the account this node runs under, and its control channel.
 * @throws a `NetworkError` naming an already bound home, identifiers that are not lowercase UUIDs, or an admission
 *   decision that is not this root's admission of this node.
 */
async bindNode(binding: NodeBinding): Promise<void>

/**
 * Verify root-signed records and append them to this node's projection.
 * A node reads only what its read domain shows, so each record must simply be later than anything held; the cursor
 * the root reported is then accounted for, hidden decisions included, and made durable with the node's record.
 * Each record becomes durable before it is published as a `network/decision`.
 * @param records - the records as the root published them, earliest first.
 * @param through - the cursor the root reported for the page they came from.
 * @returns the cursor the node now accounts for.
 */
async ingest(records: readonly SignedDecision[], through?: number): Promise<{ readonly throughRevision: number }>

/**
 * Submit one operation as this home through {@link rootPort}.
 * The signed command is built here: a fresh operation id, the held revision, this instance as the actor, its network
 * as the audience, and an initiation taken from the process's initiator context at signing unless the caller holds one.
 * A stale revision is answered once: the home syncs and submits a fresh command.
 * @param operation - the operation to commit.
 * @param initiation - the initiation an in-process caller already holds; absent derives it at signing.
 * @returns the receipt, or the typed refusal.
 */
async command(operation: NetworkOperation, initiation?: Initiation): Promise<NetworkApplyResult>

/**
 * The port an enrollment submits to: this root's own committer at a root, the control link on a node.
 * A transport failure of the link rejects the promise; the root's refusal comes back as the typed answer.
 * @returns the root port.
 * @throws a `NetworkError` with `AUTHORITY_UNAVAILABLE` where no network is registered.
 */
rootPort(): RootPort

/**
 * Pull the root's decisions as far as it committed them.
 * A node pages `network/changes` from its held revision, projects every record it may read, acknowledges the cursor
 * it advanced to, and reports the revision it holds to the host watermark; every projected record was published as a
 * `network/decision`. A root only reports the revision it holds. A pull that fails leaves the projection untouched.
 * @returns the cursor the node advanced to; the held revision at a root.
 */
async sync(): Promise<{ readonly throughRevision: number }>
```

Source: [`packages/network/network-authority/src/index.ts:129`](../../packages/network/network-authority/src/index.ts)

<a id="ctxnetworkhost--networkhostbinding"></a>

### `ctx.networkHost` — `NetworkHostBinding`

The host's binding of this process: the kernel account it runs under and how the host admitted this start.

Source: [`packages/network/network-authority/src/types.ts:244`](../../packages/network/network-authority/src/types.ts)

<a id="ctxnetworkhostclient--hostclient"></a>

### `ctx.networkHostClient` — `HostClient`

A client bound to one account's socket; every call is one connection.

```ts cordis-catalog
/** Refuse further calls; in-flight calls settle. */
close(): void

/**
 * Call one method.
 * @param method - the host method.
 * @param params - its untrusted parameters as the service expects them.
 * @returns the service's answer.
 * @throws `Error` naming `HOST_UNAVAILABLE` when the socket cannot be reached, and `HostRefused` for a typed refusal.
 */
async call(method: HostMethod, params: unknown): Promise<unknown>
```

Source: [`packages/network/network-host-admission/src/protocol.ts:31`](../../packages/network/network-host-admission/src/protocol.ts)

<a id="ctxnetworkwatermark--networkwatermark"></a>

### `ctx.networkWatermark` — `NetworkWatermark`

The host's durable memory of the revisions it has seen for one network, kept outside every home.

```ts cordis-catalog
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
```

Source: [`packages/network/network-authority/src/types.ts:111`](../../packages/network/network-authority/src/types.ts)

<a id="network-events"></a>

### `network/*` events

<a id="networkack--emit"></a>

#### `network/ack` — emit

Emitted after one viewer's acknowledgement is durable.

```ts cordis-catalog
/**
 * Emitted after one viewer's acknowledgement is durable.
 * @mode emit
 * @param record - the acknowledgement.
 */
'network/ack'(record: AckRecord): void
```

Source: [`packages/network/network-authority/src/index.ts:124`](../../packages/network/network-authority/src/index.ts)

<a id="networkdecision--emit"></a>

#### `network/decision` — emit

Emitted after one signed command's record is durable; the authority's state already holds it.

```ts cordis-catalog
/**
 * Emitted after one signed command's record is durable; the authority's state already holds it.
 * @mode emit
 * @param record - the committed decision and the root's signature.
 */
'network/decision'(record: SignedDecision): void
```

Source: [`packages/network/network-authority/src/index.ts:118`](../../packages/network/network-authority/src/index.ts)
<!-- END GENERATED cordis-surface -->
