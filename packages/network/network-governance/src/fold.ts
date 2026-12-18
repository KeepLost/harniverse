/** Rebuilding the committed tree from its records: the root reopens from them and a node keeps nothing else. */
import { NetworkError } from './errors.ts'
import { projectDelta } from './records.ts'
import { createNetwork, type NetworkSeed } from './transition.ts'
import { nodeOf, revisionOf } from './topology.ts'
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
 * Project one record a node may read, whatever revisions its read domain hid before it.
 * The record must be later than anything the node holds and belong to its network; anything else is corrupt.
 * @param state - the node's projection.
 * @param decision - the next record the node may read.
 * @returns the projection holding it.
 * @throws a {@link NetworkError} with `STATE_CORRUPT` for a record that is not later or belongs to another network.
 */
export function projectRecord(state: NetworkState, decision: NetworkDecision): NetworkState {
  const next = decision.revision
  if (next <= revisionOf(state) || decision.networkId !== state.network.networkId) {
    throw new NetworkError('STATE_CORRUPT', `record ${String(next)} is not a later decision of this network`)
  }
  return { ...projectDelta(state, decision.delta), decisions: [...state.decisions, decision] }
}

/**
 * Account for every decision up to one revision, the ones a read domain hid included.
 * @param state - the holder's projection.
 * @param through - the cursor the root reported.
 * @returns the state whose revision is that cursor.
 * @throws a {@link NetworkError} with `STATE_CORRUPT` for a cursor behind a decision the holder already holds.
 */
export function throughRevision(state: NetworkState, through: number): NetworkState {
  if (!Number.isSafeInteger(through) || through < (state.decisions.at(-1)?.revision ?? 0) || through < revisionOf(state)) {
    throw new NetworkError('STATE_CORRUPT', 'the cursor names a revision behind the ones held')
  }
  return through === state.throughRevision ? state : { ...state, throughRevision: through }
}

/**
 * The tree as it stood at one committed revision.
 * @param state - the committed state.
 * @param revision - a revision between zero and the current one.
 * @returns the state holding the decisions up to that revision.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for a revision that was never committed.
 */
export function atRevision(state: NetworkState, revision: number): NetworkState {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision > revisionOf(state)) {
    throw new NetworkError('INVALID_COMMAND', 'the revision was never committed')
  }
  if (revision === revisionOf(state)) return state
  const held = state.decisions.filter(decision => decision.revision <= revision)
  let view = createNetwork(seedOf(state))
  for (const decision of held) view = { ...projectDelta(view, decision.delta), decisions: [...view.decisions, decision] }
  return view
}
