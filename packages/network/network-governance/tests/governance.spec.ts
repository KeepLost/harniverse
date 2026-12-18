import { describe, expect, it } from 'vitest'
import { applyNetworkCommand, authorize, type NetworkOperation, type RevokeOperation, type RuleBasis, type ScopeTarget } from '../src/index.ts'
import {
  LATER,
  NOW,
  birth,
  command,
  create,
  delegated,
  grant,
  host,
  identity,
  issue,
  network,
  newAdmissionId,
  newRuleId,
  no,
  perform,
  reservation,
  send,
  signed,
  sole,
  withdraw,
  type GrantInit,
  type Identity,
} from './harness.ts'

type Actor = Pick<Identity, 'nodeId'>
type State = ReturnType<typeof network>

const self = (node: Actor['nodeId']): ScopeTarget[] => [{ kind: 'node', id: node }]

describe('authorize', () => {
  const ask = (state: State, actor: Actor, targets: ScopeTarget[], action: 'child.create' | 'child.join' = 'child.create') =>
    authorize(state, { actorId: actor.nodeId, action, targets, now: NOW })

  it('reports no rule, a delegated rule, an individual rule, and a deny rule', () => {
    const root = identity()
    const a = identity()
    const bare = create(network(root), root, a).state
    expect(ask(bare, a, self(a.nodeId))).toEqual({ kind: 'none' })
    const tree = delegated()
    expect(ask(tree.state, tree.a, self(tree.a.nodeId))).toEqual({ kind: 'delegated', rules: [tree.ruleId] })
    expect(ask(tree.state, tree.a, self(tree.a.nodeId), 'child.join')).toEqual({ kind: 'delegated', rules: [tree.ruleId] })
    expect(ask(tree.state, tree.a, self(root.nodeId))).toEqual({ kind: 'none' })
    const settle = host()
    const designated: ScopeTarget[] = [{ kind: 'host', id: settle }]
    const marked = issue(tree.state, tree.root, tree.a.nodeId, { actions: ['child.create'], targets: designated, mode: 'individual' })
    const targets: ScopeTarget[] = [...self(tree.a.nodeId), ...designated]
    expect(ask(marked.state, tree.a, targets)).toEqual({ kind: 'individual', rules: [tree.ruleId, marked.ruleId], approvers: [tree.root.nodeId] })
    const blocked = issue(marked.state, tree.root, tree.a.nodeId, { actions: ['child.create'], targets: designated, effect: 'deny' }).state
    expect(ask(blocked, tree.a, targets)).toEqual({ kind: 'deny' })
  })

  it('denies an actor without an open admission path', () => {
    const tree = delegated({ subtree: true })
    const cut = perform(tree.state, tree.root, withdraw(tree.admissionId)).state
    expect(ask(cut, tree.a, self(tree.a.nodeId))).toEqual({ kind: 'deny' })
    expect(ask(cut, tree.root, self(tree.root.nodeId))).toEqual({ kind: 'none' })
    expect(ask(cut, identity(), self(tree.a.nodeId))).toEqual({ kind: 'deny' })
  })
})

