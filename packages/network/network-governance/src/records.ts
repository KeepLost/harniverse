/** Projection upserts shared by the command reducer and the decision fold; every projection derives from the records alone. */
import type {
  Admission,
  DecisionDelta,
  HostBinding,
  NetworkEndpoint,
  NetworkNode,
  NetworkPeerLink,
  NetworkQueueRegistration,
  NetworkRule,
  NetworkState,
  ParentEdge,
} from './types.ts'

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

export function withEndpoint(state: NetworkState, endpoint: NetworkEndpoint): NetworkState {
  return { ...state, endpoints: upsert(state.endpoints, endpoint, candidate => candidate.endpointId === endpoint.endpointId) }
}

export function withRegistration(state: NetworkState, registration: NetworkQueueRegistration): NetworkState {
  return {
    ...state,
    registrations: upsert(state.registrations, registration, candidate => candidate.networkId === registration.networkId
      && candidate.brokerId === registration.brokerId && candidate.queueId === registration.queueId),
  }
}

/** The state without its successor: a network that took a cancelled merge back signs for itself again. */
export function releasedOfSuccessor(state: NetworkState): NetworkState {
  return Object.fromEntries(Object.entries(state).filter(([key]) => key !== 'successor')) as NetworkState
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
    case 'endpoint.registered':
    case 'endpoint.released': return withEndpoint(state, delta.endpoint)
    case 'queue.registered':
    case 'queue.closed': return withRegistration(state, delta.registration)
    case 'subtree.frozen':
    case 'subtree.succeeded': return { ...state, successor: delta.successor }
    case 'subtree.restored': return releasedOfSuccessor(state)
    case 'subtree.joined': return withTree(withAdmission(withEdge(state, delta.edge), delta.admission), delta.nodes, delta.edges, delta.admissions)
    case 'subtree.adopted': return withTree(state, delta.nodes, delta.edges, delta.admissions)
    default: return withTree(state, delta.nodes, delta.edges, delta.admissions)
  }
}

/**
 * Project one carried tree: its nodes, then its edges, then the admissions that open them.
 * A merge or a split registers its members in this order, so the fold and the reducer agree.
 */
export function withTree(
  state: NetworkState, nodes: readonly NetworkNode[], edges: readonly ParentEdge[], admissions: readonly Admission[],
): NetworkState {
  const withNodes = nodes.reduce((current, node) => withNode(current, node), state)
  const withEdges = edges.reduce((current, edge) => withEdge(current, edge), withNodes)
  return admissions.reduce((current, admission) => withAdmission(current, admission), withEdges)
}
