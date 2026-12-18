import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  CHANGE_PAGE_MAX,
  type ChangeModeOperation,
  type NetworkAction,
  type NetworkAdmissionId,
  type NetworkDecision,
  type NetworkEdgeId,
  type NetworkNodeId,
  type NetworkRuleId,
  type NetworkReadProof,
  type NetworkState,
  readRequestMessage,
  READ_PROOF_SKEW_MS,
  revisionOf,
  signMessage,
  topologyView,
  verifyReadProof,
  visibleChanges,
} from '../src/index.ts'
import { create, delegated, destroy, detach, failure, fullTree, identity, issue, join, LATER, newRuleId, NOW, perform, withdraw, type Identity } from './harness.ts'

interface Tree {
  readonly state: NetworkState
  readonly r: Identity
  readonly a: Identity
  readonly b: Identity
  readonly d: Identity
  /** The edge A → B. */
  readonly underA: NetworkEdgeId
  /** B's open admission. */
  readonly admissionOfB: NetworkAdmissionId
  /** D's own rule. */
  readonly ownRule: NetworkRuleId
  /** The delegated rule under which A created B. */
  readonly ruleId: NetworkRuleId
}

/** R → A → B beside the sibling R → D; D holds a rule of its own. Five decisions stand. */
function tree(): Tree {
  const { root, a, state: granted, ruleId } = delegated()
  const d = identity()
  const withD = create(granted, root, d)
  const own = issue(withD.state, root, d.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: d.nodeId }] })
  const b = identity()
  const underA = create(own.state, a, b, { basis: ruleId })
  return { state: underA.state, r: root, a, b, d, ownRule: own.ruleId, underA: underA.edgeId, admissionOfB: underA.admissionId, ruleId }
}

function proofOf(viewer: Identity, method: string, params: object, timestamp = NOW): NetworkReadProof {
  const nonce = randomUUID()
  const message = readRequestMessage(viewer.nodeId, method, params, timestamp, nonce)
  return { viewerId: viewer.nodeId, timestamp, nonce, signature: signMessage(viewer.privateKeyPem, message) }
}

