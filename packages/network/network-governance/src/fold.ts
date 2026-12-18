/** Rebuilding the committed tree from its records: the root reopens from them and a node keeps nothing else. */
import { NetworkError } from './errors.ts'
import { projectDelta } from './records.ts'
import { createNetwork, type NetworkSeed } from './transition.ts'
import { nodeOf } from './topology.ts'
import type { NetworkDecision, NetworkState } from './types.ts'

/**
 * The seed a tree's records fold over: its network record, its root identity, and the host services registered at creation.
 * @param state - the committed state.
 * @returns the seed that reproduces the empty tree before its first decision.
 */
export function seedOf(state: NetworkState): NetworkSeed {
  const root = nodeOf(state, state.network.rootId)
  if (root === undefined) throw new NetworkError('STATE_CORRUPT', 'the root identity is missing')
  return {
    networkId: state.network.networkId,
    rootId: root.nodeId,
    rootKey: root.identityKey,
    hostAccountId: root.hostAccountId,
    hosts: state.network.hosts,
  }
}

/**
 * Fold committed decisions back into the projections.
 * The sequence must be contiguous from revision one and belong to one network; anything else is corrupt.
 * @param seed - the network record and root identity.
 * @param decisions - the committed records, revision one first.
 * @returns the state whose projections and history equal what the reducer produced.
 * @throws a {@link NetworkError} with `STATE_CORRUPT` for a gap or a foreign record.
 */
export function foldDecisions(seed: NetworkSeed, decisions: readonly NetworkDecision[]): NetworkState {
  return decisions.reduce(appendDecision, createNetwork(seed))
}

/**
 * Append one committed decision to the projections.
 * The decision must be the next revision of the same network; anything else is corrupt.
 * @param state - the committed state.
 * @param decision - the next committed record.
 * @returns the state holding it.
 * @throws a {@link NetworkError} with `STATE_CORRUPT` for a gap or a foreign record.
 */
export function appendDecision(state: NetworkState, decision: NetworkDecision): NetworkState {
  const next = decision.revision
  if (next !== state.decisions.length + 1 || decision.networkId !== state.network.networkId) {
    throw new NetworkError('STATE_CORRUPT', `record ${String(next)} is missing or belongs to another network`)
  }
  return { ...projectDelta(state, decision.delta), decisions: [...state.decisions, decision] }
}

/**
 * The tree as it stood at one committed revision.
 * @param state - the committed state.
 * @param revision - a revision between zero and the current one.
 * @returns the state holding exactly the first `revision` decisions.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for a revision that was never committed.
 */
export function atRevision(state: NetworkState, revision: number): NetworkState {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision > state.decisions.length) {
    throw new NetworkError('INVALID_COMMAND', 'the revision was never committed')
  }
  return revision === state.decisions.length ? state : foldDecisions(seedOf(state), state.decisions.slice(0, revision))
}
