/**
 * The enrollment sequences against the real registry: a birth reserves, commits, and activates its slot, a join places,
 * commits, and confirms it, and a refusal the root answers ends with the account free again.
 */
import {
  applyNetworkCommand,
  callerInitiation,
  decisionMessage,
  enrollBirth,
  enrollJoin,
  revisionOf,
  signMessage,
  type BirthPlan,
  type HostAccountId,
  type JoinOperation,
  type JoinPlan,
  type NetworkOpId,
  type NetworkState,
  type RootPort,
  type RuleBasis,
  type SignedDecision,
  type SlotPort,
} from '@deepseek-ai/dsh-network-governance'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BIRTH_ACCOUNT, LATER, approve, identity, newAdmissionId, newEdgeId, newOpId, newRuleId, type Identity,
} from '../../network-governance/tests/harness.ts'
import { RESERVATION_TTL_MS } from '../src/registry.ts'
import {
  account, cleanup, freeLaunch, identityOf, launchIdOf, newRig, NOW, start, tree, type Rig, type Tree,
} from './harness.ts'

afterEach(cleanup)

/** The origin a network's root serves its control channel on, as the authoring instance knows it. */
const CONTROL_ORIGIN = 'https://root.example:8443'

/**
 * An in-memory root over the pure reducer: it verifies every envelope and signs what it commits.
 * `whileDeciding` runs before each verification, so a test can move the host while the root decides.
 */
function rootOf(state: NetworkState, root: Identity, whileDeciding?: () => Promise<void>): RootPort {
  const records = new Map<NetworkOpId, SignedDecision>()
  return {
    async apply(envelope) {
      await whileDeciding?.()
      const outcome = applyNetworkCommand(state, envelope, NOW)
      if (!outcome.ok) return { ok: false, rejection: outcome.rejection }
      state = outcome.state
      const decision = state.decisions.find(record => record.opId === outcome.receipt.opId)
      if (decision === undefined) throw new Error('the committed command appended no decision')
      const record = { decision, signature: signMessage(root.privateKeyPem, decisionMessage(decision)) }
      records.set(decision.opId, record)
      return { ok: true, replayed: outcome.replayed, receipt: outcome.receipt, record }
    },
    async committed(opId) {
      return records.get(opId)
    },
  }
}

/** The slot port over the real registry, the way a client bound to one account reaches it. */
function slotOf(rig: Rig, hostAccountId: HostAccountId): SlotPort {
  return {
    reserve: request => rig.registry.reserve(request.hostAccountId, request),
    activate: (ticket, decision) => rig.registry.activate(ticket, decision),
    abort: ticket => rig.registry.abortReservation(ticket),
    prepareJoin: request => rig.registry.prepareJoin(request.placeholder.hostAccountId, {
      ...request,
      placeholder: { ...request.placeholder, since: rig.clock.now },
    }),
    confirmJoin: decision => rig.registry.confirmJoin(hostAccountId, decision),
    release: decision => rig.registry.release(hostAccountId, { decision }),
  }
}

/** The fields a birth and a join share here: read against the tree's current revision and signed by the tree's root. */
function fields(base: Tree, child: Identity, hostAccountId: HostAccountId, basis: RuleBasis = 'root') {
  return {
    networkId: base.state.network.networkId,
    rootId: base.root.nodeId,
    rootKey: base.root.publicKey,
    revision: revisionOf(base.state),
    opId: newOpId(),
    edgeId: newEdgeId(),
    admissionId: newAdmissionId(),
    parent: { nodeId: base.root.nodeId, publicKey: base.root.publicKey },
    child: { nodeId: child.nodeId, publicKey: child.publicKey },
    hostAccountId,
    canonicalHome: '/srv/agent/new',
    basis,
    approvals: [],
    freeExceptions: [],
    initiation: callerInitiation(),
    sign: (message: string) => Promise.resolve(signMessage(base.root.privateKeyPem, message)),
  }
}

