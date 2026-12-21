/**
 * Subtree relocation: a whole tree joining another network, the freeze that keeps the old domain from signing while
 * the join is pending, and the surviving half of a cut tree becoming a network of its own.
 */
import { brandString } from '@deepseek-ai/dsh-brand'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { canonicalJson, sha256Base64Url } from './canonical.ts'
import { admit, audienceOf, childCount, childQuota, refused, type Refusal } from './admission.ts'
import { decisionMessage, subtreeHandoverMessage } from './proof.ts'
import { releasedOfSuccessor, withAdmission, withEdge, withTree } from './records.ts'
import { accepted, type Reduction } from './reduction.ts'
import {
  admissionOf, admissionPathOpen, derivedId, edgeOf, hostOf, nodeOf, revisionOf, subtreeOf,
} from './topology.ts'
import type {
  Admission,
  HostKey,
  NetworkAdmissionId,
  NetworkCommand,
  NetworkId,
  NetworkNode,
  NetworkNodeId,
  NetworkOpId,
  NetworkState,
  NetworkSuccessor,
  ParentEdge,
  ScopeTarget,
  SubtreeAdoptOperation,
  SubtreeFreezeOperation,
  SubtreeJoinOperation,
  SubtreeRestoreOperation,
  SubtreeSplit,
  SubtreeSucceedOperation,
} from './types.ts'

/**
 * Digest a whole tree as its root hands it over: every node and every edge among them, in a stable order.
 * @param nodes - the tree's nodes.
 * @param edges - the tree's attached edges.
 * @returns the digest both roots sign over.
 */
export function subtreeSnapshotDigest(nodes: readonly NetworkNode[], edges: readonly ParentEdge[]): string {
  return sha256Base64Url(canonicalJson({
    nodes: nodes.map(node => [node.nodeId, node.identityKey, node.hostAccountId]).sort(),
    edges: edges.map(edge => [edge.edgeId, edge.parentId, edge.childId, edge.kind, edge.parentDeath]).sort(),
  }))
}

/**
 * The whole live tree of one network, as a merge hands it over.
 * @param state - the committed state.
 * @returns every live node and every attached edge between live nodes, with the digest of the two.
 */
export function treeSnapshot(
  state: NetworkState,
): {
  readonly networkId: NetworkId
  readonly digest: string
  readonly nodes: readonly NetworkNode[]
  readonly edges: readonly ParentEdge[]
} {
  const live = new Set(state.nodes.filter(node => node.life === 'live').map(node => node.nodeId))
  const nodes = state.nodes.filter(node => live.has(node.nodeId))
  const edges = state.edges.filter(edge => edge.state === 'attached' && live.has(edge.parentId) && live.has(edge.childId))
  return { networkId: state.network.networkId, digest: subtreeSnapshotDigest(nodes, edges), nodes, edges }
}

/**
 * The splits one ending decision carries: every surviving node that still stands over attached children becomes the
 * root of a network of its own, taking those relations over.
 * @param state - the committed state, after the ending was applied.
 * @param revision - the revision of the ending decision.
 * @param survivors - the nodes whose own parent edge the decision ended.
 * @returns one split per surviving node with children, in first-mentioned order.
 */
export function splitsUnder(state: NetworkState, revision: number, survivors: readonly NetworkNodeId[]): SubtreeSplit[] {
  const splits: SubtreeSplit[] = []
  for (const rootId of new Set(survivors)) {
    // A survivor is a registered live node by construction: it is the child of an edge this network committed.
    const root = nodeOf(state, rootId) as NetworkNode
    const members = subtreeOf(state, rootId)
    const edges = state.edges.filter(edge => edge.state === 'attached' && members.includes(edge.parentId) && members.includes(edge.childId))
    if (edges.length === 0) continue
    const nodes = state.nodes.filter(node => members.includes(node.nodeId))
    const accounts = new Set(nodes.map(node => node.hostAccountId))
    const hosts: HostKey[] = state.hosts
      .filter(host => accounts.has(host.hostAccountId))
      .map(({ hostAccountId, hostKey }) => ({ hostAccountId, hostKey }))
    splits.push({
      networkId: brandString<NetworkId>(derivedId('network-split/1', state.network.networkId, String(revision), rootId)),
      rootId,
      rootKey: root.identityKey,
      edges,
      nodes,
      hosts,
    })
  }
  return splits
}

