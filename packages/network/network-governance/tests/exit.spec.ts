import { describe, expect, it } from 'vitest'
import { applyNetworkCommand } from '../src/index.ts'
import {
  NOW,
  birth,
  withdraw,
  command,
  create,
  delegated,
  detach,
  destroy,
  identity,
  issue,
  join,
  joined,
  network,
  newEdgeId,
  no,
  perform,
  send,
  signed,
  sole,
} from './harness.ts'

describe('detach', () => {
  it('lets either endpoint of a joined edge leave and closes its admission', () => {
    const { root, x, state, edgeId } = joined()
    const left = perform(state, x, detach(edgeId)).state
    expect(sole(left.edges)).toMatchObject({ state: 'ended', endedAt: NOW })
    expect(sole(left.admissions).closedRevision).toBe(2)
    expect(sole(left.decisions.slice(1))).toMatchObject({ actor: x.nodeId, reason: 'leave', recipients: [root.nodeId, x.nodeId] })
    expect(no(send(left, root, detach(edgeId))).reason).toBe('DENIED')
  })

  it('never detaches a born edge and refuses strangers and unknown edges', () => {
    const base = delegated()
    const edgeId = sole(base.state.edges).edgeId
    const stranger = identity()
    const adopted = perform(base.state, base.root, birth(base.root.nodeId, stranger)).state
    expect(no(send(adopted, base.a, detach(edgeId))).reason).toBe('BIRTH_IMMUTABLE')
    expect(no(send(adopted, stranger, detach(edgeId))).reason).toBe('DENIED')
    expect(no(send(adopted, base.root, detach(newEdgeId()))).reason).toBe('NOT_FOUND')
  })
})

describe('destroy', () => {
  it('applies each birth term once and leaves a tombstone', () => {
    const root = identity()
    const a = identity()
    const s = identity()
    const d = identity()
    const guest = identity()
    const born = create(network(root), root, a, { parentDeath: 'cascade' })
    const granted = issue(born.state, root, a.nodeId, { actions: ['child.create', 'child.join'], targets: [{ kind: 'node', id: a.nodeId }] })
    const withS = create(granted.state, a, s, { basis: granted.ruleId, parentDeath: 'cascade' })
    const withD = create(withS.state, a, d, { basis: granted.ruleId })
    const tied = perform(withD.state, a, join(withD.state, a, a, guest, { basis: granted.ruleId })).state
    const retiring = command(tied, root, destroy(a.nodeId))
    const outcome = applyNetworkCommand(tied, signed(root, retiring), NOW)
    if (!outcome.ok) throw new Error(outcome.rejection.detail)
    const final = outcome.state
    const life = (who: typeof a) => sole(final.nodes.filter(node => node.nodeId === who.nodeId)).life
    expect([a, s, d, guest].map(life)).toEqual(['destroyed', 'destroyed', 'live', 'live'])
    expect(final.edges.every(edge => edge.state === 'ended')).toBe(true)
    expect(final.admissions.every(admission => admission.closedRevision !== undefined)).toBe(true)
    expect(outcome.receipt.affectedIds).toHaveLength(10)
    const last = sole(final.decisions.slice(-1))
    expect(last).toMatchObject({ operation: 'node.destroy', subject: a.nodeId, reason: 'retired' })
    expect(last.recipients).toEqual(expect.arrayContaining([root.nodeId, d.nodeId, guest.nodeId]))
    const replay = applyNetworkCommand(final, signed(root, retiring), NOW)
    expect(replay.ok && replay.replayed).toBe(true)
    expect(no(send(final, root, destroy(a.nodeId))).reason).toBe('ALREADY_DESTROYED')
  })

  it('refuses an unknown node, a joined parent, and a stranger', () => {
    const base = delegated()
    const guest = identity()
    const tied = perform(base.state, base.a, join(base.state, base.a, base.a, guest, { basis: base.ruleId })).state
    expect(no(send(tied, base.a, destroy(identity().nodeId))).reason).toBe('NOT_FOUND')
    expect(no(send(tied, base.a, destroy(guest.nodeId))).reason).toBe('DENIED')
    expect(no(send(tied, guest, destroy(base.a.nodeId))).reason).toBe('DENIED')
    const gone = perform(tied, guest, destroy(guest.nodeId)).state
    const [rootEdge] = gone.edges
    expect(rootEdge).toMatchObject({ state: 'attached' })
    expect(sole(gone.edges.filter(entry => entry.childId === guest.nodeId))).toMatchObject({ state: 'ended' })
    expect(gone.admissions.filter(admission => admission.closedRevision === undefined)).toHaveLength(1)
  })
})

describe('child quota', () => {
  it('counts attached children along the basis chain, including a withdrawn one', () => {
    const base = delegated({ limits: { maxChildren: 2 } })
    const first = create(base.state, base.a, identity(), { basis: base.ruleId })
    const second = create(first.state, base.a, identity(), { basis: base.ruleId })
    const third = birth(base.a.nodeId, identity(), { basis: base.ruleId })
    expect(no(send(second.state, base.a, third)).reason).toBe('QUOTA_EXCEEDED')
    const cut = perform(second.state, base.a, withdraw(first.admissionId)).state
    expect(no(send(cut, base.a, third)).reason).toBe('QUOTA_EXCEEDED')
  })

  it('narrows a quota through a second delegation', () => {
    const base = delegated({ limits: { maxChildren: 2 }, redelegable: true, subtree: true })
    const b = identity()
    const born = create(base.state, base.a, b, { basis: base.ruleId })
    const under = issue(born.state, base.a, b.nodeId, {
      actions: ['child.create'],
      targets: [{ kind: 'node', id: b.nodeId }],
      limits: { maxChildren: 1 },
      basis: base.ruleId,
    })
    const one = create(under.state, b, identity(), { basis: under.ruleId })
    const two = birth(b.nodeId, identity(), { basis: under.ruleId })
    expect(no(send(one.state, b, two)).reason).toBe('QUOTA_EXCEEDED')
  })
})
