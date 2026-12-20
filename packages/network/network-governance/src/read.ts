/** Read-domain filtering: what one node may see of the committed tree and of its history. */
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import type { CanonicalValue } from './canonical.ts'
import { NetworkError } from './errors.ts'
import { atRevision } from './fold.ts'
import { readRequestMessage } from './proof.ts'
import { ancestorsOf, edgeOf, nodeOf, revisionOf, subtreeOf } from './topology.ts'
import { parseReadProof } from './validate.ts'
import type { ChangeSlice, NetworkDecision, NetworkEdgeId, NetworkNodeId, NetworkReadProof, NetworkRule, NetworkState, TopologyView } from './types.ts'

/** Largest number of decisions one history page counts, visible or not. */
export const CHANGE_PAGE_MAX = 256

/** What one viewer may read: its ancestor path, its own subtree, and every rule an ancestor holds. */
export interface ReadDomain {
  /** The registered node asking to read. */
  readonly viewerId: NetworkNodeId
  /** The viewer itself, its ancestors, and the members of its own subtree. */
  readonly members: ReadonlySet<NetworkNodeId>
  /** The viewer's ancestors, the root first. */
  readonly ancestors: readonly NetworkNodeId[]
}

/**
 * Resolve one viewer's read domain.
 * The root reads the whole graph; any other node reads its ancestor path and its own subtree.
 * @param state - the committed state the view is cut from.
 * @param viewerId - the registered node asking to read.
 * @returns the viewer's domain.
 */
export function readDomainOf(state: NetworkState, viewerId: NetworkNodeId): ReadDomain {
  const ancestors = ancestorsOf(state, viewerId)
  if (viewerId === state.network.rootId) return { viewerId, members: new Set(state.nodes.map(node => node.nodeId)), ancestors }
  return { viewerId, members: new Set([...ancestors, ...subtreeOf(state, viewerId)]), ancestors }
}

function ruleVisibleTo(domain: ReadDomain, rule: NetworkRule): boolean {
  return domain.members.has(rule.holder) || domain.ancestors.includes(rule.holder)
}

function edgeVisibleTo(state: NetworkState, domain: ReadDomain, edgeId: NetworkEdgeId): boolean {
  const edge = edgeOf(state, edgeId)
  return edge !== undefined && (domain.members.has(edge.parentId) || domain.members.has(edge.childId))
}

/**
 * Test whether one committed decision lies inside a viewer's read domain.
 * A decision is visible when the viewer is one of its recipients or when it touches an object the viewer may read.
 * @param state - the committed state; edges and rules are resolved against it.
 * @param domain - the viewer's read domain.
 * @param decision - the committed decision.
 * @returns whether the viewer may read the decision.
 */
export function decisionVisibleTo(state: NetworkState, domain: ReadDomain, decision: NetworkDecision): boolean {
  if (decision.recipients.includes(domain.viewerId)) return true
  const { delta } = decision
  switch (delta.kind) {
    case 'admission.opened': {
      return domain.members.has(delta.edge.parentId) || domain.members.has(delta.edge.childId)
        || (delta.node !== undefined && domain.members.has(delta.node.nodeId))
    }
    case 'admission.closed': return edgeVisibleTo(state, domain, delta.admission.edgeId)
    case 'admission.modeChanged': {
      return ruleVisibleTo(domain, delta.rule) || delta.changed.some(entry => edgeVisibleTo(state, domain, entry.after.edgeId))
    }
    case 'rule.issued':
    case 'rule.revoked': return ruleVisibleTo(domain, delta.rule)
    case 'edge.ended': return domain.members.has(delta.edge.parentId) || domain.members.has(delta.edge.childId)
    // A peer link reaches its endpoints and whoever may read both of them.
    case 'peerLink.opened':
    case 'peerLink.closed': return domain.members.has(delta.link.left) || domain.members.has(delta.link.right)
    // A binding, a sealed operation id, and the phases of a merge reach their recipients only.
    case 'host.bound':
    case 'op.aborted':
    case 'subtree.frozen':
    case 'subtree.succeeded':
    case 'subtree.restored': return false
    // An address is a routing clue the whole network reads, so endpoints dial one another directly; a private queue
    // stays inside its broker's domain.
    case 'endpoint.registered':
    case 'endpoint.released': return true
    case 'queue.registered':
    case 'queue.closed': return domain.members.has(delta.registration.brokerId)
    default: {
      return delta.nodes.some(node => domain.members.has(node.nodeId))
        || delta.edges.some(edge => domain.members.has(edge.parentId) || domain.members.has(edge.childId))
    }
  }
}

/**
 * Cut one page of the history for a viewer.
 * The page spans at most `limit` decisions counted before filtering, so the cursor still advances past what was hidden.
 * @param state - the committed state.
 * @param viewerId - the registered node asking to read.
 * @param afterRevision - the cursor the viewer last advanced to.
 * @param limit - decisions counted per page, visible or not.
 * @returns the visible decisions, the cursor to advance to, and the revision the page was cut at.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for a cursor or a page size out of range.
 */
