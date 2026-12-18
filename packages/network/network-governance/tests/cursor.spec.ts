/**
 * A holder's cursor: a node projects the records its read domain shows over the revisions it hid, accounts for every
 * revision up to the cursor the root reported, and cuts its tree at a revision while a root's reopen stays strict.
 */
import { describe, expect, it } from 'vitest'
import {
  appendDecision,
  atRevision,
  createNetwork,
  foldDecisions,
  projectRecord,
  revisionOf,
  seedOf,
  throughRevision,
  visibleChanges,
  type NetworkDecision,
  type NetworkSeed,
  type NetworkState,
} from '../src/index.ts'
import { create, failure, fullTree, host, identity, issue, network, withHost, type Identity } from './harness.ts'

/**
 * A tree of four decisions as its node reads them: its own admission at one, a host binding that reaches the root only
 * at two, a rule issued to the node at three, and a sibling's birth at four.
 */
function tree(): {
  node: Identity
  seed: NetworkSeed
  admission: NetworkDecision
  binding: NetworkDecision
  issued: NetworkDecision
  sibling: NetworkDecision
  all: NetworkState
} {
  const root = identity()
  const node = identity()
  const admitted = create(network(root), root, node).state
  const bound = withHost(admitted, host())
  const ruled = issue(
    bound, root, node.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: node.nodeId }] },
  ).state
  const all = create(ruled, root, identity()).state
  const [admission, binding, issued, sibling] = all.decisions
  if (admission === undefined || binding === undefined || issued === undefined || sibling === undefined) {
    throw new Error('the tree holds four decisions')
  }
  return { node, seed: seedOf(all), admission, binding, issued, sibling, all }
}

/** The projection of a holder that read exactly these records of the tree, earliest first. */
function holding(seed: NetworkSeed, decisions: readonly NetworkDecision[]): NetworkState {
  return decisions.reduce(projectRecord, createNetwork(seed))
}

/** The second record of another network: a later revision that is not this network's. */
function foreignRecord(): NetworkDecision {
  const root = identity()
  const first = create(network(root), root, identity()).state
  const second = create(first, root, identity()).state.decisions[1]
  if (second === undefined) throw new Error('the other network holds no second record')
  return second
}

/** The typed corruption a record that is not a later decision of the network is refused with. */
function notLater(revision: number): { reason: string; detail: string } {
  return { reason: 'STATE_CORRUPT', detail: `record ${String(revision)} is not a later decision of this network` }
}

const BEHIND = { reason: 'STATE_CORRUPT', detail: 'the cursor names a revision behind the ones held' }

describe('the revision of a holder', () => {
  it('is the cursor it advanced to, or the revision of the last record it holds', () => {
    const { seed, admission, issued, all } = tree()
    expect(revisionOf(createNetwork(seed))).toBe(0)
    expect(revisionOf(all)).toBe(4)
    // Records over a gap end at the revision of the last one held.
    const projected = holding(seed, [admission, issued])
    expect(revisionOf(projected)).toBe(3)
    // A cursor accounts for revisions the holder never read.
    expect(revisionOf(throughRevision(projected, 4))).toBe(4)
    expect(revisionOf(throughRevision(projected, 9))).toBe(9)
  })
})

describe('projecting records over a gap', () => {
  it('projects a later record over the revisions a read domain hid', () => {
    const { node, seed, admission, issued, all } = tree()
    // The root's page for the node shows nothing of the host binding, and its cursor still runs past it.
    const page = visibleChanges(all, node.nodeId, 1, 256)
    expect(page.decisions.map(decision => decision.revision)).toEqual([3, 4])
    expect(page.throughRevision).toBe(4)
    const held = holding(seed, [admission])
    const projected = projectRecord(held, issued)
    expect(projected.decisions.map(decision => decision.revision)).toEqual([1, 3])
    expect(revisionOf(projected)).toBe(3)
    expect(projected.throughRevision).toBeUndefined()
    // The projection holds the rule the record issued and the node it was issued to.
    const rule = issued.delta
    if (rule.kind !== 'rule.issued') throw new Error('the third decision issued no rule')
    expect(projected.rules.map(entry => entry.ruleId)).toEqual([rule.rule.ruleId])
    expect(projected.nodes.map(entry => entry.nodeId)).toEqual([all.network.rootId, node.nodeId])
    // The host binding the root alone read is not in it: the registered hosts are those of the tree it started from.
    expect(projected.hosts).toEqual(held.hosts)
    // The projection it started from is left as it was.
    expect(held.decisions.map(decision => decision.revision)).toEqual([1])
    expect(held.rules).toEqual([])
  })

  it('refuses a record the node holds, one behind it, one behind its cursor, and one of another network', () => {
    const { seed, admission, binding, issued, sibling } = tree()
    const held = holding(seed, [admission])
    const projected = projectRecord(held, issued)
    // Another network's record is not this network's, whatever revision it carries.
    expect(failure(() => projectRecord(held, foreignRecord()))).toMatchObject(notLater(2))
    // A record the node already holds is not a later one.
    expect(failure(() => projectRecord(held, admission))).toMatchObject(notLater(1))
    expect(failure(() => projectRecord(projected, issued))).toMatchObject(notLater(3))
    // A record its read domain hid lies behind it now.
    expect(failure(() => projectRecord(projected, binding))).toMatchObject(notLater(2))
    // A record behind the cursor is not later either, though the node never held it.
    const cursor = throughRevision(projected, 5)
    expect(failure(() => projectRecord(cursor, sibling))).toMatchObject(notLater(4))
    expect(projected.decisions.map(decision => decision.revision)).toEqual([1, 3])
  })
})

