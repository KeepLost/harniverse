import { describe, expect, it } from 'vitest'
import { atRevision, foldDecisions, revisionOf, seedOf } from '../src/index.ts'
import { create, failure, fullTree, identity, join, network, ok, send, type Identity } from './harness.ts'

describe('folding committed records', () => {
  it('rebuilds every projection and the history itself from the records alone', () => {
    const state = fullTree()
    expect(revisionOf(state)).toBe(14)
    expect(new Set(state.decisions.map(decision => decision.delta.kind)).size).toBe(9)
    expect(foldDecisions(seedOf(state), state.decisions)).toEqual(state)
  })

  it('cuts the tree at any committed revision and refuses one that was never committed', () => {
    const state = fullTree()
    expect(atRevision(state, 3).decisions.map(decision => decision.revision)).toEqual([1, 2, 3])
    expect(atRevision(state, 0).nodes.map(node => node.nodeId)).toEqual([state.network.rootId])
    expect(atRevision(state, revisionOf(state))).toBe(state)
    expect(failure(() => atRevision(state, revisionOf(state) + 1)).reason).toBe('INVALID_COMMAND')
    expect(failure(() => atRevision(state, -1)).reason).toBe('INVALID_COMMAND')
  })

  it('reports a gap or a foreign record as corrupt instead of folding an empty tree', () => {
    const state = fullTree()
    const seed = seedOf(state)
    const gapped = [...state.decisions.slice(0, 2), ...state.decisions.slice(3)]
    expect(failure(() => foldDecisions(seed, gapped)).reason).toBe('STATE_CORRUPT')
    const foreign = state.decisions.map((decision, index) => (index === 1 ? { ...decision, networkId: '00000000-0000-4000-8000-000000000000' as typeof decision.networkId } : decision))
    expect(failure(() => foldDecisions(seed, foreign)).reason).toBe('STATE_CORRUPT')
    expect(foldDecisions(seed, [])).toMatchObject({ decisions: [], edges: [], admissions: [], rules: [], nodes: [{ nodeId: seed.rootId }] })
  })

  it('refuses to seed from a tree whose root identity is gone', () => {
    expect(failure(() => seedOf({ ...fullTree(), nodes: [] })).reason).toBe('STATE_CORRUPT')
  })

  it('records the identity a birth or a first join registered, so a node survives on its records alone', () => {
    const root: Identity = identity()
    const child: Identity = identity()
    const born = create(network(root), root, child)
    expect(born.state.decisions[0]?.delta).toMatchObject({ kind: 'admission.opened', node: { nodeId: child.nodeId, identityKey: child.publicKey } })
    const outsider = identity()
    const registered = ok(send(born.state, root, join(born.state, root, root, outsider)))
    expect(registered.decisions[1]?.delta).toMatchObject({ kind: 'admission.opened', node: { nodeId: outsider.nodeId, identityKey: outsider.publicKey } })
    const folded = foldDecisions(seedOf(registered), registered.decisions)
    expect(folded.nodes.map(node => node.nodeId)).toEqual([root.nodeId, child.nodeId, outsider.nodeId])
  })
})
