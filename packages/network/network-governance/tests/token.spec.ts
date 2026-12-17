import { describe, expect, it } from 'vitest'
import {
  evaluateLease,
  issueLease,
  issuePermit,
  type AuthorizationInput,
  openAdmissionsOf,
  type ConsumeExpectation,
  type NetworkAdmissionId,
  type NetworkLease,
  type NetworkPermit,
  type NetworkRejection,
  type NetworkRuleId,
  type NetworkSigner,
  type NetworkState,
  PERMIT_MAX_LIFETIME_MS,
  permitMessage,
  refuseData,
  requestApprovalMessage,
  resourceDigestOf,
  revisionOf,
  signMessage,
  verifyPermit,
} from '../src/index.ts'
import { create, delegated, failure, identity, issue, LATER, NOW, perform, readmit, withdraw, type Identity } from './harness.ts'

interface Tree {
  readonly state: NetworkState
  readonly r: Identity
  readonly a: Identity
  readonly b: Identity
  /** B's open admission. */
  readonly admissionOfB: NetworkAdmissionId
  /** The rule under which A created B. */
  readonly ruleId: NetworkRuleId
}

/** R → A → B. A may call REST and publish on its own node; nothing else is allowed. */
function tree(): Tree {
  const { root, a, state: granted, ruleId } = delegated()
  const b = identity()
  const underA = create(granted, a, b, { basis: ruleId })
  const rest = issue(underA.state, root, a.nodeId, { actions: ['rest.call', 'queue.publish'], targets: [{ kind: 'node', id: a.nodeId }] })
  return { state: rest.state, r: root, a, b, admissionOfB: underA.admissionId, ruleId }
}

const signerOf = (root: Identity): NetworkSigner => ({ sign: message => signMessage(root.privateKeyPem, message) })
const restCall = (a: Identity, overrides: Partial<AuthorizationInput> = {}): AuthorizationInput => ({
  actorId: a.nodeId,
  action: 'rest.call',
  targets: [{ kind: 'node', id: a.nodeId }],
  resource: { origin: 'https://orders.example', method: 'GET', path: '/orders/1' },
  approvals: [],
  ...overrides,
})
const expectedOf = (input: AuthorizationInput, executor: Identity): ConsumeExpectation => ({
  executorId: executor.nodeId,
  actorId: input.actorId,
  action: input.action,
  resourceDigest: resourceDigestOf(input.resource),
})
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

type Issued = { readonly permit: unknown } | { readonly lease: unknown } | { readonly rejection: NetworkRejection }

/** Unwrap the permit of one issued result; throws naming anything else. */
async function permitOf(result: Issued): Promise<NetworkPermit> {
  if (!('permit' in result)) throw new Error(`expected a permit, got ${JSON.stringify(result)}`)
  return result.permit as NetworkPermit
}

/** Unwrap the lease of one issued result; throws naming anything else. */
async function leaseOf(result: Issued): Promise<NetworkLease> {
  if (!('lease' in result)) throw new Error(`expected a lease, got ${JSON.stringify(result)}`)
  return result.lease as NetworkLease
}

/** Unwrap the rejection of one issued result; throws naming anything else. */
async function rejectionOf(result: Issued): Promise<NetworkRejection> {
  if (!('rejection' in result)) throw new Error(`expected a rejection, got ${JSON.stringify(result)}`)
  return result.rejection
}

