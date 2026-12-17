import { describe, expect, it } from 'vitest'
import { ancestorsOf, admissionPathOpen, lowestCommonAncestor, parentEdgeOf, revisionOf, subtreeDigest, subtreeOf } from '../src/index.ts'
import { create, delegated, findEdge, identity, newAdmissionId, perform, sole } from './harness.ts'

function fan() {
  const base = delegated()
  const s = identity()
  const d = identity()
  const left = create(base.state, base.a, s, { basis: base.ruleId })
  const state = create(left.state, base.a, d, { basis: base.ruleId }).state
  return { ...base, s, d, state, sEdge: left.edgeId }
}

describe('derived topology', () => {
  it('counts every committed decision as one revision', () => {
    expect(revisionOf(fan().state)).toBe(4)
  })

  it('lists ancestors root first and the subtree through attached edges only', () => {
    const tree = fan()
    expect(ancestorsOf(tree.state, tree.root.nodeId)).toEqual([])
    expect(ancestorsOf(tree.state, tree.a.nodeId)).toEqual([tree.root.nodeId])
    expect(ancestorsOf(tree.state, tree.s.nodeId)).toEqual([tree.root.nodeId, tree.a.nodeId])
    expect(subtreeOf(tree.state, tree.a.nodeId)).toEqual([tree.a.nodeId, tree.s.nodeId, tree.d.nodeId])
    expect(subtreeOf(tree.state, tree.root.nodeId)).toHaveLength(4)
    expect(parentEdgeOf(tree.state, tree.s.nodeId)?.parentId).toBe(tree.a.nodeId)
  })

  it('finds the nearest common ancestor, including an endpoint itself', () => {
    const tree = fan()
    expect(lowestCommonAncestor(tree.state, tree.s.nodeId, tree.d.nodeId)).toBe(tree.a.nodeId)
    expect(lowestCommonAncestor(tree.state, tree.s.nodeId, tree.a.nodeId)).toBe(tree.a.nodeId)
    expect(lowestCommonAncestor(tree.state, tree.s.nodeId, tree.root.nodeId)).toBe(tree.root.nodeId)
    expect(lowestCommonAncestor(tree.state, tree.s.nodeId, identity().nodeId)).toBeUndefined()
  })

  it('reports a closed admission path until the parent is re-admitted', () => {
    const base = delegated()
    const child = identity()
    const under = create(base.state, base.a, child, { basis: base.ruleId })
    const rootEdge = sole(base.state.edges).edgeId
    expect(admissionPathOpen(under.state, child.nodeId)).toBe(true)
    const withdraw = { type: 'admission.withdraw' as const, admissionId: base.admissionId, reason: 'audit' }
    const shut = perform(under.state, base.root, withdraw).state
    expect(admissionPathOpen(shut, child.nodeId)).toBe(false)
    expect(admissionPathOpen(shut, base.root.nodeId)).toBe(true)
    expect(admissionPathOpen(shut, identity().nodeId)).toBe(false)
    const readmit = { type: 'admission.readmit' as const, admissionId: newAdmissionId(), edgeId: rootEdge, basis: 'root' as const, approvals: [] }
    expect(admissionPathOpen(perform(shut, base.root, readmit).state, child.nodeId)).toBe(true)
  })

  it('digests a subtree from its members and internal edges only', () => {
    const tree = fan()
    const before = subtreeDigest(tree.state, tree.a.nodeId)
    const outside = create(tree.state, tree.root, identity()).state
    expect(subtreeDigest(outside, tree.a.nodeId)).toBe(before)
    const destroy = { type: 'node.destroy' as const, nodeId: tree.s.nodeId, reason: 'retired' }
    const inside = perform(outside, tree.a, destroy).state
    expect(subtreeDigest(inside, tree.a.nodeId)).not.toBe(before)
    expect(findEdge(inside, tree.sEdge)?.state).toBe('ended')
  })
})