/**
 * Join a whole tree into this network.
 * The joining root is not registered here, so the new parent signs and the joining root consents by a signature over
 * the handover; every member is registered, every carried edge keeps its evidence and gains an origin, and each
 * carried edge is admitted afresh because nothing the old root issued carries over.
 * @param state - the committed state.
 * @param command - the join command.
 * @param op - the join operation.
 * @param now - the verifier's clock in Unix milliseconds.
 * @returns the reduction, or a refusal.
 */
export function joinSubtree(state: NetworkState, command: NetworkCommand, op: SubtreeJoinOperation, now: number): Reduction {
  const { opId } = command
  if (nodeOf(state, op.child) !== undefined) return refused(opId, 'EXISTING_IDENTITY', 'the joining root is already registered here')
  if (edgeOf(state, op.edgeId) !== undefined || admissionOf(state, op.admissionId) !== undefined) {
    return refused(opId, 'INVALID_COMMAND', 'edge or admission id already used')
  }
  const parent = nodeOf(state, op.parent)
  if (parent === undefined) return refused(opId, 'NOT_FOUND', 'the parent identity is not registered')
  if (parent.life !== 'live' || !admissionPathOpen(state, op.parent)) return refused(opId, 'DENIED', 'the parent has no open admission path')
  const quota = childQuota(state, op.basis)
  if (quota !== undefined && childCount(state, op.parent) >= quota) return refused(opId, 'QUOTA_EXCEEDED', `the parent already has ${String(quota)} attached children`)
  const shape = snapshotFailure(opId, state, op)
  if (shape !== undefined) return shape
  if (op.consent.approverId !== op.child || op.consent.role !== 'child') {
    return refused(opId, 'INVALID_PROOF', 'the consent must come from the joining root in the child role')
  }
  if (op.consent.expiresAt <= now) return refused(opId, 'EXPIRED', 'the handover consent expired')
  const message = subtreeHandoverMessage(
    state.network.networkId, command.opId, op.child, op.snapshot.networkId, op.snapshot.digest, op.consent.expiresAt,
  )
  if (!verifyPeerSignature(op.childKey, message, op.consent.signature)) {
    return refused(opId, 'INVALID_PROOF', 'the consent is not the joining root\'s signature over this handover')
  }
  const unbound = op.snapshot.nodes.find(node => hostOf(state, node.hostAccountId) === undefined)
  if (unbound !== undefined) return refused(opId, 'NOT_FOUND', `no host admission service is bound to ${unbound.hostAccountId}`)
  const targets: readonly ScopeTarget[] = [{ kind: 'node', id: op.parent }, { kind: 'node', id: op.child }, { kind: 'host', id: op.hostAccountId }]
  const admitted = admit(state, command, op, op.parent, op.basis, op.approvals, 'child.join', targets, now)
  if ('rejection' in admitted) return admitted
  const revision = revisionOf(state) + 1
  const edge: ParentEdge = {
    edgeId: op.edgeId, parentId: op.parent, childId: op.child, kind: 'joined', parentDeath: 'detach',
    evidence: { kind: 'consent', revision, signatures: [op.consent.signature] }, state: 'attached',
  }
  const admission: Admission = {
    admissionId: op.admissionId, edgeId: op.edgeId, deciderId: admitted.deciderId, basis: op.basis,
    approvers: admitted.approvers, openedRevision: revision,
  }
  const carried = carriedOf(op.snapshot.networkId, op.snapshot.edges, revision)
  const next = withTree(withAdmission(withEdge(state, edge), admission), op.snapshot.nodes, carried.edges, carried.admissions)
  return accepted(next, {
    subject: op.child,
    basis: op.basis,
    affectedIds: [op.child, op.edgeId, op.admissionId, ...carried.admissions.map(entry => entry.admissionId)],
    recipients: audienceOf(next, [op.parent, op.child, ...op.snapshot.nodes.map(node => node.nodeId)]),
    consumedApprovals: admitted.consumed,
    delta: {
      kind: 'subtree.joined', edge, admission, nodes: op.snapshot.nodes, edges: carried.edges, admissions: carried.admissions,
      source: { networkId: op.snapshot.networkId, digest: op.snapshot.digest, consent: op.consent.signature },
    },
  })
}