/** A join plan whose tree's root signs the command and whose joining identity consents. */
function joinPlan(base: Tree, child: Identity, hostAccountId: HostAccountId, basis: RuleBasis = 'root'): JoinPlan {
  const plan = fields(base, child, hostAccountId, basis)
  const draft: JoinOperation = {
    type: 'child.join',
    edgeId: plan.edgeId,
    admissionId: plan.admissionId,
    parent: plan.parent.nodeId,
    child: plan.child.nodeId,
    childKey: plan.child.publicKey,
    hostAccountId,
    basis,
    consent: { approverId: child.nodeId, role: 'child', expiresAt: LATER, signature: '' },
    approvals: [],
    freeExceptions: [],
  }
  return { ...plan, signer: 'parent', consent: approve(child, base.state, draft, 'child'), expectedLaunches: [] }
}

/** Assert that an account holds no slot and admits a free start. */
async function expectFree(rig: Rig, hostAccountId: HostAccountId, pid: number, terminatedOpId?: NetworkOpId): Promise<void> {
  const { account: record } = await rig.registry.view(hostAccountId)
  const { terminated, ...rest } = record
  expect(rest).toEqual({ hostAccountId, requiredGovernance: false, exceptions: [] })
  expect(terminated?.opId).toBe(terminatedOpId)
  rig.live.add(pid)
  await expect(rig.registry.admitStart(hostAccountId, start('/home/agent/free', pid))).resolves.toEqual({ kind: 'free', launchId: launchIdOf(pid) })
}

describe('a birth enrolled against the real registry', () => {
  it('ends with the slot activated and the account governed by the born identity', async () => {
    const rig = newRig()
    const base = tree()
    const child = identity()
    const plan: BirthPlan = { ...fields(base, child, BIRTH_ACCOUNT), parentDeath: 'survive' }
    const result = await enrollBirth(rootOf(base.state, base.root), slotOf(rig, BIRTH_ACCOUNT), plan)
    expect(result).toMatchObject({ kind: 'born' })
    const { account: record, reservations } = await rig.registry.view(BIRTH_ACCOUNT)
    expect(reservations).toMatchObject([{ state: 'activated' }])
    expect(record).toMatchObject({
      requiredGovernance: true,
      placeholder: {
        hostAccountId: BIRTH_ACCOUNT,
        networkId: plan.networkId,
        rootId: base.root.nodeId,
        instanceId: child.nodeId,
        identityKey: child.publicKey,
        canonicalHome: '/srv/agent/new',
        parentId: base.root.nodeId,
        parentKey: base.root.publicKey,
        rootKey: base.root.publicKey,
      },
    })
    expect(record.join).toBeUndefined()
    // Governed: the born identity boots managed, and no other start is admitted without a ticket.
    rig.live.add(71)
    const pinned = start('/srv/agent/new', 71, { identity: identityOf(child) })
    await expect(rig.registry.admitStart(BIRTH_ACCOUNT, pinned)).resolves.toMatchObject({ kind: 'managed' })
    rig.live.add(72)
    await expect(rig.registry.admitStart(BIRTH_ACCOUNT, start('/home/agent/other', 72))).rejects.toMatchObject({ rejection: { reason: 'FREE_INSTANCE_CONFLICT' } })
  })

  it('ends with the slot carrying the root\'s control origin and the decision that activated it', async () => {
    const rig = newRig()
    const base = tree()
    const child = identity()
    const plan: BirthPlan = { ...fields(base, child, BIRTH_ACCOUNT), parentDeath: 'survive', controlOrigin: CONTROL_ORIGIN }
    const result = await enrollBirth(rootOf(base.state, base.root), slotOf(rig, BIRTH_ACCOUNT), plan)
    if (result.kind !== 'born') throw new Error(`expected the birth to be born, got ${result.kind}`)
    const { account: record } = await rig.registry.view(BIRTH_ACCOUNT)
    // The credential is the record the sequence handed the host: the root-signed decision that committed the birth.
    expect(record).toMatchObject({ placeholder: { controlOrigin: CONTROL_ORIGIN, admission: result.record } })
  })

  it('ends with the account free again once the root refuses the birth', async () => {
    const rig = newRig()
    const base = tree()
    // A basis no rule answers for: the root refuses the birth.
    const plan: BirthPlan = { ...fields(base, identity(), BIRTH_ACCOUNT, newRuleId()), parentDeath: 'cascade' }
    const result = await enrollBirth(rootOf(base.state, base.root), slotOf(rig, BIRTH_ACCOUNT), plan)
    expect(result).toMatchObject({ kind: 'refused', rejection: { reason: 'DENIED' }, sealed: true })
    const { reservations } = await rig.registry.view(BIRTH_ACCOUNT)
    expect(reservations).toMatchObject([{ state: 'aborted' }])
    await expectFree(rig, BIRTH_ACCOUNT, 73)
  })

  it('answers a committed birth whose activation the registry refuses', async () => {
    const rig = newRig()
    const base = tree()
    const plan: BirthPlan = { ...fields(base, identity(), BIRTH_ACCOUNT), parentDeath: 'survive' }
    // The reservation lapsed while the root decided, so a free instance started under the account.
    const root = rootOf(base.state, base.root, async () => {
      rig.clock.now += RESERVATION_TTL_MS
      await freeLaunch(rig, BIRTH_ACCOUNT, identity(), '/home/agent/late', 74)
    })
    const result = await enrollBirth(root, slotOf(rig, BIRTH_ACCOUNT), plan)
    expect(result).toMatchObject({ kind: 'committed', refusal: { reason: 'FREE_INSTANCE_CONFLICT' } })
    const { account: record, reservations } = await rig.registry.view(BIRTH_ACCOUNT)
    expect(record.requiredGovernance).toBe(false)
    expect(record).not.toHaveProperty('placeholder')
    expect(reservations).toMatchObject([{ state: 'pending' }])
  })
})

