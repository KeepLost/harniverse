/** Derived views over the committed tree; nothing here is stored a second time. */
import { createHash } from 'node:crypto'
import { canonicalJson, sha256Base64Url } from './canonical.ts'
import type { Admission, HostAccountId, HostBinding, NetworkAdmissionId, NetworkEdgeId, NetworkEndpoint, NetworkNode, NetworkNodeId, NetworkPeerLink, NetworkPeerLinkId, NetworkQueueRegistration, NetworkRule, NetworkRuleId, NetworkState, ParentEdge } from './types.ts'

/**
 * Derive a lowercase UUID from a domain label and the fields it binds.
 * A split's network id and a carried edge's admission id come from here: the reducer stays pure and replays equal.
 * @param label - domain label telling kinds of derived ids apart.
 * @param parts - the fields the id binds.
 * @returns the UUID-shaped digest of the label and the fields.
 */
export function derivedId(label: string, ...parts: readonly string[]): string {
  const hex = sha256Hex(`${label}:${parts.join(':')}`)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * The highest revision this holder has accounted for.
 * @param state - the committed state.
 * @returns the cursor the holder advanced to; a root's equals its number of decisions, and the first command expects `0`.
 */
export function revisionOf(state: NetworkState): number {
  return state.throughRevision ?? state.decisions.at(-1)?.revision ?? 0
}

/**
 * Find one node.
 * @param state - the committed state.
 * @param nodeId - the node to find.
 * @returns the node, or `undefined` when the network never registered it.
 */
export function nodeOf(state: NetworkState, nodeId: NetworkNodeId): NetworkNode | undefined {
  return state.nodes.find(node => node.nodeId === nodeId)
}

/**
 * Find one edge.
 * @param state - the committed state.
 * @param edgeId - the edge to find.
 * @returns the edge, or `undefined` when no decision created it.
 */
export function edgeOf(state: NetworkState, edgeId: NetworkEdgeId): ParentEdge | undefined {
  return state.edges.find(edge => edge.edgeId === edgeId)
}

/**
 * Find one admission.
 * @param state - the committed state.
 * @param admissionId - the admission to find.
 * @returns the admission, or `undefined` when no decision created it.
 */
export function admissionOf(state: NetworkState, admissionId: NetworkAdmissionId): Admission | undefined {
  return state.admissions.find(admission => admission.admissionId === admissionId)
}

/**
 * Find one rule.
 * @param state - the committed state.
 * @param ruleId - the rule to find.
 * @returns the rule, or `undefined` when no decision issued it.
 */
export function ruleOf(state: NetworkState, ruleId: NetworkRuleId): NetworkRule | undefined {
  return state.rules.find(rule => rule.ruleId === ruleId)
}

/**
 * Find the host admission service bound to one account.
 * @param state - the committed state.
 * @param hostAccountId - the kernel account.
 * @returns its binding, or `undefined` when the root never bound a service to that account.
 */
export function hostOf(state: NetworkState, hostAccountId: HostAccountId): HostBinding | undefined {
  return state.hosts.find(host => host.hostAccountId === hostAccountId)
}

/**
 * Find one peer link.
 * @param state - the committed state.
 * @param linkId - the link to find.
 * @returns the link, or `undefined` when no decision opened it.
 */
export function peerLinkOf(state: NetworkState, linkId: NetworkPeerLinkId): NetworkPeerLink | undefined {
  return state.peerLinks.find(link => link.linkId === linkId)
}

/**
 * Find the open peer link between two nodes, in either direction.
 * @param state - the committed state.
 * @param left - one endpoint.
 * @param right - the other endpoint.
 * @returns the open link, or `undefined` when none binds the two.
 */
export function openPeerLinkBetween(state: NetworkState, left: NetworkNodeId, right: NetworkNodeId): NetworkPeerLink | undefined {
  return state.peerLinks.find(link => link.closedRevision === undefined
    && ((link.left === left && link.right === right) || (link.left === right && link.right === left)))
}

/**
 * Find the edge through which a node is currently a child.
 * @param state - the committed state.
 * @param nodeId - the node to look up.
 * @returns its attached parent edge, or `undefined` for a root or a detached node.
 */
export function parentEdgeOf(state: NetworkState, nodeId: NetworkNodeId): ParentEdge | undefined {
  return state.edges.find(edge => edge.childId === nodeId && edge.state === 'attached')
}

/**
 * List the attached edges from a node up to its root.
 * @param state - the committed state.
 * @param nodeId - the node to start from.
 * @returns the path edges, nearest parent first.
 */
function pathEdgesOf(state: NetworkState, nodeId: NetworkNodeId): readonly ParentEdge[] {
  const path: ParentEdge[] = []
  for (let edge = parentEdgeOf(state, nodeId); edge !== undefined; edge = parentEdgeOf(state, edge.parentId)) path.push(edge)
  return path
}

/**
 * List a node's ancestors.
 * @param state - the committed state.
 * @param nodeId - the node to start from.
 * @returns the root first and the direct parent last; empty for a root.
 */
export function ancestorsOf(state: NetworkState, nodeId: NetworkNodeId): readonly NetworkNodeId[] {
  return pathEdgesOf(state, nodeId).map(edge => edge.parentId).reverse()
}

/**
 * List a node's subtree.
 * @param state - the committed state.
 * @param nodeId - the subtree root.
 * @returns the root followed by every node reachable through attached edges.
 */
export function subtreeOf(state: NetworkState, nodeId: NetworkNodeId): readonly NetworkNodeId[] {
  const members: NetworkNodeId[] = [nodeId]
  for (const member of members) {
    for (const edge of state.edges) {
      if (edge.parentId === member && edge.state === 'attached') members.push(edge.childId)
    }
  }
  return members
}

/**
 * Find the nearest node that is an ancestor of both.
 * @param state - the committed state.
 * @param left - one node.
 * @param right - the other node.
 * @returns the nearest common ancestor, including either node itself, or `undefined` when they share no root.
 */
export function lowestCommonAncestor(state: NetworkState, left: NetworkNodeId, right: NetworkNodeId): NetworkNodeId | undefined {
  const candidates = new Set<NetworkNodeId>([...ancestorsOf(state, left), left])
  let current: NetworkNodeId | undefined = right
  while (current !== undefined) {
    if (candidates.has(current)) return current
    const edge = parentEdgeOf(state, current)
    current = edge === undefined ? undefined : edge.parentId
  }
  return undefined
}

/**
 * Find one admission together with the edge it belongs to.
 * @param state - the committed state.
 * @param admissionId - the admission to find.
 * @returns the admission and its edge, or `undefined` when no decision created it.
 */
export function admissionWithEdgeOf(
  state: NetworkState,
  admissionId: NetworkAdmissionId,
): { readonly admission: Admission; readonly edge: ParentEdge } | undefined {
  for (const edge of state.edges) {
    const admission = state.admissions.find(candidate => candidate.admissionId === admissionId && candidate.edgeId === edge.edgeId)
    if (admission !== undefined) return { admission, edge }
  }
  return undefined
}

/**
 * Find one edge together with its child node.
 * @param state - the committed state.
 * @param edgeId - the edge to find.
 * @returns the edge and the node it admits, or `undefined` when no decision created the edge.
 */
export function edgeChildOf(
  state: NetworkState,
  edgeId: NetworkEdgeId,
): { readonly edge: ParentEdge; readonly child: NetworkNode } | undefined {
  for (const edge of state.edges) {
    const child = state.nodes.find(node => node.nodeId === edge.childId)
    if (edge.edgeId === edgeId && child !== undefined) return { edge, child }
  }
  return undefined
}

/**
 * Find the admission that currently opens an edge.
 * @param state - the committed state.
 * @param edgeId - the edge to look up.
 * @returns its open admission, or `undefined` when none is open.
 */
export function openAdmissionOf(state: NetworkState, edgeId: NetworkEdgeId): Admission | undefined {
  return state.admissions.find(admission => admission.edgeId === edgeId && admission.closedRevision === undefined)
}

/**
 * Test whether every edge from the root down to a node has an open admission.
 * @param state - the committed state.
 * @param nodeId - the node to test.
 * @returns whether the node is live and its whole path is admitted.
 */
export function admissionPathOpen(state: NetworkState, nodeId: NetworkNodeId): boolean {
  const node = nodeOf(state, nodeId)
  if (node === undefined || node.life !== 'live') return false
  return pathEdgesOf(state, nodeId).every(edge => openAdmissionOf(state, edge.edgeId) !== undefined)
}

/**
 * Find one business address by its id.
 * @param state - the committed state.
 * @param endpointId - the normalized origin, or `instance:<uuid>` of a runtime outside the network.
 * @returns the endpoint, or `undefined` when no decision registered it.
 */
export function endpointOf(state: NetworkState, endpointId: string): NetworkEndpoint | undefined {
  return state.endpoints.find(endpoint => endpoint.endpointId === endpointId)
}

/**
 * Find one queue registration.
 * @param state - the committed state.
 * @param brokerId - the node that keeps the queue.
 * @param queueId - the queue's id inside its broker.
 * @returns the registration, or `undefined` when no decision registered it.
 */
export function registrationOf(state: NetworkState, brokerId: NetworkNodeId, queueId: string): NetworkQueueRegistration | undefined {
  return state.registrations.find(entry => entry.brokerId === brokerId && entry.queueId === queueId)
}

/**
 * Digest a subtree's internal topology.
 * @param state - the committed state.
 * @param nodeId - the subtree root.
 * @returns a digest over the member nodes and their edges, stable across authoring order.
 */
export function subtreeDigest(state: NetworkState, nodeId: NetworkNodeId): string {
  const members = new Set<NetworkNodeId>(subtreeOf(state, nodeId))
  return sha256Base64Url(canonicalJson({
    nodes: state.nodes
      .filter(node => members.has(node.nodeId))
      .map(node => [node.nodeId, node.identityKey, node.hostAccountId, node.life])
      .sort(),
    edges: state.edges
      .filter(edge => members.has(edge.parentId) && members.has(edge.childId))
      .map(edge => [edge.edgeId, edge.parentId, edge.childId, edge.kind, edge.parentDeath, edge.state])
      .sort(),
  }))
}