describe('rule issuance', () => {
  function issuer() {
    const tree = delegated({ redelegable: true, subtree: true, limits: { maxChildren: 3 } })
    const child = identity()
    const grown = create(tree.state, tree.a, child, { basis: tree.ruleId })
    return { ...tree, child, state: grown.state }
  }
  const narrow = (child: Actor, basis: RuleBasis, init: Partial<GrantInit> = {}): NetworkOperation =>
    grant(child.nodeId, { actions: ['child.create'], targets: [{ kind: 'node', id: child.nodeId }], limits: { maxChildren: 2 }, basis, ...init })

  it('lets a holder delegate a strictly narrower rule', () => {
    const { a, child, state, ruleId } = issuer()
    const { state: next } = perform(state, a, narrow(child, ruleId))
    expect(sole(next.rules.slice(1))).toMatchObject({ issuer: a.nodeId, basis: ruleId, holder: child.nodeId })
    expect(sole(next.decisions.slice(-1)).recipients).toEqual([child.nodeId])
  })

  it('refuses every widening and every missing authority', () => {
    const { root, a, child, state, ruleId, admissionId } = issuer()
    const attempt = (from: State, operation: NetworkOperation) => no(send(from, a, operation)).reason
    expect(attempt(state, narrow(identity(), ruleId))).toBe('NOT_FOUND')
    const dead = perform(state, child, { type: 'node.destroy', nodeId: child.nodeId, reason: 'retired' }).state
    expect(attempt(dead, narrow(child, ruleId))).toBe('NOT_FOUND')
    expect(attempt(state, narrow(root, ruleId))).toBe('DENIED')
    expect(attempt(state, narrow(child, 'root'))).toBe('DENIED')
    expect(attempt(state, narrow(child, ruleId, { actions: [] }))).toBe('SCOPE_VIOLATION')
    expect(attempt(state, narrow(child, ruleId, { targets: [] }))).toBe('SCOPE_VIOLATION')
    expect(attempt(state, narrow(child, ruleId, { validUntil: NOW }))).toBe('EXPIRED')
    expect(attempt(state, narrow(child, ruleId, { ruleId }))).toBe('INVALID_COMMAND')
    expect(attempt(state, narrow(child, newRuleId()))).toBe('DENIED')
    expect(attempt(state, narrow(child, ruleId, { actions: ['rest.call'] }))).toBe('SCOPE_VIOLATION')
    expect(attempt(state, narrow(child, ruleId, { targets: [{ kind: 'node', id: root.nodeId }] }))).toBe('SCOPE_VIOLATION')
    expect(attempt(state, narrow(child, ruleId, { validUntil: LATER + 1 }))).toBe('SCOPE_VIOLATION')
    expect(attempt(state, narrow(child, ruleId, { limits: {} }))).toBe('SCOPE_VIOLATION')
    expect(attempt(state, narrow(child, ruleId, { limits: { maxChildren: 4 } }))).toBe('SCOPE_VIOLATION')
    const revoked = perform(state, root, { type: 'rule.revoke', ruleId, reason: 'withdrawn' }).state
    expect(attempt(revoked, narrow(child, ruleId))).toBe('DENIED')
    const cut = perform(state, root, withdraw(admissionId)).state
    expect(attempt(cut, narrow(child, ruleId))).toBe('DENIED')
    const rigid = delegated({ subtree: true })
    const soft = identity()
    const under = create(rigid.state, rigid.a, soft, { basis: rigid.ruleId }).state
    expect(no(send(under, rigid.a, narrow(soft, rigid.ruleId))).reason).toBe('DENIED')
  })
})

