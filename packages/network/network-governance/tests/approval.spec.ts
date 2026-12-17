import { describe, expect, it } from 'vitest'
import {
  authorize,
  type ChangeModeOperation,
  type NetworkAdmissionId,
  type RuleBasis,
  type ScopeTarget,
} from '../src/index.ts'
import {
  LATER,
  NOW,
  approve,
  birth,
  create,
  deciderOf,
  delegated,
  host,
  identity,
  issue,
  network,
  newAdmissionId,
  newRuleId,
  no,
  perform,
  readmit,
  send,
  sole,
  withdraw,
  type Identity,
} from './harness.ts'

type Actor = Pick<Identity, 'nodeId'>

interface ModeInit {
  readonly effect?: 'allow' | 'deny'
  readonly basis?: RuleBasis
  readonly mode?: 'delegated' | 'individual'
}

function mode(holder: Actor['nodeId'], targets: ScopeTarget[], existing: readonly NetworkAdmissionId[], init: ModeInit = {}): ChangeModeOperation {
  return {
    type: 'admission.changeMode',
    basis: init.basis ?? 'root',
    rule: {
      ruleId: newRuleId(),
      holder,
      effect: init.effect ?? 'allow',
      scope: { actions: ['child.create'], targets },
      mode: init.mode ?? 'individual',
      limits: {},
      validUntil: LATER,
      redelegable: false,
    },
    existing,
    reason: 'tighten',
  }
}

describe('mode change', () => {
  function pair() {
    const tree = delegated({ subtree: true, redelegable: true })
    const b = identity()
    const d = identity()
    const withB = create(tree.state, tree.a, b, { basis: tree.ruleId })
    const withD = create(withB.state, tree.a, d, { basis: tree.ruleId })
    return { ...tree, b, d, state: withD.state, bAdmission: withB.admissionId, dAdmission: withD.admissionId }
  }

  it('changes only the future with an empty list, and only the listed admissions otherwise', () => {
    const t = pair()
    expect(no(send(t.state, t.root, withdraw(t.bAdmission))).reason).toBe('NOT_DECIDER')
    const wide: ScopeTarget[] = [{ kind: 'subtree', id: t.a.nodeId }]
    const future = perform(t.state, t.root, mode(t.a.nodeId, wide, [])).state
    expect([deciderOf(future, t.bAdmission), deciderOf(future, t.dAdmission)]).toEqual([t.a.nodeId, t.a.nodeId])
    const before = future.decisions.length
    const scope: ScopeTarget[] = [{ kind: 'node', id: t.b.nodeId }]
    const listed = perform(future, t.root, mode(t.a.nodeId, scope, [t.bAdmission])).state
    expect([deciderOf(listed, t.bAdmission), deciderOf(listed, t.dAdmission)]).toEqual([t.root.nodeId, t.a.nodeId])
    const changed = sole(listed.admissions.filter(admission => admission.admissionId === t.bAdmission))
    expect(changed.approvers).toEqual([t.root.nodeId])
    expect(sole(listed.decisions.slice(before))).toMatchObject({ operation: 'admission.changeMode', reason: 'tighten' })
    const shut = perform(listed, t.root, withdraw(t.bAdmission)).state
    expect(shut.decisions.slice(before).map(decision => decision.operation)).toEqual(['admission.changeMode', 'admission.withdraw'])
    expect(no(send(shut, t.root, withdraw(t.dAdmission))).reason).toBe('NOT_DECIDER')
  })

  it('rejects the whole change when a listed admission is closed, unknown, or outside the scope', () => {
    const t = pair()
    const scope: ScopeTarget[] = [{ kind: 'node', id: t.b.nodeId }]
    expect(no(send(t.state, t.root, mode(t.a.nodeId, scope, [t.dAdmission]))).reason).toBe('SCOPE_VIOLATION')
    expect(no(send(t.state, t.root, mode(t.a.nodeId, scope, [newAdmissionId()]))).reason).toBe('NOT_FOUND')
    const closed = perform(t.state, t.a, withdraw(t.bAdmission)).state
    expect(no(send(closed, t.root, mode(t.a.nodeId, scope, [t.bAdmission]))).reason).toBe('ADMISSION_CLOSED')
    expect(no(send(t.state, t.root, mode(t.a.nodeId, scope, [], { effect: 'deny' }))).reason).toBe('INVALID_COMMAND')
    expect(no(send(t.state, t.a, mode(t.a.nodeId, [{ kind: 'subtree', id: t.a.nodeId }], []))).reason).toBe('DENIED')
    const own = perform(t.state, t.a, mode(t.b.nodeId, scope, [], { basis: t.ruleId, mode: 'delegated' })).state
    expect(sole(own.rules.slice(1))).toMatchObject({ issuer: t.a.nodeId, basis: t.ruleId, mode: 'delegated' })
    const taken = perform(t.state, t.root, mode(t.b.nodeId, scope, [t.bAdmission])).state
    expect(sole(taken.admissions.filter(admission => admission.admissionId === t.bAdmission)).approvers).toEqual([t.root.nodeId])
  })
})