describe('one-time permits', () => {
  it('binds one permit to the actor, the executor, the exact request, and every open admission on both paths', async () => {
    const { state, r, a, b } = tree()
    const input = restCall(a)
    const permit = await permitOf(await issuePermit(state, input, b.nodeId, signerOf(r), NOW))
    expect(permit).toMatchObject({
      actorId: a.nodeId,
      executorId: b.nodeId,
      audience: state.network.networkId,
      action: 'rest.call',
      resourceDigest: resourceDigestOf(input.resource),
      pathAdmissionIds: state.admissions.map(admission => admission.admissionId),
      revision: revisionOf(state),
      expiresAt: NOW + PERMIT_MAX_LIFETIME_MS,
    })
    expect(verifyPermit(state, wire(permit), expectedOf(input, b), NOW)).toEqual(permit)
  })

  it('refuses a permit that expired, was re-bound, arrived at another executor, or is not the root\'s signature', async () => {
    const { state, r, a, b } = tree()
    const input = restCall(a)
    const permit = await permitOf(await issuePermit(state, input, b.nodeId, signerOf(r), NOW))
    expect(failure(() => verifyPermit(state, permit, expectedOf(input, b), NOW + PERMIT_MAX_LIFETIME_MS)).reason).toBe('EXPIRED')
    expect(failure(() => verifyPermit(state, permit, { ...expectedOf(input, b), resourceDigest: resourceDigestOf({ path: '/orders/2' }) }, NOW)).reason).toBe('DENIED')
    expect(failure(() => verifyPermit(state, permit, expectedOf(input, a), NOW)).reason).toBe('DENIED')
    expect(failure(() => verifyPermit(state, { ...permit, signature: 'AAAA' }, expectedOf(input, b), NOW)).reason).toBe('INVALID_PROOF')
    expect(failure(() => verifyPermit(state, { ...permit, extra: 1 }, expectedOf(input, b), NOW)).reason).toBe('INVALID_PROOF')
    expect(failure(() => verifyPermit(state, 'permit', expectedOf(input, b), NOW)).reason).toBe('INVALID_PROOF')
  })

  it('stops honoring an issued permit as soon as a path admission closes, and never revives it on re-admission', async () => {
    const { state, r, a, b, admissionOfB, ruleId } = tree()
    const input = restCall(a)
    const issued = await permitOf(await issuePermit(state, input, b.nodeId, signerOf(r), NOW))
    const closed = perform(state, a, withdraw(admissionOfB)).state
    expect(failure(() => verifyPermit(closed, issued, expectedOf(input, b), NOW + 1)).reason).toBe('DENIED')
    expect((await rejectionOf(await issuePermit(closed, input, b.nodeId, signerOf(r), NOW))).detail).toMatch(/execution node/)
    const edge = state.edges.find(candidate => candidate.childId === b.nodeId)
    if (edge === undefined) throw new Error('B has no edge')
    const reopened = perform(closed, a, readmit(edge.edgeId, ruleId)).state
    expect(failure(() => verifyPermit(reopened, issued, expectedOf(input, b), NOW + 1)).reason).toBe('DENIED')
    const fresh = await permitOf(await issuePermit(reopened, input, b.nodeId, signerOf(r), NOW))
    expect(fresh.permitId).not.toBe(issued.permitId)
    expect(fresh.pathAdmissionIds).not.toContain(admissionOfB)
    expect(fresh.pathAdmissionIds.at(-1)).not.toBe(issued.pathAdmissionIds.at(-1))
  })

  it('refuses a token from another network or against a tree that lost its root', async () => {
    const { state, r, a, b, admissionOfB } = tree()
    const input = restCall(a)
    const permit = await permitOf(await issuePermit(state, input, b.nodeId, signerOf(r), NOW))
    const foreign = { ...permit, audience: '00000000-0000-4000-8000-000000000000' as typeof permit.audience }
    const signed = { ...foreign, signature: signMessage(r.privateKeyPem, permitMessage(foreign)) }
    expect(failure(() => verifyPermit(state, signed, expectedOf(input, b), NOW)).reason).toBe('INVALID_PROOF')
    const rootless = { ...state, nodes: state.nodes.filter(node => node.nodeId !== state.network.rootId) }
    expect(failure(() => verifyPermit(rootless, permit, expectedOf(input, b), NOW)).reason).toBe('STATE_CORRUPT')
    expect(openAdmissionsOf(perform(state, a, withdraw(admissionOfB)).state, b.nodeId)).toEqual([state.admissions[0]?.admissionId])
  })

  it('denies what no rule allows, what a deny rule covers, and what an individual rule covers without its own approval', async () => {
    const { state, r, a, b } = tree()
    expect((await rejectionOf(await issuePermit(state, restCall(b), a.nodeId, signerOf(r), NOW))).reason).toBe('DENIED')
    expect((await rejectionOf(await issuePermit(state, restCall(a, { action: 'file.export' }), b.nodeId, signerOf(r), NOW))).reason).toBe('DENIED')
    const own = { actions: ['rest.call' as const], targets: [{ kind: 'node' as const, id: a.nodeId }] }
    const individual = issue(state, r, a.nodeId, { ...own, mode: 'individual' }).state
    const input = restCall(a)
    expect(await rejectionOf(await issuePermit(individual, input, b.nodeId, signerOf(r), NOW))).toMatchObject({ reason: 'APPROVAL_REQUIRED', retry: 'afterApproval' })
    const digest = resourceDigestOf(input.resource)
    const approval = (approver: Identity, expiresAt = LATER): AuthorizationInput['approvals'][number] => ({
      approverId: approver.nodeId,
      expiresAt,
      signature: signMessage(approver.privateKeyPem, requestApprovalMessage(individual.network.networkId, a.nodeId, 'rest.call', digest, expiresAt)),
    })
    expect((await rejectionOf(await issuePermit(individual, { ...input, approvals: [approval(b)] }, b.nodeId, signerOf(r), NOW))).reason).toBe('APPROVAL_REQUIRED')
    expect((await rejectionOf(await issuePermit(individual, { ...input, approvals: [approval(r, NOW)] }, b.nodeId, signerOf(r), NOW))).reason).toBe('APPROVAL_REQUIRED')
    expect((await issuePermit(individual, { ...input, approvals: [approval(r)] }, b.nodeId, signerOf(r), NOW)).kind).toBe('permit')
    const denied = issue(individual, r, a.nodeId, { ...own, effect: 'deny' }).state
    expect(refuseData(denied, input, b.nodeId, NOW)).toMatchObject({ reason: 'DENIED', retry: 'never' })
  })
})