/**
 * The first command of a network a split created: the new root adopts the subtree the old root's signed decision cut
 * loose under it.
 * @param state - the committed state, holding no decision yet.
 * @param command - the adoption command, signed by the new root.
 * @param op - the adoption operation.
 * @returns the reduction, or a refusal.
 */
export function adoptSubtree(state: NetworkState, command: NetworkCommand, op: SubtreeAdoptOperation): Reduction {
  const { opId } = command
  if (state.decisions.length !== 0) return refused(opId, 'INVALID_COMMAND', 'a split network adopts its subtree with its first command')
  const record = op.record
  const { decision } = record
  const { delta } = decision
  if (decision.networkId !== op.predecessor.networkId || (delta.kind !== 'edge.ended' && delta.kind !== 'node.destroyed')) {
    return refused(opId, 'INVALID_PROOF', 'the record is not an ending decision of the predecessor network')
  }
  if (!verifyPeerSignature(op.predecessor.rootKey, decisionMessage(decision), record.signature)) {
    return refused(opId, 'INVALID_PROOF', 'the record is not the predecessor root\'s signature')
  }
  const root = nodeOf(state, state.network.rootId)
  const split = delta.splits?.find(entry => entry.networkId === state.network.networkId)
  if (root === undefined || split === undefined) return refused(opId, 'NOT_FOUND', 'the record carries no split of this network')
  if (split.rootId !== root.nodeId || split.rootId !== command.actorId || split.rootKey !== root.identityKey) {
    return refused(opId, 'INVALID_PROOF', 'the split names another root than the one adopting it')
  }
  const revision = revisionOf(state) + 1
  const nodes = split.nodes.filter(node => node.nodeId !== root.nodeId)
  const carried = carriedOf(decision.networkId, split.edges, revision)
  const next = withTree(state, nodes, carried.edges, carried.admissions)
  return accepted(next, {
    subject: root.nodeId,
    basis: 'root',
    affectedIds: [
      ...nodes.map(node => node.nodeId), ...carried.edges.map(edge => edge.edgeId), ...carried.admissions.map(entry => entry.admissionId),
    ],
    recipients: audienceOf(state, split.nodes.map(node => node.nodeId)),
    consumedApprovals: [],
    delta: {
      kind: 'subtree.adopted', nodes, edges: carried.edges, admissions: carried.admissions,
      source: {
        networkId: decision.networkId, rootId: op.predecessor.rootId, rootKey: op.predecessor.rootKey,
        revision: decision.revision, signature: record.signature,
      },
    },
  })
}

/**
 * Freeze this network around one pending merge: from here nothing commits but the merge's end, and no business runs.
 * @param state - the committed state.
 * @param command - the freeze command.
 * @param op - the freeze operation.
 * @returns the reduction, or a refusal.
 */