describe('individual approval', () => {
  function zone() {
    const root = identity()
    const a = identity()
    const born = create(network(root), root, a)
    const settle = host()
    const spare = host()
    const granted = issue(born.state, root, a.nodeId, {
      actions: ['child.create'],
      targets: [{ kind: 'subtree', id: a.nodeId }, { kind: 'host', id: settle }, { kind: 'host', id: spare }],
      redelegable: true,
    })
    const designated: ScopeTarget[] = [{ kind: 'host', id: settle }, { kind: 'host', id: spare }]
    const marked = issue(granted.state, root, a.nodeId, { actions: ['child.create'], targets: designated, mode: 'individual' })
    return { root, a, state: marked.state, ruleId: granted.ruleId, settle, spare }
  }
  const settlement = (a: Actor, basis: RuleBasis, hostId: ReturnType<typeof host>) =>
    birth(a.nodeId, identity(), { basis, hostAccountId: hostId })

  it('lets the delegated rule carry an ordinary host and asks for approval on the designated one', () => {
    const z = zone()
    const plain = perform(z.state, z.a, birth(z.a.nodeId, identity(), { basis: z.ruleId })).state
    expect(sole(plain.admissions.slice(1))).toMatchObject({ deciderId: z.a.nodeId, approvers: [] })
    const casual = birth(z.a.nodeId, identity(), { basis: z.ruleId })
    expect(no(send(z.state, z.a, { ...casual, approvals: [approve(z.root, z.state, casual)] })).reason).toBe('INVALID_PROOF')
    const op = settlement(z.a, z.ruleId, z.settle)
    expect(no(send(z.state, z.a, op))).toMatchObject({ reason: 'APPROVAL_REQUIRED', retry: 'afterApproval' })
    const approval = approve(z.root, z.state, op)
    const done = perform(z.state, z.a, { ...op, approvals: [approval] }).state
    expect(sole(done.admissions.slice(1))).toMatchObject({ deciderId: z.root.nodeId, approvers: [z.root.nodeId] })
    const last = sole(done.decisions.slice(-1))
    expect(last).toMatchObject({ basis: z.ruleId, consumedApprovals: [approval.signature] })
    expect(sole(done.edges.slice(1)).evidence).toMatchObject({ kind: 'birth', signatures: [approval.signature] })
    expect(no(send(done, z.a, withdraw(op.admissionId))).reason).toBe('NOT_DECIDER')
    const shut = perform(done, z.root, withdraw(op.admissionId)).state
    expect(sole(shut.admissions.filter(admission => admission.admissionId === op.admissionId)).closedRevision).toBeDefined()
  })

  it('binds an approval to its exact proposal and audience', () => {
    const z = zone()
    const op = settlement(z.a, z.ruleId, z.settle)
    const approval = approve(z.root, z.state, op)
    expect(no(send(z.state, z.a, { ...settlement(z.a, z.ruleId, z.spare), approvals: [approval] })).reason).toBe('INVALID_PROOF')
    expect(no(send(z.state, z.a, { ...op, parentDeath: 'cascade', approvals: [approval] })).reason).toBe('INVALID_PROOF')
    const abroad = send(z.state, z.a, { ...op, approvals: [approval] }, { audience: network(identity()).network.networkId })
    expect(no(abroad).reason).toBe('INVALID_PROOF')
    const done = perform(z.state, z.a, { ...op, approvals: [approval] }).state
    const shut = perform(done, z.root, withdraw(op.admissionId)).state
    const again = readmit(sole(done.edges.slice(1)).edgeId, z.ruleId)
    expect(no(send(shut, z.a, { ...again, approvals: [approval] })).reason).toBe('INVALID_PROOF')
    const fresh = approve(z.root, shut, again)
    const back = perform(shut, z.a, { ...again, approvals: [fresh] }).state
    expect(sole(back.admissions.slice(-1))).toMatchObject({ deciderId: z.root.nodeId, openedRevision: shut.decisions.length + 1 })
    expect(sole(back.decisions.slice(-1)).consumedApprovals).toEqual([fresh.signature])
  })

  it('refuses stray approvals and requires every designated approver', () => {
    const z = zone()
    const stranger = identity()
    const grown = perform(z.state, z.a, birth(z.a.nodeId, stranger, { basis: z.ruleId })).state
    const op = settlement(z.a, z.ruleId, z.settle)
    const good = approve(z.root, grown, op)
    expect(no(send(grown, z.a, { ...op, approvals: [good, approve(stranger, grown, op)] })).reason).toBe('INVALID_PROOF')
    expect(no(send(grown, z.a, { ...op, approvals: [good, approve(z.root, grown, op)] })).reason).toBe('INVALID_PROOF')
    expect(no(send(grown, z.a, { ...op, approvals: [approve(z.root, grown, op, 'parent')] })).reason).toBe('INVALID_PROOF')
    expect(no(send(grown, z.a, { ...op, approvals: [approve(z.root, grown, op, 'approver', NOW)] })).reason).toBe('EXPIRED')
    const own = issue(grown, z.a, z.a.nodeId, { actions: ['child.create'], targets: [{ kind: 'host', id: z.settle }], mode: 'individual', basis: z.ruleId })
    const targets: ScopeTarget[] = [{ kind: 'node', id: z.a.nodeId }, { kind: 'host', id: z.settle }]
    const verdict = authorize(own.state, { actorId: z.a.nodeId, action: 'child.create', targets, now: NOW })
    expect(verdict).toMatchObject({ kind: 'individual', approvers: [z.root.nodeId, z.a.nodeId] })
    const both = settlement(z.a, z.ruleId, z.settle)
    expect(no(send(own.state, z.a, { ...both, approvals: [approve(z.root, own.state, both)] })).reason).toBe('APPROVAL_REQUIRED')
    const proofs = [approve(z.a, own.state, both), approve(z.root, own.state, both)]
    const done = perform(own.state, z.a, { ...both, approvals: proofs }).state
    expect(sole(done.admissions.slice(-1))).toMatchObject({ deciderId: z.root.nodeId, approvers: [z.root.nodeId, z.a.nodeId] })
    expect(no(send(done, z.a, withdraw(both.admissionId))).reason).toBe('NOT_DECIDER')
  })

  it('lets only the current decider or one of its ancestors take an admission over', () => {
    const z = zone()
    const op = settlement(z.a, z.ruleId, z.settle)
    const done = perform(z.state, z.a, { ...op, approvals: [approve(z.root, z.state, op)] }).state
    const scope: ScopeTarget[] = [{ kind: 'node', id: op.child }]
    expect(no(send(done, z.a, mode(z.a.nodeId, scope, [op.admissionId], { basis: z.ruleId }))).reason).toBe('DENIED')
    const taken = perform(done, z.root, mode(z.a.nodeId, scope, [op.admissionId])).state
    expect(sole(taken.admissions.filter(admission => admission.admissionId === op.admissionId)).approvers).toEqual([z.root.nodeId])
  })
})
