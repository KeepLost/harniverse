/** Projection upserts shared by the command reducer and the decision fold; every projection derives from the records alone. */
import type { Admission, DecisionDelta, HostBinding, NetworkNode, NetworkPeerLink, NetworkRule, ParentEdge, NetworkState } from './types.ts'

/** Replace the record `same` accepts, or append; the input is never mutated. */
function upsert<T>(items: readonly T[], item: T, same: (item: T) => boolean): readonly T[] {
  return items.some(same) ? items.map(candidate => (same(candidate) ? item : candidate)) : [...items, item]
}

export function withNode(state: NetworkState, node: NetworkNode): NetworkState {
  return { ...state, nodes: upsert(state.nodes, node, candidate => candidate.nodeId === node.nodeId) }
}

export function withEdge(state: NetworkState, edge: ParentEdge): NetworkState {
  return { ...state, edges: upsert(state.edges, edge, candidate => candidate.edgeId === edge.edgeId) }
}

export function withAdmission(state: NetworkState, admission: Admission): NetworkState {
  return { ...state, admissions: upsert(state.admissions, admission, candidate => candidate.admissionId === admission.admissionId) }
}

export function withRule(state: NetworkState, rule: NetworkRule): NetworkState {
  return { ...state, rules: upsert(state.rules, rule, candidate => candidate.ruleId === rule.ruleId) }
}

export function withHost(state: NetworkState, host: HostBinding): NetworkState {
  return { ...state, hosts: upsert(state.hosts, host, candidate => candidate.hostAccountId === host.hostAccountId) }
}

export function withPeerLink(state: NetworkState, link: NetworkPeerLink): NetworkState {
  return { ...state, peerLinks: upsert(state.peerLinks, link, candidate => candidate.linkId === link.linkId) }
}

export function closed(admission: Admission, revision: number): Admission {
  return { ...admission, closedRevision: revision }
}

/**
 * Apply one committed delta to the projections.
 * Every delta carries the post-image of what it changed, so the fold needs no command and no clock.
 * @param state - the projections before the decision.
 * @param delta - the decision's change.
 * @returns the projections after it.
 */
export function projectDelta(state: NetworkState, delta: DecisionDelta): NetworkState {
  switch (delta.kind) {
    case 'admission.opened': return withAdmission(withEdge(delta.node === undefined ? state : withNode(state, delta.node), delta.edge), delta.admission)
    case 'admission.closed': return withAdmission(state, delta.admission)
    case 'admission.modeChanged': return delta.changed.reduce((current, entry) => withAdmission(current, entry.after), withRule(state, delta.rule))
    case 'rule.issued':
    case 'rule.revoked': return withRule(state, delta.rule)
    case 'edge.ended': return delta.admissions.reduce((current, admission) => withAdmission(current, admission), withEdge(state, delta.edge))
    case 'host.bound': return withHost(state, delta.host)
    case 'peerLink.opened':
    case 'peerLink.closed': return withPeerLink(state, delta.link)
    case 'op.aborted': return state
    default: {
      const nodes = delta.nodes.reduce((current, node) => withNode(current, node), state)
      const edges = delta.edges.reduce((current, edge) => withEdge(current, edge), nodes)
      return delta.admissions.reduce((current, admission) => withAdmission(current, admission), edges)
    }
  }
}