describe('offline leases', () => {
  it('issues no lease without a configured term and none for an action that never runs offline', async () => {
    const { state, r, a, b } = tree()
    expect((await rejectionOf(await issueLease(state, restCall(a), b.nodeId, signerOf(r), NOW, 0))).detail).toMatch(/no offline lease term/)
    const fractional = await rejectionOf(await issueLease(state, restCall(a), b.nodeId, signerOf(r), NOW, 1.5))
    expect(fractional.detail).toMatch(/no offline lease term/)
    expect((await rejectionOf(await issueLease(state, restCall(b), a.nodeId, signerOf(r), NOW, 10_000))).reason).toBe('DENIED')
    expect((await rejectionOf(await issueLease(state, restCall(a, { action: 'child.create' }), b.nodeId, signerOf(r), NOW, 10_000))).detail).toMatch(/never runs offline/)
  })

  it('honors a lease offline until its deadline, a newer decision, or an untrusted clock', async () => {
    const { state, r, a, b, admissionOfB } = tree()
    const input = restCall(a)
    const lease = wire(await leaseOf(await issueLease(state, input, b.nodeId, signerOf(r), NOW, 10_000)))
    const expected = expectedOf(input, b)
    expect(lease).toMatchObject({ holder: a.nodeId, issuedAt: NOW, expiresAt: NOW + 10_000, revision: revisionOf(state) })
    expect(evaluateLease(state, lease, expected, { now: NOW + 9_999, trusted: true })).toEqual(lease)
    expect(failure(() => evaluateLease(state, lease, expected, { now: NOW + 10_000, trusted: true })).reason).toBe('EXPIRED')
    expect(failure(() => evaluateLease(state, lease, expected, { now: NOW + 5_000, trusted: false })).reason).toBe('AUTHORITY_UNAVAILABLE')
    expect(failure(() => evaluateLease(state, lease, expected, { now: NOW - 1, trusted: true })).reason).toBe('AUTHORITY_UNAVAILABLE')
    const closed = perform(state, a, withdraw(admissionOfB)).state
    expect(failure(() => evaluateLease(closed, lease, expected, { now: NOW + 5_000, trusted: true })).reason).toBe('STALE_REVISION')
  })
})
