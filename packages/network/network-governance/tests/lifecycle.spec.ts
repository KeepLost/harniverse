import { describe, expect, it } from 'vitest'
import { admissionPathOpen, type ApprovalProof, type BirthOperation } from '../src/index.ts'
import {
  NOW,
  approve,
  birth,
  create,
  delegated,
  detach,
  destroy,
  findAdmission,
  identity,
  issue,
  join,
  joined,
  network,
  newEdgeId,
  no,
  openEdge,
  perform,
  readmit,
  send,
  sole,
  withdraw,
} from './harness.ts'

describe('birth', () => {
  it('registers a new identity once, with a born edge and an open admission', () => {
    const root = identity()
    const child = identity()
    const operation = birth(root.nodeId, child, { parentDeath: 'cascade' })
    const { state } = perform(network(root), root, operation)
    const node = sole(state.nodes.filter(entry => entry.nodeId === child.nodeId))
    expect(node).toMatchObject({ identityKey: child.publicKey, life: 'live' })
    expect(sole(state.edges)).toMatchObject({ parentId: root.nodeId, childId: child.nodeId, kind: 'born', parentDeath: 'cascade' })
    expect(sole(state.admissions)).toMatchObject({ deciderId: root.nodeId, basis: 'root', approvers: [], openedRevision: 1 })
    const [decision] = state.decisions
    expect(decision).toMatchObject({ operation: 'child.create', subject: child.nodeId, recipients: [child.nodeId] })
    expect(decision).not.toHaveProperty('reason')
    expect(no(send(state, root, operation)).reason).toBe('EXISTING_IDENTITY')
  })

  it('lets only the parent create a child under itself and mints each id once', () => {
    const base = delegated()
    const stranger = identity()
    const operation = birth(base.a.nodeId, stranger, { basis: base.ruleId })
    expect(no(send(base.state, base.root, operation)).reason).toBe('DENIED')
    const foreign: BirthOperation = { ...operation, parent: base.root.nodeId }
    expect(no(send(base.state, base.a, foreign)).reason).toBe('DENIED')
    const done = perform(base.state, base.a, operation).state
    const edge = birth(base.a.nodeId, identity(), { basis: base.ruleId, edgeId: sole(base.state.edges).edgeId })
    expect(no(send(done, base.a, edge)).reason).toBe('INVALID_COMMAND')
    const admission = birth(base.a.nodeId, identity(), { basis: base.ruleId, admissionId: operation.admissionId })
    expect(no(send(done, base.a, admission)).reason).toBe('INVALID_COMMAND')
  })
})

describe('join', () => {
  it('registers an unknown identity from its key and the other endpoint consent', () => {
    const { root, x, state, edgeId, admissionId } = joined()
    const node = sole(state.nodes.filter(entry => entry.nodeId === x.nodeId))
    expect(node).toMatchObject({ identityKey: x.publicKey, life: 'live' })
    const [edge] = state.edges
    expect(edge).toMatchObject({ kind: 'joined', parentDeath: 'detach', evidence: { kind: 'consent' } })
    expect(edge?.evidence.signatures).toHaveLength(1)
    expect(sole(state.admissions)).toMatchObject({ admissionId, edgeId, deciderId: root.nodeId })
  })

  it('keeps one parent per node and refuses cycles and subtree joins', () => {
    const first = joined()
    const y = identity()
    const power = issue(first.state, first.root, first.x.nodeId, { actions: ['child.join'], targets: [{ kind: 'node', id: first.x.nodeId }] })
    const grown = perform(power.state, first.x, join(power.state, first.x, first.x, y, { basis: power.ruleId })).state
    expect(no(send(grown, first.root, join(grown, first.root, first.root, first.x))).reason).toBe('PARENT_CONFLICT')
    const freed = perform(grown, first.root, detach(first.edgeId)).state
    expect(no(send(freed, first.root, join(freed, first.root, first.root, first.x))).reason).toBe('HAS_SUBTREE')
    expect(no(send(freed, y, join(freed, y, y, first.x))).reason).toBe('CYCLE')
  })

  it('lets a detached endpoint sign its own join with the parent consenting', () => {
    const first = joined()
    const freed = perform(first.state, first.x, detach(first.edgeId)).state
    const operation = join(freed, first.x, first.root, first.x)
    const back = perform(freed, first.x, operation).state
    expect(openEdge(back, operation.edgeId)).toMatchObject({ deciderId: first.root.nodeId })
    expect(sole(back.decisions.slice(-1)).actor).toBe(first.x.nodeId)
  })

  it('refuses a claimed key, a reused edge id, a full parent, and a missing basis', () => {
    const first = joined()
    const freed = perform(first.state, first.x, detach(first.edgeId)).state
    const claim = join(freed, first.root, first.root, first.x)
    expect(no(send(freed, first.root, { ...claim, childKey: identity().publicKey })).reason).toBe('INVALID_PROOF')
    expect(no(send(freed, first.root, { ...claim, edgeId: first.edgeId })).reason).toBe('INVALID_COMMAND')
    const base = delegated({ limits: { maxChildren: 1 } })
    const guest = identity()
    const tied = perform(base.state, base.a, join(base.state, base.a, base.a, guest, { basis: base.ruleId })).state
    expect(no(send(tied, base.a, join(tied, base.a, base.a, identity(), { basis: base.ruleId }))).reason).toBe('QUOTA_EXCEEDED')
    expect(no(send(base.state, base.a, join(base.state, base.a, base.a, identity()))).reason).toBe('DENIED')
  })
})