describe('read domains', () => {
  it('shows the root the whole graph and a node only its ancestor path, its subtree, and the rules those nodes hold', () => {
    const { state, r, a, b, d, underA, ownRule } = tree()
    expect(topologyView(state, r.nodeId).nodes.map(node => node.nodeId).sort()).toEqual([r.nodeId, a.nodeId, b.nodeId, d.nodeId].sort())
    const aView = topologyView(state, a.nodeId)
    expect(aView.nodes.map(node => node.nodeId).sort()).toEqual([r.nodeId, a.nodeId, b.nodeId].sort())
    expect(aView.edges.map(edge => edge.childId).sort()).toEqual([a.nodeId, b.nodeId].sort())
    expect(aView.admissions.map(admission => admission.edgeId).sort()).toEqual([underA, state.edges[0]?.edgeId].sort())
    expect(aView.rules.map(rule => rule.holder)).toEqual([a.nodeId])
    const dView = topologyView(state, d.nodeId)
    expect(dView.nodes.map(node => node.nodeId).sort()).toEqual([r.nodeId, d.nodeId].sort())
    expect(dView.rules.map(rule => rule.ruleId)).toEqual([ownRule])
    expect(dView.admissions.some(admission => admission.edgeId === underA)).toBe(false)
  })

  it('refuses a subtree outside the viewer\'s domain and narrows a request to a subtree it may read', () => {
    const { state, r, a, b, d } = tree()
    expect(failure(() => topologyView(state, d.nodeId, { subtree: b.nodeId })).reason).toBe('DENIED')
    expect(failure(() => topologyView(state, a.nodeId, { subtree: d.nodeId })).reason).toBe('DENIED')
    expect(topologyView(state, a.nodeId, { subtree: b.nodeId }).nodes.map(node => node.nodeId)).toEqual([b.nodeId])
    expect(topologyView(state, r.nodeId, { subtree: a.nodeId }).nodes.map(node => node.nodeId).sort()).toEqual([a.nodeId, b.nodeId].sort())
    expect(failure(() => topologyView(state, a.nodeId, { atRevision: revisionOf(state) + 1 })).reason).toBe('INVALID_COMMAND')
    expect(topologyView(state, a.nodeId, { atRevision: 1 }).nodes.map(node => node.nodeId)).toEqual([r.nodeId, a.nodeId])
  })

  it('tells a withdrawn node why it was withdrawn while hiding the same decision from its sibling', () => {
    const { state, r, a, b, d, admissionOfB } = tree()
    const closed = perform(state, a, withdraw(admissionOfB)).state
    expect(closed.decisions.at(-1)?.reason).toBe('audit')
    const seen = (viewer: Identity) => visibleChanges(closed, viewer.nodeId, revisionOf(state), CHANGE_PAGE_MAX)
    expect(seen(b).decisions.map(decision => decision.reason)).toEqual(['audit'])
    expect(seen(a).decisions.map(decision => decision.reason)).toEqual(['audit'])
    expect(seen(d).decisions).toEqual([])
    expect(seen(r).decisions).toHaveLength(1)
    expect([seen(b), seen(a), seen(d), seen(r)].map(page => page.throughRevision)).toEqual([6, 6, 6, 6])
  })

  it('advances the cursor past invisible decisions and never mixes revisions inside a page', () => {
    const { state, d, r, a, admissionOfB } = tree()
    const closed = perform(state, a, withdraw(admissionOfB)).state
    const sizes: number[] = []
    const cursors: number[] = []
    let cursor = 0
    while (cursor < revisionOf(closed)) {
      const page = visibleChanges(closed, d.nodeId, cursor, 1)
      expect(page.asOfRevision).toBe(revisionOf(closed))
      sizes.push(page.decisions.length)
      cursors.push(page.throughRevision)
      cursor = page.throughRevision
    }
    expect(sizes).toEqual([1, 0, 1, 1, 0, 0])
    expect(cursors).toEqual([1, 2, 3, 4, 5, 6])
    expect(failure(() => visibleChanges(closed, r.nodeId, revisionOf(closed) + 1, 1)).reason).toBe('INVALID_COMMAND')
    expect(failure(() => visibleChanges(closed, r.nodeId, 0, 0)).reason).toBe('INVALID_COMMAND')
    expect(failure(() => visibleChanges(closed, r.nodeId, 0, CHANGE_PAGE_MAX + 1)).reason).toBe('INVALID_COMMAND')
  })

  it('shows a node every decision that touched its path, its subtree, or a rule those nodes hold', () => {
    const state = fullTree()
    const a = state.edges[0]?.childId
    const under = state.edges[1]?.childId
    if (a === undefined || under === undefined) throw new Error('the tree lost its first edges')
    // A host binding reaches the root alone and a sealed operation id its actor alone, so a node sees every other decision.
    const sharedWith = (viewer: NetworkNodeId) => state.decisions.filter(decision => decision.delta.kind !== 'host.bound'
      && (decision.delta.kind !== 'op.aborted' || decision.recipients.includes(viewer)))
    for (const viewer of [a, under]) {
      const shared = sharedWith(viewer)
      const page = visibleChanges(state, viewer, 0, CHANGE_PAGE_MAX)
      expect(page.decisions).toHaveLength(shared.length)
      const kinds = (decisions: readonly NetworkDecision[]) => new Set(decisions.map(decision => decision.delta.kind))
      expect(kinds(page.decisions)).toEqual(kinds(shared))
    }
    expect(topologyView(state, under).rules.map(rule => rule.holder)).toEqual([a, a])
    expect(topologyView(state, under).nodes.map(node => node.life)).toEqual(['live', 'live', 'live'])
    // The destroyed node left A's subtree with its edge; only the root still lists the tombstone.
    expect(topologyView(state, a).nodes.map(node => node.life)).toEqual(['live', 'live', 'live', 'live'])
    expect(topologyView(state, state.network.rootId).nodes.map(node => node.life)).toContain('destroyed')
    const statesOf = (viewer: NetworkNodeId) => topologyView(state, viewer).edges.map(edge => edge.state)
    expect(statesOf(under)).toEqual(['attached', 'attached'])
    expect(statesOf(state.network.rootId)).toContain('ended')
    expect(topologyView(state, state.network.rootId, { atRevision: 4 }).edges.map(edge => edge.state)).not.toContain('ended')
  })

  it('keeps a decision visible to a node that later owns one end of an ended edge, or that sits above a taken-over admission', () => {
    const { state, r, a, b, d, ruleId } = tree()
    let current = state
    const ruleFor = (holder: Identity, actions: readonly NetworkAction[]): NetworkRuleId => {
      const granted = issue(current, r, holder.nodeId, { actions, targets: [{ kind: 'node', id: holder.nodeId }] })
      current = granted.state
      return granted.ruleId
    }
    const toD = ruleFor(d, ['child.join'])
    const c = identity()
    const first = join(current, a, a, c, { basis: ruleId })
    current = perform(current, a, first).state
    current = perform(current, c, detach(first.edgeId)).state
    current = perform(current, d, join(current, d, d, c, { basis: toD })).state
    const ended = current.decisions.find(decision => decision.delta.kind === 'edge.ended')
    if (ended === undefined) throw new Error('no detach was committed')
    const page = (viewer: NetworkNodeId, decision: NetworkDecision): number[] =>
      visibleChanges(current, viewer, decision.revision - 1, 1).decisions.map(entry => entry.revision)
    expect(page(d.nodeId, ended)).toEqual([ended.revision])
    const toB = ruleFor(b, ['child.create'])
    const e = identity()
    const underB = create(current, b, e, { basis: toB })
    current = underB.state
    const mode: ChangeModeOperation = {
      type: 'admission.changeMode',
      basis: 'root',
      rule: {
        ruleId: newRuleId(),
        holder: d.nodeId,
        effect: 'allow',
        scope: { actions: ['child.create'], targets: [{ kind: 'node', id: e.nodeId }] },
        mode: 'individual',
        limits: {},
        validUntil: LATER,
        redelegable: false,
      },
      existing: [underB.admissionId],
      reason: 'audit',
    }
    current = perform(current, r, mode).state
    const taken = current.decisions.at(-1)
    if (taken === undefined) throw new Error('no mode change was committed')
    expect(page(a.nodeId, taken)).toEqual([taken.revision])
    current = perform(current, a, destroy(b.nodeId)).state
    const gone = current.decisions.at(-1)
    if (gone === undefined || gone.delta.kind !== 'node.destroyed') throw new Error('B was not destroyed')
    expect(page(d.nodeId, gone)).toEqual([])
    current = perform(current, d, join(current, d, d, e, { basis: toD })).state
    expect(page(d.nodeId, gone)).toEqual([gone.revision])
    expect(topologyView(current, a.nodeId, { subtree: r.nodeId }).nodes.map(node => node.nodeId)).toEqual([r.nodeId, a.nodeId])
  })

  it('binds every read to a registered live node and to the exact request', () => {
    const { state, a } = tree()
    const params = { afterRevision: 0, limit: 16 }
    expect(verifyReadProof(state, proofOf(a, 'network/changes', params), 'network/changes', params, NOW)).toBe(a.nodeId)
    expect(failure(() => verifyReadProof(state, proofOf(a, 'network/changes', params), 'network/topology', params, NOW)).reason).toBe('INVALID_PROOF')
    expect(failure(() => verifyReadProof(state, proofOf(a, 'network/changes', params), 'network/changes', { ...params, limit: 15 }, NOW)).reason).toBe('INVALID_PROOF')
    expect(failure(() => verifyReadProof(state, proofOf(a, 'network/changes', params, NOW + READ_PROOF_SKEW_MS + 1), 'network/changes', params, NOW)).reason).toBe('INVALID_PROOF')
    expect(failure(() => verifyReadProof(state, proofOf(identity(), 'network/changes', params), 'network/changes', params, NOW)).reason).toBe('INVALID_PROOF')
    expect(failure(() => verifyReadProof(state, { viewerId: a.nodeId }, 'network/changes', params, NOW)).reason).toBe('INVALID_PROOF')
  })
})