export function visibleChanges(state: NetworkState, viewerId: NetworkNodeId, afterRevision: number, limit: number): ChangeSlice {
  const asOf = revisionOf(state)
  if (!Number.isSafeInteger(afterRevision) || afterRevision < 0 || afterRevision > asOf) {
    throw new NetworkError('INVALID_COMMAND', 'the cursor names a revision that was never committed')
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CHANGE_PAGE_MAX) {
    throw new NetworkError('INVALID_COMMAND', `the page size must be 1 to ${String(CHANGE_PAGE_MAX)}`)
  }
  const domain = readDomainOf(state, viewerId)
  const throughRevision = Math.min(asOf, afterRevision + limit)
  return {
    networkId: state.network.networkId,
    asOfRevision: asOf,
    throughRevision,
    decisions: state.decisions.filter(decision => decision.revision > afterRevision && decision.revision <= throughRevision)
      .filter(decision => decisionVisibleTo(state, domain, decision)),
  }
}

/** Options of one topology read. */
export interface TopologyRead {
  /** Restrict the view to one subtree; the viewer must stand in or above it. */
  readonly subtree?: NetworkNodeId
  /** Read the tree as it stood at one committed revision. */
  readonly atRevision?: number
}

/**
 * Project the committed tree as one viewer may see it.
 * A node sees its ancestor path, its own subtree, and the rules those nodes hold; a request naming any other subtree is refused.
 * @param state - the committed state.
 * @param viewerId - the registered node asking to read.
 * @param read - the optional subtree and revision.
 * @returns the visible nodes, edges, admissions, and rules.
 * @throws a {@link NetworkError} with `DENIED` for a subtree outside the viewer's domain.
 */
export function topologyView(state: NetworkState, viewerId: NetworkNodeId, read: TopologyRead = {}): TopologyView {
  const view = read.atRevision === undefined ? state : atRevision(state, read.atRevision)
  const domain = readDomainOf(view, viewerId)
  let members = domain.members
  if (read.subtree !== undefined && read.subtree !== viewerId) {
    const whole = new Set(view.nodes.map(node => node.nodeId))
    const own = viewerId === view.network.rootId ? whole : new Set(subtreeOf(view, viewerId))
    if (own.has(read.subtree)) members = new Set(subtreeOf(view, read.subtree))
    else if (!domain.ancestors.includes(read.subtree)) throw new NetworkError('DENIED', 'the subtree lies outside the viewer\'s read domain')
  }
  const edges = view.edges.filter(edge => members.has(edge.parentId) && members.has(edge.childId))
  const edgeIds = new Set(edges.map(edge => edge.edgeId))
  return {
    networkId: view.network.networkId,
    asOfRevision: revisionOf(view),
    nodes: view.nodes.filter(node => members.has(node.nodeId)),
    edges,
    admissions: view.admissions.filter(admission => edgeIds.has(admission.edgeId)),
    rules: view.rules.filter(rule => ruleVisibleTo(domain, rule)),
    // A viewer always sees its own links; any other link only when both endpoints are readable.
    peerLinks: view.peerLinks.filter(link => link.left === viewerId || link.right === viewerId
      || (members.has(link.left) && members.has(link.right))),
    // Addresses and queues are routing clues every node may read; a released address and a closed queue drop out.
    endpoints: view.endpoints.filter(endpoint => endpoint.releasedRevision === undefined),
    registrations: view.registrations.filter(registration => registration.closedRevision === undefined),
  }
}

/** How far a read proof's timestamp may lie from the verifier's clock, in milliseconds. */
export const READ_PROOF_SKEW_MS = 90_000

/**
 * Verify one read request's proof and name its viewer.
 * The proof must come from a registered node's pinned key, cover this exact request, and lie inside the skew window.
 * A tombstone reads too: a destroyed node learns of its own destruction through the same channel and acts on it at home.
 * @param state - the committed state the viewer is registered in.
 * @param value - the untrusted proof.
 * @param method - the Remote method name the proof must cover.
 * @param params - the request's parameters as the signer saw them.
 * @param now - the verifier's clock in Unix milliseconds.
 * @returns the verified viewer.
 * @throws a {@link NetworkError} with `INVALID_PROOF` for a malformed, foreign, or stale proof.
 */
export function verifyReadProof(state: NetworkState, value: unknown, method: string, params: CanonicalValue, now: number): NetworkNodeId {
  let proof: NetworkReadProof
  try {
    proof = parseReadProof(value)
  } catch {
    // The parser reports every malformed field as NetworkError; a presented proof is only ever INVALID_PROOF.
    throw new NetworkError('INVALID_PROOF', 'the read proof is malformed')
  }
  const viewer = nodeOf(state, proof.viewerId)
  if (viewer === undefined || Math.abs(now - proof.timestamp) > READ_PROOF_SKEW_MS
    || !verifyPeerSignature(
      viewer.identityKey, readRequestMessage(proof.viewerId, method, params, proof.timestamp, proof.nonce), proof.signature,
    )) {
    throw new NetworkError('INVALID_PROOF', 'the read proof does not match a registered live node')
  }
  return viewer.nodeId
}