describe('join consent', () => {
  it('refuses a consent from the wrong endpoint, role, key, or deadline', () => {
    const root = identity()
    const x = identity()
    const base = network(root)
    const draft = join(base, root, root, x)
    const forged = { ...approve(x, base, draft), signature: approve(root, base, draft, 'child').signature }
    const cases: readonly (readonly [ApprovalProof, string])[] = [
      [approve(root, base, draft, 'child'), 'INVALID_PROOF'],
      [approve(x, base, draft, 'parent'), 'INVALID_PROOF'],
      [approve(x, base, draft, 'child', NOW), 'EXPIRED'],
      [forged, 'INVALID_PROOF'],
    ]
    for (const [consent, reason] of cases) {
      expect(no(send(base, root, { ...draft, consent })).reason, JSON.stringify(consent)).toBe(reason)
    }
    expect(no(send(base, root, { ...draft, childKey: identity().publicKey })).reason).toBe('INVALID_PROOF')
  })

  it('refuses a destroyed identity, a dead parent, an unknown parent, and a registered stranger', () => {
    const first = joined()
    const freed = perform(first.state, first.x, detach(first.edgeId)).state
    const dead = perform(freed, first.x, destroy(first.x.nodeId)).state
    expect(no(send(dead, first.root, join(dead, first.root, first.root, first.x))).reason).toBe('DENIED')
    const other = joined()
    const loose = perform(other.state, other.x, detach(other.edgeId)).state
    const gone = perform(loose, other.root, destroy(other.root.nodeId)).state
    expect(no(send(gone, other.x, join(gone, other.x, other.root, other.x))).reason).toBe('DENIED')
    const third = joined()
    const left = perform(third.state, third.x, detach(third.edgeId)).state
    expect(no(send(left, third.x, join(left, third.x, identity(), third.x))).reason).toBe('NOT_FOUND')
    const z = identity()
    const crowded = create(left, third.root, z).state
    expect(no(send(crowded, z, join(crowded, z, third.root, third.x))).reason).toBe('DENIED')
  })
})

describe('re-admission', () => {
  function withdrawn() {
    const base = delegated()
    const child = identity()
    const under = create(base.state, base.a, child, { basis: base.ruleId })
    const shut = perform(under.state, base.a, withdraw(under.admissionId)).state
    return { ...base, child, shut, edgeId: under.edgeId, old: under.admissionId }
  }

  it('opens a new admission while the closed one stays in the history', () => {
    const { a, child, shut, edgeId, old, ruleId } = withdrawn()
    const back = perform(shut, a, readmit(edgeId, ruleId)).state
    expect(findAdmission(back, old)?.closedRevision).toBe(4)
    const opened = sole(back.admissions.filter(admission => admission.closedRevision === undefined && admission.edgeId === edgeId))
    expect(opened).toMatchObject({ deciderId: a.nodeId, basis: ruleId, openedRevision: 5 })
    expect(opened.admissionId).not.toBe(old)
    expect(admissionPathOpen(back, child.nodeId)).toBe(true)
  })

  it('refuses a second open admission, a reused id, a non-parent, an ended edge, and a closed upstream path', () => {
    const base = delegated()
    const child = identity()
    const under = create(base.state, base.a, child, { basis: base.ruleId })
    const again = readmit(under.edgeId, 'root')
    expect(no(send(under.state, base.a, again)).reason).toBe('DENIED')
    const blind = perform(under.state, base.a, withdraw(under.admissionId)).state
    expect(no(send(blind, base.a, { ...again, admissionId: under.admissionId })).reason).toBe('INVALID_COMMAND')
    expect(no(send(blind, base.a, { ...again, edgeId: newEdgeId() })).reason).toBe('NOT_FOUND')
    expect(no(send(blind, base.root, again)).reason).toBe('DENIED')
    const cut = perform(blind, base.root, withdraw(base.admissionId)).state
    expect(no(send(cut, base.a, readmit(under.edgeId, base.ruleId))).reason).toBe('DENIED')
    const healed = perform(cut, base.root, readmit(sole(base.state.edges).edgeId, 'root')).state
    expect(healed.admissions.filter(admission => admission.closedRevision === undefined)).toHaveLength(1)
    const detached = joined()
    const left = perform(detached.state, detached.x, detach(detached.edgeId)).state
    expect(no(send(left, detached.root, readmit(detached.edgeId, 'root'))).reason).toBe('DENIED')
    const shut = perform(detached.state, detached.root, withdraw(detached.admissionId)).state
    const restored = perform(shut, detached.root, readmit(detached.edgeId, 'root')).state
    expect(restored.admissions.filter(admission => admission.closedRevision === undefined)).toHaveLength(1)
  })
})