describe('rule effect over time', () => {
  it('stops creation once the rule is revoked, expired, or cut off from its issuer', () => {
    const fresh = identity()
    const tree = delegated()
    const revoked = perform(tree.state, tree.root, { type: 'rule.revoke', ruleId: tree.ruleId, reason: 'withdrawn' }).state
    expect(no(send(revoked, tree.a, birth(tree.a.nodeId, fresh, { basis: tree.ruleId }))).reason).toBe('DENIED')
    const brief = issue(tree.state, tree.root, tree.a.nodeId, { actions: ['child.create'], targets: [{ kind: 'node', id: tree.a.nodeId }], validUntil: NOW + 1 })
    const proposal = birth(tree.a.nodeId, fresh, { basis: brief.ruleId })
    const expiring = command(brief.state, tree.a, proposal)
    const late = applyNetworkCommand(brief.state, signed(tree.a, expiring, reservation(brief.state, expiring, proposal)), NOW + 1)
    expect(no(late).reason).toBe('DENIED')
    const chain = delegated({ redelegable: true, subtree: true })
    const b = identity()
    const born = create(chain.state, chain.a, b, { basis: chain.ruleId })
    const under = issue(born.state, chain.a, b.nodeId, { actions: ['child.create'], targets: [{ kind: 'node', id: b.nodeId }], basis: chain.ruleId })
    const withdrawn = perform(under.state, chain.root, { type: 'rule.revoke', ruleId: chain.ruleId, reason: 'withdrawn' }).state
    expect(no(send(withdrawn, b, birth(b.nodeId, fresh, { basis: under.ruleId }))).reason).toBe('DENIED')
    const isolated = perform(under.state, chain.root, withdraw(chain.admissionId)).state
    expect(no(send(isolated, b, birth(b.nodeId, fresh, { basis: under.ruleId }))).reason).toBe('DENIED')
  })

  it('lets only the issuer revoke a rule, once', () => {
    const tree = delegated()
    const revoke: RevokeOperation = { type: 'rule.revoke', ruleId: tree.ruleId, reason: 'withdrawn' }
    expect(no(send(tree.state, tree.a, revoke)).reason).toBe('NOT_DECIDER')
    const missing = { ...revoke, ruleId: newRuleId() }
    expect(no(send(tree.state, tree.root, missing)).reason).toBe('NOT_FOUND')
    const revoked = perform(tree.state, tree.root, revoke).state
    expect(sole(revoked.rules)).toMatchObject({ revokedAt: NOW })
    expect(no(send(revoked, tree.root, { ...revoke, reason: 'again' })).reason).toBe('DENIED')
  })
})

describe('admission refusals', () => {
  it('refuses a creation under a deny rule and a root basis used by anyone but the root', () => {
    const tree = delegated()
    const blocked = host()
    const guarded = issue(tree.state, tree.root, tree.a.nodeId, { actions: ['child.create'], targets: [{ kind: 'host', id: blocked }], effect: 'deny' }).state
    const designated = birth(tree.a.nodeId, identity(), { basis: tree.ruleId, hostAccountId: blocked })
    expect(no(send(guarded, tree.a, designated)).reason).toBe('DENIED')
    expect(no(send(guarded, tree.a, birth(tree.a.nodeId, identity(), { basis: 'root' }))).reason).toBe('DENIED')
  })
})

describe('withdrawal', () => {
  it('lets only the current decider close an open admission', () => {
    const tree = delegated()
    const b = identity()
    const born = create(tree.state, tree.a, b, { basis: tree.ruleId })
    expect(no(send(born.state, tree.root, withdraw(born.admissionId))).reason).toBe('NOT_DECIDER')
    expect(no(send(born.state, tree.a, withdraw(newAdmissionId()))).reason).toBe('NOT_FOUND')
    const shut = perform(born.state, tree.a, withdraw(born.admissionId)).state
    const last = sole(shut.decisions.slice(-1))
    expect(last).toMatchObject({ actor: tree.a.nodeId, basis: tree.ruleId, recipients: [b.nodeId, tree.a.nodeId], reason: 'audit' })
    expect(no(send(shut, tree.a, withdraw(born.admissionId))).reason).toBe('ADMISSION_CLOSED')
    const gone = perform(born.state, b, { type: 'node.destroy', nodeId: b.nodeId, reason: 'retired' }).state
    expect(no(send(gone, tree.a, withdraw(born.admissionId))).reason).toBe('ADMISSION_CLOSED')
  })

  it('revoking a delegated rule leaves its admissions open and blocks new ones', () => {
    const tree = delegated()
    const born = create(tree.state, tree.a, identity(), { basis: tree.ruleId })
    const revoked = perform(born.state, tree.root, { type: 'rule.revoke', ruleId: tree.ruleId, reason: 'withdrawn' }).state
    expect(sole(revoked.admissions.filter(admission => admission.admissionId === born.admissionId)).closedRevision).toBeUndefined()
    const next = birth(tree.a.nodeId, identity(), { basis: tree.ruleId })
    expect(no(send(revoked, tree.a, next)).reason).toBe('DENIED')
  })
})