describe('a join enrolled against the real registry', () => {
  it('ends with the slot confirmed and the account governed by the joined identity', async () => {
    const rig = newRig()
    const base = tree()
    const child = identity()
    const target = account(7)
    const plan = joinPlan(base, child, target)
    const result = await enrollJoin(rootOf(base.state, base.root), slotOf(rig, target), plan)
    expect(result).toMatchObject({ kind: 'joined' })
    const { account: record } = await rig.registry.view(target)
    expect(record).toMatchObject({
      requiredGovernance: true,
      placeholder: { hostAccountId: target, instanceId: child.nodeId, identityKey: child.publicKey, parentId: base.root.nodeId },
      join: { opId: plan.opId, confirmed: true },
    })
    rig.live.add(75)
    const pinned = start('/srv/agent/new', 75, { identity: identityOf(child) })
    await expect(rig.registry.admitStart(target, pinned)).resolves.toMatchObject({ kind: 'managed' })
  })

  it('ends with the slot carrying the root\'s control origin and the decision that confirmed it', async () => {
    const rig = newRig()
    const base = tree()
    const child = identity()
    const target = account(7)
    const plan: JoinPlan = { ...joinPlan(base, child, target), controlOrigin: CONTROL_ORIGIN }
    const result = await enrollJoin(rootOf(base.state, base.root), slotOf(rig, target), plan)
    if (result.kind !== 'joined') throw new Error(`expected the join to be joined, got ${result.kind}`)
    const { account: record } = await rig.registry.view(target)
    // The credential is the record the sequence handed the host: the root-signed decision that committed the join.
    expect(record).toMatchObject({
      placeholder: { controlOrigin: CONTROL_ORIGIN, admission: result.record }, join: { opId: plan.opId, confirmed: true },
    })
  })

  it('ends with the account free again once the root refuses the join', async () => {
    const rig = newRig()
    const base = tree()
    const target = account(7)
    // A basis no rule answers for: the root refuses the join.
    const plan = joinPlan(base, identity(), target, newRuleId())
    const result = await enrollJoin(rootOf(base.state, base.root), slotOf(rig, target), plan)
    expect(result).toMatchObject({ kind: 'refused', rejection: { reason: 'DENIED' }, released: true })
    await expectFree(rig, target, 76, plan.opId)
  })

  it('ends with the account free again on a stale revision too', async () => {
    const rig = newRig()
    const base = tree()
    const target = account(7)
    // The tree stands at revision zero, so a command expecting revision one is stale.
    const plan: JoinPlan = { ...joinPlan(base, identity(), target), revision: 1 }
    const result = await enrollJoin(rootOf(base.state, base.root), slotOf(rig, target), plan)
    expect(result).toEqual({ kind: 'stale', observedRevision: 0 })
    await expectFree(rig, target, 77, plan.opId)
  })
})