export function freezeSubtree(state: NetworkState, command: NetworkCommand, op: SubtreeFreezeOperation): Reduction {
  const { opId } = command
  if (command.actorId !== state.network.rootId) return refused(opId, 'DENIED', 'only the root freezes its network')
  if (op.target.networkId === state.network.networkId) return refused(opId, 'INVALID_COMMAND', 'a network cannot be merged into itself')
  if (treeSnapshot(state).digest !== op.digest) return refused(opId, 'STALE_REVISION', 'the tree changed since the digest was taken')
  const successor: NetworkSuccessor = { ...op.target, opId: op.opId, digest: op.digest, phase: 'frozen' }
  return accepted({ ...state, successor }, {
    subject: op.target.networkId,
    basis: 'root',
    affectedIds: [op.opId, op.target.networkId],
    recipients: audienceOf(state, state.nodes.map(node => node.nodeId)),
    consumedApprovals: [],
    delta: { kind: 'subtree.frozen', successor },
  })
}

/**
 * Record that the target network committed the merge, against that network's own signed record.
 * @param state - the committed state of a frozen network.
 * @param command - the command.
 * @param op - the operation naming the target's record.
 * @returns the reduction, or a refusal.
 */
export function succeedSubtree(state: NetworkState, command: NetworkCommand, op: SubtreeSucceedOperation): Reduction {
  const { opId } = command
  const held = pendingSuccessor(state, command)
  if ('rejection' in held) return held
  const record = op.record
  const { decision } = record
  if (decision.delta.kind !== 'subtree.joined') return refused(opId, 'INVALID_PROOF', 'the record does not carry a merge')
  const { delta } = decision
  if (decision.networkId !== held.networkId || decision.opId !== held.opId || decision.operation !== 'subtree.join'
    || delta.edge.childId !== state.network.rootId || delta.source.networkId !== state.network.networkId
    || delta.source.digest !== held.digest
    || !verifyPeerSignature(held.rootKey, decisionMessage(decision), record.signature)) {
    return refused(opId, 'INVALID_PROOF', 'the record is not the target root\'s committed merge of this very tree')
  }
  const successor: NetworkSuccessor = { ...held, phase: 'succeeded' }
  return accepted({ ...state, successor }, {
    subject: held.networkId,
    basis: 'root',
    affectedIds: [held.opId, held.networkId],
    recipients: audienceOf(state, state.nodes.map(node => node.nodeId)),
    consumedApprovals: [],
    delta: { kind: 'subtree.succeeded', successor, record },
  })
}

/**
 * Unfreeze after the target network sealed the merge's operation id without committing it.
 * @param state - the committed state of a frozen network.
 * @param command - the command.
 * @param op - the operation naming the target's sealed record.
 * @returns the reduction, or a refusal.
 */
export function restoreSubtree(state: NetworkState, command: NetworkCommand, op: SubtreeRestoreOperation): Reduction {
  const { opId } = command
  const held = pendingSuccessor(state, command)
  if ('rejection' in held) return held
  const record = op.termination
  const { decision } = record
  if (decision.networkId !== held.networkId || decision.opId !== held.opId || decision.operation !== 'op.abort'
    || !verifyPeerSignature(held.rootKey, decisionMessage(decision), record.signature)) {
    return refused(opId, 'INVALID_PROOF', 'the record is not the target root\'s seal of this very merge')
  }
  return accepted(releasedOfSuccessor(state), {
    subject: held.networkId,
    basis: 'root',
    affectedIds: [held.opId, held.networkId],
    recipients: audienceOf(state, state.nodes.map(node => node.nodeId)),
    consumedApprovals: [],
    delta: { kind: 'subtree.restored', successor: held, termination: record },
  })
}

/** The successor a frozen network holds; only its root may end the merge, and only while it is still pending. */
function pendingSuccessor(state: NetworkState, command: NetworkCommand): NetworkSuccessor | Refusal {
  if (command.actorId !== state.network.rootId) return refused(command.opId, 'DENIED', 'only the root ends a merge of its network')
  const { successor } = state
  if (successor === undefined || successor.phase !== 'frozen') return refused(command.opId, 'DENIED', 'this network is not frozen for a merge')
  return successor
}