describe('the cursor of a holder', () => {
  it('accounts for every revision up to the cursor, and is the same state once it holds that cursor', () => {
    const { seed, admission, issued } = tree()
    const projected = holding(seed, [admission, issued])
    const advanced = throughRevision(projected, 4)
    expect(advanced).toEqual({ ...projected, throughRevision: 4 })
    expect(revisionOf(advanced)).toBe(4)
    // The state it started from is left as it was, and the cursor it already holds is the state itself.
    expect(projected.throughRevision).toBeUndefined()
    expect(throughRevision(advanced, 4)).toBe(advanced)
    expect(throughRevision(advanced, 6)).toEqual({ ...projected, throughRevision: 6 })
    // The last record's own revision is a cursor, and so is a revision an empty tree has not read yet.
    expect(throughRevision(projected, 3)).toEqual({ ...projected, throughRevision: 3 })
    expect(throughRevision(createNetwork(seed), 2)).toMatchObject({ decisions: [], throughRevision: 2 })
  })

  it('refuses a cursor behind the records held, behind the cursor held, or not a revision', () => {
    const { seed, admission, issued } = tree()
    const projected = holding(seed, [admission, issued])
    for (const cursor of [0, 1, 2]) {
      expect(failure(() => throughRevision(projected, cursor))).toMatchObject(BEHIND)
    }
    // The last record's revision is behind a cursor that already ran past it.
    const advanced = throughRevision(projected, 5)
    for (const cursor of [3, 4]) {
      expect(failure(() => throughRevision(advanced, cursor))).toMatchObject(BEHIND)
    }
    expect(revisionOf(advanced)).toBe(5)
    for (const cursor of [1.5, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(failure(() => throughRevision(projected, cursor))).toMatchObject(BEHIND)
    }
  })
})

describe('cutting a tree at a revision', () => {
  it('cuts a root\'s tree at any committed revision exactly as its first records fold', () => {
    const state = fullTree()
    const seed = seedOf(state)
    for (const revision of [0, 1, 2, 7, 13]) {
      expect(atRevision(state, revision)).toStrictEqual(foldDecisions(seed, state.decisions.slice(0, revision)))
    }
    expect(atRevision(state, revisionOf(state))).toBe(state)
    for (const revision of [15, -1, 1.5]) {
      expect(failure(() => atRevision(state, revision)).reason).toBe('INVALID_COMMAND')
    }
  })

  it('replays only the records a gapped tree holds up to the revision', () => {
    const { seed, admission, issued, sibling } = tree()
    const held = holding(seed, [admission])
    const projected = projectRecord(held, issued)
    const gapped = projectRecord(projected, sibling)
    expect(gapped.decisions.map(decision => decision.revision)).toEqual([1, 3, 4])
    // Revision two was never held: the tree at two is the admission alone, and at three the admission and the rule.
    expect(atRevision(gapped, 2)).toStrictEqual(held)
    expect(atRevision(gapped, 3)).toStrictEqual(projected)
    expect(atRevision(gapped, 4)).toBe(gapped)
    expect(failure(() => atRevision(gapped, 5)).reason).toBe('INVALID_COMMAND')
    // A cursor past the last record held is a revision the holder accounted for, and cuts like any other.
    const cursor = throughRevision(gapped, 6)
    expect(atRevision(cursor, 6)).toBe(cursor)
    expect(atRevision(cursor, 5)).toStrictEqual(gapped)
  })
})

describe('a root reopening its records', () => {
  it('refuses the gap a node may project, and a record of another network', () => {
    const { seed, admission, binding, issued, sibling, all } = tree()
    const missing = (revision: number) => ({ reason: 'STATE_CORRUPT', detail: `record ${String(revision)} is missing or belongs to another network` })
    expect(failure(() => foldDecisions(seed, [admission, issued]))).toMatchObject(missing(3))
    expect(failure(() => appendDecision(foldDecisions(seed, [admission]), issued))).toMatchObject(missing(3))
    // A record of another network is not folded even where the sequence is otherwise contiguous.
    const foreign = { ...binding, networkId: foreignRecord().networkId }
    expect(failure(() => foldDecisions(seed, [admission, foreign, issued, sibling]))).toMatchObject(missing(2))
    // The contiguous history of one network folds back into the tree the reducer produced.
    expect(foldDecisions(seed, [admission, binding, issued, sibling])).toEqual(all)
    expect(revisionOf(foldDecisions(seed, all.decisions))).toBe(4)
  })
})