/** A carried tree: every edge with its origin, and the fresh admission each carried edge is opened with. */
function carriedOf(sourceNetworkId: NetworkId, edges: readonly ParentEdge[], revision: number) {
  const carried = edges.map(edge => ({
    ...edge, evidence: { ...edge.evidence, origin: { networkId: sourceNetworkId, revision: edge.evidence.revision } },
  }))
  const admissions = carried.map((edge): Admission => ({
    admissionId: brandString<NetworkAdmissionId>(derivedId('network-admission/1', sourceNetworkId, edge.edgeId, String(revision))),
    edgeId: edge.edgeId,
    deciderId: edge.parentId,
    basis: 'root',
    approvers: [],
    openedRevision: revision,
  }))
  return { edges: carried, admissions }
}

/** Refuse a snapshot that is not one whole live tree whose root is the joining identity, or that collides with this network. */
function snapshotFailure(opId: NetworkOpId, state: NetworkState, op: SubtreeJoinOperation): Refusal | undefined {
  const { nodes, edges, digest, networkId } = op.snapshot
  if (networkId === state.network.networkId) return refused(opId, 'INVALID_COMMAND', 'a network cannot be merged into itself')
  if (subtreeSnapshotDigest(nodes, edges) !== digest) return refused(opId, 'INVALID_PROOF', 'the snapshot digest does not match its content')
  const root = nodes.find(node => node.nodeId === op.child)
  if (root === undefined || root.identityKey !== op.childKey || root.hostAccountId !== op.hostAccountId || root.life !== 'live') {
    return refused(opId, 'INVALID_PROOF', 'the snapshot does not hold the joining root as the command names it')
  }
  const members = new Set(nodes.map(node => node.nodeId))
  if (members.size !== nodes.length) return refused(opId, 'INVALID_COMMAND', 'the snapshot lists a node twice')
  if (nodes.some(node => node.life !== 'live')) return refused(opId, 'INVALID_COMMAND', 'the snapshot holds a destroyed node')
  if (nodes.some(node => nodeOf(state, node.nodeId) !== undefined)) return refused(opId, 'EXISTING_IDENTITY', 'a member of the snapshot is already registered here')
  if (edges.some(edge => edge.edgeId === op.edgeId)) return refused(opId, 'INVALID_COMMAND', 'the joined edge carries the id of an edge inside the tree')
  if (edges.some(edge => edgeOf(state, edge.edgeId) !== undefined)) return refused(opId, 'INVALID_COMMAND', 'an edge id is already used')
  if (edges.some(edge => edge.state !== 'attached' || !members.has(edge.parentId) || !members.has(edge.childId))) {
    return refused(opId, 'INVALID_COMMAND', 'the snapshot holds an edge outside the tree')
  }
  const parentOf = new Map(edges.map(edge => [edge.childId, edge.parentId]))
  if (parentOf.has(op.child)) return refused(opId, 'INVALID_COMMAND', 'the joining root carries a parent edge inside its own tree')
  for (const node of nodes) {
    if (node.nodeId !== op.child && !reachesRoot(parentOf, node.nodeId, op.child)) {
      return refused(opId, 'INVALID_COMMAND', 'a member of the snapshot is not attached to the joining root')
    }
  }
  return undefined
}

/** Whether one node climbs parent edges to the root without circling; a node with no parent edge reaches only itself. */
function reachesRoot(parentOf: ReadonlyMap<NetworkNodeId, NetworkNodeId>, start: NetworkNodeId, root: NetworkNodeId): boolean {
  const seen = new Set<NetworkNodeId>()
  let current: NetworkNodeId | undefined = start
  while (current !== root) {
    if (current === undefined || seen.has(current)) return false
    seen.add(current)
    current = parentOf.get(current)
  }
  return true
}
