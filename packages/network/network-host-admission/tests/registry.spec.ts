/**
 * The host registry through its public transactions: starts, joins, reservations, confirmations, releases, slot moves,
 * a destroyed root's disposal list, and the revision memory.
 */
import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createNetwork,
  decisionMessage,
  freeStartMessage,
  reservationMessage,
  resourceDigestOf,
  signMessage,
  verifyReservation,
  type DecisionDelta,
  type HostAccountId,
  type NetworkDecision,
  type NetworkEdgeId,
  type NetworkId,
  type NetworkOperation,
  type NetworkOpId,
  type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { BIRTH_ACCOUNT, command, destroy, detach, identity, join, newOpId, type Identity } from '../../network-governance/tests/harness.ts'
import {
  account, birthOf, cleanup, commit, commitBirth, cut, freeLaunch, freeStart, govern, identityOf, launchIdOf, network, newRig, NOW,
  reopened, reservedBirth, slotFor, start, tree, type Cut, type Rig,
} from './harness.ts'
import { HostRefused, HostRegistry, RESERVATION_TTL_MS } from '../src/registry.ts'
import type { HostState, RebindRequest } from '../src/types.ts'

/** The origin a network's root serves its control channel on, as the instance placing a slot knows it. */
const CONTROL_ORIGIN = 'https://root.example:8443'

/** Every spelling but a bare `http` or `https` origin. */
const NOT_ORIGINS: readonly unknown[] = [
  '', 'root.example', 'ftp://root.example', 'https://user:secret@root.example', 'https://root.example/control',
  'https://root.example/?since=1', 'https://root.example/#top', 7, null, {},
]

afterEach(cleanup)

/** The typed refusal a transaction raised. */
async function refusalOf(body: () => Promise<unknown>): Promise<{ reason: string; detail: string }> {
  try {
    await body()
  } catch (error) {
    if (error instanceof HostRefused) return error.rejection
    throw error
  }
  throw new Error('expected the host to refuse')
}

/** Assert that a transaction refuses with a reason and a detail text; throws naming any other outcome. */
async function expectRefusal(reason: string, detail: RegExp, body: () => Promise<unknown>): Promise<void> {
  const refusal = await refusalOf(body)
  expect(refusal.reason).toBe(reason)
  expect(refusal.detail).toMatch(detail)
}

/** A record the root never committed but did sign: the decision with fields replaced, signed again by the root. */
function resignedBy(root: Identity, decision: NetworkDecision, changed: Partial<NetworkDecision>): SignedDecision {
  const edited = { ...decision, ...changed }
  return { decision: edited, signature: signMessage(root.privateKeyPem, decisionMessage(edited)) }
}

/** The delta of a decision that opened an admission. */
function openedDelta(decision: SignedDecision): Extract<DecisionDelta, { readonly kind: 'admission.opened' }> {
  const { delta } = decision.decision
  if (delta.kind !== 'admission.opened') throw new Error('expected a decision that opened an admission')
  return delta
}

/** An account whose slot is placed and waits on a join the root has not committed. */
async function placed() {
  const rig = newRig()
  const root = identity()
  const child = identity()
  const placeholder = slotFor(child, root, root, '/srv/agent/managed', network(), account(7))
  const opId = await govern(rig, placeholder)
  return { rig, root, parent: root, child, placeholder, opId }
}

/** An account placed for a join its tree's root may commit, seal, or end. */
async function joining() {
  const rig = newRig()
  const base = tree()
  const child = identity()
  const placeholder = slotFor(child, base.root, base.root, '/srv/agent/managed', base.state.network.networkId, account(7))
  const opId = await govern(rig, placeholder)
  const value = command(base.state, base.root, join(base.state, base.root, base.root, child), { opId })
  return { rig, root: base.root, state: base.state, placeholder, opId, value }
}

describe('a free account', () => {
  it('records every launch and forgets the ones whose process is gone', async () => {
    const rig = newRig()
    const home = '/home/agent/a'
    rig.live.add(11)
    rig.live.add(12)
    expect(await rig.registry.admitStart(account(7), start(home, 11, { identity: identityOf(identity()) }))).toEqual({ kind: 'free', launchId: launchIdOf(11) })
    await rig.registry.admitStart(account(7), start('/home/agent/b', 12))
    expect((await rig.registry.running(account(7))).map(launch => launch.canonicalHome).sort()).toEqual(['/home/agent/a', '/home/agent/b'])
    rig.live.delete(11)
    expect((await rig.registry.running(account(7))).map(launch => launch.canonicalHome)).toEqual(['/home/agent/b'])
    expect((await rig.registry.view(account(7))).launches).toHaveLength(1)
    expect((await rig.registry.view(account(8))).account).toEqual({ hostAccountId: account(8), requiredGovernance: false, exceptions: [] })
  })

  it('is durably remembered: a registry over the same state file sees the same launches', async () => {
    const rig = newRig()
    rig.live.add(21)
    await rig.registry.admitStart(account(7), start('/home/agent/a', 21))
    const after = reopened(rig)
    expect((await after.running(account(7))).map(launch => launch.launchId)).toEqual([launchIdOf(21)])
  })

  it('cannot be placed under governance where no execution domain can be confined', async () => {
    const rig = newRig({ confined: false })
    const child = identity()
    const request = { placeholder: slotFor(child, identity(), identity(), '/home/agent/a', network(), account(7)), expectedLaunches: [], freeExceptions: [], opId: newOpId() }
    expect(await refusalOf(() => rig.registry.prepareJoin(account(7), request))).toMatchObject({ reason: 'HOST_NOT_ENFORCED' })
    expect((await rig.registry.view(account(7))).account.requiredGovernance).toBe(false)
  })
})

describe('a governed account', () => {
  it('admits its pinned identity, confined, and nobody else under any other home', async () => {
    const { rig, child, placeholder } = await placed()
    rig.live.add(31)
    const managed = await rig.registry.admitStart(account(7), start('/srv/agent/managed', 31, { identity: identityOf(child) }))
    expect(managed).toEqual({ kind: 'managed', placeholder, executionDomain: { kind: 'landlock', readOnly: ['/usr', '/lib'], readWrite: ['/srv/agent/managed', '/dev/null'] } })
    rig.live.add(34)
    const withOrigin = start('/srv/agent/managed', 34, { identity: identityOf(child), process: { node: '/opt/node/bin/node', anchor: '/opt/install/package.json', directory: '/srv/work' } })
    expect(await rig.registry.admitStart(account(7), withOrigin)).toEqual({
      kind: 'managed', placeholder, executionDomain: { kind: 'landlock', readOnly: ['/usr', '/lib', '/opt/node/bin', '/opt/install/package.json'], readWrite: ['/srv/agent/managed', '/srv/work', '/dev/null'] },
    })
    expect(await refusalOf(() => rig.registry.admitStart(account(7), start('/srv/agent/managed', 32, { identity: identityOf(identity()) })))).toMatchObject({ reason: 'IDENTITY_MISMATCH' })
    expect(await refusalOf(() => rig.registry.admitStart(account(7), start('/srv/agent/managed', 32)))).toMatchObject({ reason: 'IDENTITY_MISMATCH' })
    expect(await refusalOf(() => rig.registry.admitStart(account(7), start('/srv/agent/other', 33)))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    expect((await rig.registry.view(account(7))).account).toMatchObject({ placeholder, requiredGovernance: true })
  })

  it('admits one more free process per ticket the parent signs over a fresh challenge, exactly once', async () => {
    const { rig, parent } = await placed()
    const { challenge } = await rig.registry.challenge(account(7))
    const body = { ticketId: randomUUID(), challenge, hostAccountId: account(7), canonicalHome: '/home/agent/free', instanceId: identity().nodeId }
    const ticket = freeStart(parent, body)
    rig.live.add(41)
    const exception = await rig.registry.admitStart(account(7), start('/home/agent/free', 41, { identity: { instanceId: body.instanceId, identityKey: identity().publicKey }, freeStart: ticket }))
    expect(exception).toMatchObject({ kind: 'exception', launchId: launchIdOf(41) })
    rig.live.add(42)
    expect(await refusalOf(() => rig.registry.admitStart(account(7), start('/home/agent/free', 42, { identity: { instanceId: body.instanceId, identityKey: 'k' }, freeStart: ticket })))).toMatchObject({ reason: 'DENIED' })
    expect(await refusalOf(() => rig.registry.admitStart(account(7), start('/home/agent/free', 43, { identity: { instanceId: body.instanceId, identityKey: 'k' }, freeStart: { ...ticket as object, expiresAt: 1 } })))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    expect(await refusalOf(() => rig.registry.admitStart(account(7), start('/home/agent/free', 44, { freeStart: { ...ticket as object, canonicalHome: '/home/agent/elsewhere' } })))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    const other = await rig.registry.challenge(account(7))
    rig.clock.now += 61_000
    const stale = freeStart(parent, { ...body, ticketId: randomUUID(), challenge: other.challenge })
    expect(await refusalOf(() => rig.registry.admitStart(account(7), start('/home/agent/free', 45, { identity: { instanceId: body.instanceId, identityKey: identity().publicKey }, freeStart: stale })))).toMatchObject({ reason: 'EXPIRED' })
    rig.clock.now = NOW
    const fresh = freeStart(parent, { ...body, ticketId: randomUUID(), challenge: other.challenge, instanceId: identity().nodeId })
    rig.live.add(46)
    expect(await refusalOf(() => rig.registry.admitStart(account(7), start('/home/agent/free', 46, { identity: { instanceId: body.instanceId, identityKey: identity().publicKey }, freeStart: fresh })))).toMatchObject({ reason: 'DENIED' })
    expect(await refusalOf(() => rig.registry.challenge(account(8)))).toMatchObject({ reason: 'NOT_PLACEHELD' })
  })

  it('is placed only when every live free instance is among the approved exceptions and the running set did not change', async () => {
    const rig = newRig()
    const root = identity()
    const child = identity()
    const placeholder = slotFor(child, root, root, '/srv/agent/managed', network(), account(7))
    const kept = identity()
    const standing = await freeLaunch(rig, account(7), kept, '/home/agent/kept', 51)
    const request = { placeholder, expectedLaunches: [standing.launchId], freeExceptions: [standing], opId: newOpId() }
    expect(await refusalOf(() => rig.registry.prepareJoin(account(7), { ...request, freeExceptions: [] }))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    expect(await refusalOf(() => rig.registry.prepareJoin(account(7), { ...request, expectedLaunches: [] }))).toMatchObject({ reason: 'HOST_STATE_CHANGED' })
    expect(await refusalOf(() => rig.registry.prepareJoin(account(7), { ...request, freeExceptions: [{ ...standing, identityKey: 'another-key' }] }))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    expect(await refusalOf(() => rig.registry.prepareJoin(account(7), { ...request, freeExceptions: [{ ...standing, launchId: 'another-launch' }] }))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    expect(await rig.registry.prepareJoin(account(7), request)).toEqual(placeholder)
    const viewed = (await rig.registry.view(account(7))).account
    expect(viewed).toMatchObject({ placeholder, exceptions: [kept.nodeId], join: { opId: request.opId, confirmed: false } })
    expect(await refusalOf(() => rig.registry.prepareJoin(account(7), request))).toMatchObject({ reason: 'ALREADY_PLACEHELD' })
  })

  it('refuses a start while the account is marked governed but holds no slot', async () => {
    const rig = newRig()
    const marked = { hostAccountId: account(7), requiredGovernance: true, exceptions: [] }
    await rig.store.save({ ...rig.store.load(), accounts: { [account(7)]: marked } })
    const broken = reopened(rig)
    expect(await refusalOf(() => broken.admitStart(account(7), start('/home/agent/a', 61)))).toMatchObject({ reason: 'HOST_STATE_CHANGED' })
  })

  it('releases its slot only to a root-signed decision that ends the relation, clears the join it waited on, and goes free again', async () => {
    const { rig, root, child, placeholder, opId } = await placed()
    const ended: NetworkDecision = {
      networkId: placeholder.networkId,
      revision: 1,
      committedAt: NOW,
      initiation: { entry: 'caller' },
      opId: brandString<NetworkOpId>(randomUUID()),
      commandDigest: 'AAAA',
      actor: placeholder.parentId,
      operation: 'edge.detach',
      subject: 'edge',
      basis: 'root',
      affectedIds: [],
      recipients: [],
      consumedApprovals: [],
      delta: {
        kind: 'edge.ended',
        edge: {
          edgeId: brandString<NetworkEdgeId>(randomUUID()), parentId: placeholder.parentId, childId: child.nodeId, kind: 'joined', parentDeath: 'detach',
          evidence: { kind: 'consent', revision: 1, signatures: [] }, state: 'ended',
        },
        admissions: [],
      },
    }
    const signature = signMessage(root.privateKeyPem, decisionMessage(ended))
    expect((await rig.registry.view(account(7))).account.join).toEqual({ opId, confirmed: false })
    expect(await refusalOf(() => rig.registry.release(account(7), { decision: { decision: ended, signature: 'AAAA' } }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await refusalOf(() => rig.registry.release(account(7), { decision: { decision: 'not a decision' as unknown as NetworkDecision, signature } }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await rig.registry.release(account(8), { decision: { decision: ended, signature } })).toEqual({ released: false })
    expect(await rig.registry.release(account(7), { decision: { decision: ended, signature } })).toEqual({ released: true })
    expect((await rig.registry.view(account(7))).account).toEqual({
      hostAccountId: account(7), requiredGovernance: false, exceptions: [],
      terminated: { opId: ended.opId, decision: { decision: ended, signature } },
    })
    rig.live.add(71)
    expect(await rig.registry.admitStart(account(7), start('/srv/agent/managed', 71))).toEqual({ kind: 'free', launchId: launchIdOf(71) })
  })
})

describe('birth reservations', () => {
  it('hold the slot for one exact command, answer an identical repeat with the same ticket, abort idempotently, and activate once against the root\'s birth', async () => {
    const rig = newRig()
    const birth = await reservedBirth(rig, BIRTH_ACCOUNT)
    const { request, ticket } = birth
    expect(verifyReservation(rig.deps.hostKey, ticket)).toEqual(ticket.reservation)
    const { freeExceptions, ...bound } = request
    expect(ticket.reservation).toMatchObject({ ...bound, hostAccountId: BIRTH_ACCOUNT })
    expect(typeof ticket.reservation.hostGeneration).toBe('string')
    expect(typeof ticket.reservation.runningSetDigest).toBe('string')
    expect((await rig.registry.view(BIRTH_ACCOUNT)).reservations[0]?.exceptions).toEqual(freeExceptions)
    expect((await rig.registry.reserve(BIRTH_ACCOUNT, request)).reservation).toEqual(ticket.reservation)
    expect(await refusalOf(() => rig.registry.reserve(BIRTH_ACCOUNT, { ...request, commandDigest: 'BBBB' }))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    rig.live.add(81)
    expect(await refusalOf(() => rig.registry.admitStart(BIRTH_ACCOUNT, start('/home/agent/free', 81)))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    const decision = commitBirth(birth)
    expect(await refusalOf(() => rig.registry.activate({ ...ticket, signature: 'AAAA' }, decision))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await rig.registry.abortReservation(ticket)).toEqual({ state: 'aborted' })
    expect(await rig.registry.abortReservation(ticket)).toEqual({ state: 'aborted' })
    expect(await refusalOf(() => rig.registry.activate(ticket, decision))).toMatchObject({ reason: 'RESERVATION_ABORTED' })
    const again = await rig.registry.reserve(BIRTH_ACCOUNT, request)
    expect(again.reservation.reservationId).not.toBe(ticket.reservation.reservationId)
    const placeholder = await rig.registry.activate(again, commitBirth({ ...birth, ticket: again }))
    expect(placeholder).toMatchObject({
      hostAccountId: BIRTH_ACCOUNT, rootId: birth.root.nodeId, instanceId: birth.child.nodeId, identityKey: birth.child.publicKey,
      canonicalHome: '/srv/agent/new', parentId: birth.root.nodeId, parentKey: birth.root.publicKey, rootKey: birth.root.publicKey,
    })
    expect(await refusalOf(() => rig.registry.activate(again, commitBirth({ ...birth, ticket: again })))).toMatchObject({ reason: 'RESERVATION_ABORTED' })
    const { account: record } = await rig.registry.view(BIRTH_ACCOUNT)
    expect(record).toMatchObject({ placeholder, requiredGovernance: true, exceptions: [] })
    expect(record.join).toBeUndefined()
    rig.live.add(82)
    expect((await rig.registry.admitStart(BIRTH_ACCOUNT, start('/srv/agent/new', 82, { identity: identityOf(birth.child) }))).kind).toBe('managed')
  })

  it('stop holding the slot once they lapse', async () => {
    const rig = newRig()
    const { request } = birthOf(tree(), BIRTH_ACCOUNT)
    await rig.registry.reserve(BIRTH_ACCOUNT, request)
    rig.clock.now += RESERVATION_TTL_MS
    rig.live.add(91)
    expect(await rig.registry.admitStart(BIRTH_ACCOUNT, start('/home/agent/free', 91))).toEqual({ kind: 'free', launchId: launchIdOf(91) })
  })

  it('refuse an unapproved live free instance, and treat a changed exceptions list under the same operation id as another pending reservation', async () => {
    const rig = newRig()
    const kept = identity()
    const standing = await freeLaunch(rig, BIRTH_ACCOUNT, kept, '/home/agent/kept', 101)
    const { request } = birthOf(tree(), BIRTH_ACCOUNT, [standing])
    const unapproved = /not among the approved exceptions/u
    await expectRefusal('FREE_INSTANCE_CONFLICT', unapproved, () => rig.registry.reserve(BIRTH_ACCOUNT, { ...request, freeExceptions: [] }))
    await expectRefusal('FREE_INSTANCE_CONFLICT', unapproved, () => rig.registry.reserve(BIRTH_ACCOUNT, { ...request, freeExceptions: [{ ...standing, launchId: 'another-launch' }] }))
    expect((await rig.registry.view(BIRTH_ACCOUNT)).reservations).toHaveLength(0)
    const ticket = await rig.registry.reserve(BIRTH_ACCOUNT, request)
    // The kept instance is gone: nothing live needs an exception, so only the pending reservation answers a changed list.
    rig.live.delete(101)
    expect((await rig.registry.reserve(BIRTH_ACCOUNT, request)).reservation).toEqual(ticket.reservation)
    await expectRefusal('FREE_INSTANCE_CONFLICT', /another birth reservation is pending/u, () => rig.registry.reserve(BIRTH_ACCOUNT, { ...request, freeExceptions: [] }))
  })

  it('activate only against the root\'s own signed birth decision of exactly this reservation, leaving the slot untouched otherwise', async () => {
    const rig = newRig()
    const birth = await reservedBirth(rig, BIRTH_ACCOUNT)
    const committed = commitBirth(birth)
    const { root, state } = birth
    const { decision: record } = committed
    const { node, reservation: held, ...bare } = openedDelta(committed)
    if (node === undefined || held === undefined) throw new Error('a birth records its child and its reservation')
    const stranger = identity()
    const foreign = (changed: Partial<NetworkDecision>): SignedDecision => resignedBy(root, record, changed)
    const instead = (operation: NetworkOperation): SignedDecision => commit(state, root, command(state, root, operation)).decision
    for (const wrong of [
      { decision: 'not a decision' as unknown as NetworkDecision, signature: committed.signature },
      { decision: record, signature: 'AAAA' },
      { decision: record, signature: signMessage(stranger.privateKeyPem, decisionMessage(record)) },
      foreign({ networkId: network() }),
      foreign({ opId: newOpId() }),
      foreign({ commandDigest: 'BBBB' }),
      instead(join(state, root, root, stranger)),
      instead({ type: 'op.abort', reason: 'cancelled' }),
      foreign({ delta: { ...bare, node: { ...node, nodeId: stranger.nodeId }, reservation: held } }),
      foreign({ delta: { ...bare, node: { ...node, identityKey: stranger.publicKey }, reservation: held } }),
      foreign({ delta: { ...bare, reservation: held } }),
      foreign({ delta: { ...bare, node } }),
      foreign({ delta: { ...bare, node, reservation: { ...held, reservationId: randomUUID() } } }),
    ]) {
      expect(await refusalOf(() => rig.registry.activate(birth.ticket, wrong))).toMatchObject({ reason: 'INVALID_PROOF' })
    }
    expect(await rig.registry.view(BIRTH_ACCOUNT)).toMatchObject({ account: { requiredGovernance: false }, reservations: [{ state: 'pending' }] })
    expect((await rig.registry.view(BIRTH_ACCOUNT)).account).not.toHaveProperty('placeholder')
  })

  it('refuse to activate while a free instance the reservation does not keep is live under the account', async () => {
    const rig = newRig()
    const birth = await reservedBirth(rig, BIRTH_ACCOUNT)
    const decision = commitBirth(birth)
    // A lapsed reservation no longer holds the account, so a free instance may have started since it was made.
    rig.clock.now += RESERVATION_TTL_MS
    await freeLaunch(rig, BIRTH_ACCOUNT, identity(), '/home/agent/late', 111)
    await expectRefusal('FREE_INSTANCE_CONFLICT', /not among the approved exceptions/u, () => rig.registry.activate(birth.ticket, decision))
    expect(await rig.registry.view(BIRTH_ACCOUNT)).toMatchObject({ account: { requiredGovernance: false }, reservations: [{ state: 'pending' }] })
    // The refusal left everything as it was: once that instance is gone, the same decision activates the reservation.
    rig.live.delete(111)
    expect(await rig.registry.activate(birth.ticket, decision)).toMatchObject({ instanceId: birth.child.nodeId })
  })
})

describe('a slot that waits on a join', () => {
  it('confirms once the root commits that join, and answers the same decision the same again', async () => {
    const { rig, root, state, value, placeholder, opId } = await joining()
    const joined = commit(state, root, value).decision
    expect((await rig.registry.view(account(7))).account.join).toEqual({ opId, confirmed: false })
    expect(await rig.registry.confirmJoin(account(7), joined)).toEqual({ confirmed: true })
    expect(await rig.registry.confirmJoin(account(7), joined)).toEqual({ confirmed: true })
    expect((await rig.registry.view(account(7))).account).toMatchObject({ placeholder, join: { opId, confirmed: true } })
  })

  it('refuses a slot that is not placed for a join, and a decision that is not the root\'s committed join of that slot', async () => {
    const { rig, root, state, value, opId } = await joining()
    const joined = commit(state, root, value).decision
    const { decision: record } = joined
    const stranger = identity()
    const foreign = (changed: Partial<NetworkDecision>): SignedDecision => resignedBy(root, record, changed)
    const { edge } = openedDelta(joined)
    for (const wrong of [
      { decision: 'not a decision' as unknown as NetworkDecision, signature: joined.signature },
      { decision: record, signature: 'AAAA' },
      { decision: record, signature: signMessage(stranger.privateKeyPem, decisionMessage(record)) },
      foreign({ networkId: network() }),
      foreign({ opId: newOpId() }),
      foreign({ operation: 'child.create' }),
      foreign({ delta: { kind: 'op.aborted', opId } }),
      foreign({ delta: { ...openedDelta(joined), edge: { ...edge, childId: stranger.nodeId } } }),
      commit(state, root, command(state, root, { type: 'op.abort', reason: 'cancelled' }, { opId })).decision,
      commit(state, root, command(state, root, join(state, root, root, stranger))).decision,
    ]) {
      expect(await refusalOf(() => rig.registry.confirmJoin(account(7), wrong))).toMatchObject({ reason: 'INVALID_PROOF' })
    }
    expect((await rig.registry.view(account(7))).account.join).toEqual({ opId, confirmed: false })
    expect(await refusalOf(() => rig.registry.confirmJoin(account(8), joined))).toMatchObject({ reason: 'NOT_PLACEHELD' })
    const birth = await reservedBirth(rig, account(9))
    await rig.registry.activate(birth.ticket, commitBirth(birth))
    expect(await refusalOf(() => rig.registry.confirmJoin(account(9), joined))).toMatchObject({ reason: 'NOT_PLACEHELD' })
  })
})

/**
 * Place, on the given registry's account, a slot that carries the root's control origin and waits on a join its tree's
 * root may commit or end.
 */
async function placedForControl(rig: Rig, hostAccountId = account(7)) {
  const base = tree()
  const child = identity()
  const placeholder = { ...slotFor(child, base.root, base.root, '/srv/agent/managed', base.state.network.networkId, hostAccountId), controlOrigin: CONTROL_ORIGIN }
  const opId = await govern(rig, placeholder)
  const op = join(base.state, base.root, base.root, child)
  return {
    child, state: base.state, root: base.root, placeholder, opId, edgeId: op.edgeId, value: command(base.state, base.root, op, { opId }),
  }
}

/** A birth whose reservation carries the root's control origin, with the ticket the host issued and the decision that commits it. */
async function reservedForControl() {
  const rig = newRig()
  const birth = birthOf(tree(), BIRTH_ACCOUNT)
  const ticket = await rig.registry.reserve(BIRTH_ACCOUNT, { ...birth.request, controlOrigin: CONTROL_ORIGIN })
  return { rig, birth, ticket, decision: commitBirth({ ...birth, ticket }) }
}

describe('the control channel a slot provisions', () => {
  it('carry the control origin a join names into the slot, and no enrollment credential until the join is confirmed', async () => {
    const rig = newRig()
    const root = identity()
    const child = identity()
    const placed = slotFor(child, root, root, '/srv/agent/managed', network(), account(7))
    // A request may call a decision root-signed; only the host's own verification ever puts one on a slot.
    const forged = { decision: { opId: 'forged' }, signature: 'AAAA' } as unknown as SignedDecision
    const request = {
      placeholder: { ...placed, controlOrigin: CONTROL_ORIGIN, admission: forged },
      expectedLaunches: [], freeExceptions: [], opId: newOpId(),
    }
    const slot = { ...placed, controlOrigin: CONTROL_ORIGIN }
    expect(await rig.registry.prepareJoin(account(7), request)).toEqual(slot)
    expect((await rig.registry.view(account(7))).account).toEqual({
      hostAccountId: account(7), placeholder: slot, join: { opId: request.opId, confirmed: false },
      requiredGovernance: true, exceptions: [],
    })
    rig.live.add(171)
    expect(await rig.registry.admitStart(account(7), start('/srv/agent/managed', 171, { identity: identityOf(child) })))
      .toEqual({ kind: 'managed', placeholder: slot, executionDomain: { kind: 'landlock', readOnly: ['/usr', '/lib'], readWrite: ['/srv/agent/managed', '/dev/null'] } })
  })

  it('keep the decision that confirmed a join as the slot\'s enrollment credential beside its control origin, until the slot is released', async () => {
    const rig = newRig()
    const { root, child, state, value, placeholder, opId, edgeId } = await placedForControl(rig)
    const joined = commit(state, root, value)
    expect(await rig.registry.confirmJoin(account(7), joined.decision)).toEqual({ confirmed: true })
    const slot = { ...placeholder, admission: joined.decision }
    const governed = {
      hostAccountId: account(7), placeholder: slot, join: { opId, confirmed: true }, requiredGovernance: true, exceptions: [],
    }
    expect((await rig.registry.view(account(7))).account).toEqual(governed)
    // Both members survive the state file.
    expect((await reopened(rig).view(account(7))).account).toEqual(governed)
    rig.live.add(172)
    expect(await rig.registry.admitStart(account(7), start('/srv/agent/managed', 172, { identity: identityOf(child) }))).toMatchObject({ kind: 'managed', placeholder: slot })
    // The credential is the very record the root signed for that join.
    const { admission } = slot
    if (admission === undefined) throw new Error('expected the slot to carry its enrollment credential')
    expect(admission.decision.opId).toBe(opId)
    expect(verifyPeerSignature(root.publicKey, decisionMessage(admission.decision), admission.signature)).toBe(true)
    const left = commit(joined.state, root, command(joined.state, root, detach(edgeId))).decision
    expect(await rig.registry.release(account(7), { decision: left })).toEqual({ released: true })
    // The credential belongs to the slot: a released account holds neither.
    expect((await rig.registry.view(account(7))).account).toEqual({
      hostAccountId: account(7), requiredGovernance: false, exceptions: [], terminated: { opId: left.decision.opId, decision: left },
    })
  })

  it('keep the control origin a reservation names beside it, and carry it with the activating decision into the slot', async () => {
    const { rig, birth, ticket, decision } = await reservedForControl()
    // The origin is the host's own record: the ticket the root verifies does not carry it.
    expect(ticket.reservation).not.toHaveProperty('controlOrigin')
    expect(await rig.registry.view(BIRTH_ACCOUNT)).toMatchObject({ reservations: [{ state: 'pending', controlOrigin: CONTROL_ORIGIN }] })
    // An identical repeat answers the same reservation and leaves the origin the first request named.
    const repeat = await rig.registry.reserve(BIRTH_ACCOUNT, { ...birth.request, controlOrigin: 'http://127.0.0.1:8080' })
    expect(repeat.reservation).toEqual(ticket.reservation)
    expect(await rig.registry.view(BIRTH_ACCOUNT)).toMatchObject({ reservations: [{ controlOrigin: CONTROL_ORIGIN }] })
    const slot = {
      hostAccountId: BIRTH_ACCOUNT, networkId: birth.request.networkId, rootId: birth.root.nodeId, instanceId: birth.child.nodeId,
      identityKey: birth.child.publicKey, canonicalHome: '/srv/agent/new', parentId: birth.root.nodeId, parentKey: birth.root.publicKey,
      rootKey: birth.root.publicKey, since: NOW, controlOrigin: CONTROL_ORIGIN, admission: decision,
    }
    expect(await rig.registry.activate(ticket, decision)).toEqual(slot)
    expect((await reopened(rig).view(BIRTH_ACCOUNT)).account).toMatchObject({ placeholder: slot, requiredGovernance: true })
  })

  it('refuse a control origin that is not a bare http or https origin before anything is reserved or placed', async () => {
    const rig = newRig()
    const { request } = birthOf(tree(), BIRTH_ACCOUNT)
    const placeholder = slotFor(identity(), identity(), identity(), '/srv/agent/managed', network(), account(8))
    const joinRequest = { placeholder, expectedLaunches: [], freeExceptions: [], opId: newOpId() }
    for (const malformed of NOT_ORIGINS) {
      await expectRefusal('INVALID_REQUEST', /control origin/u, () => rig.registry.reserve(BIRTH_ACCOUNT, { ...request, controlOrigin: malformed as never }))
      await expectRefusal('INVALID_REQUEST', /control origin/u, () => rig.registry.prepareJoin(account(8), { ...joinRequest, placeholder: { ...placeholder, controlOrigin: malformed as never } }))
    }
    expect((await rig.registry.view(BIRTH_ACCOUNT)).reservations).toEqual([])
    expect((await rig.registry.view(account(8))).account).toEqual({ hostAccountId: account(8), requiredGovernance: false, exceptions: [] })
    // Without one, both requests stand as before: the host stores no origin it was not told.
    await rig.registry.reserve(BIRTH_ACCOUNT, request)
    expect((await rig.registry.view(BIRTH_ACCOUNT)).reservations[0]).not.toHaveProperty('controlOrigin')
    expect(await rig.registry.prepareJoin(account(8), joinRequest)).toEqual(placeholder)
    expect((await rig.registry.view(account(8))).account.placeholder).not.toHaveProperty('controlOrigin')
  })

  it('refuse to activate or confirm a slot whose stored control origin is malformed', async () => {
    const { rig, ticket, decision } = await reservedForControl()
    const { placeholder, opId, state, root, value } = await placedForControl(rig)
    // A medium no transaction of this host wrote: each stored origin is corrupted after the fact.
    const sound = rig.store.load()
    const corrupted: HostState = {
      ...sound,
      reservations: Object.fromEntries(Object.entries(sound.reservations).map(([id, entry]) => [id, { ...entry, controlOrigin: 'not an origin' }])),
      accounts: Object.fromEntries(Object.entries(sound.accounts).map(([id, entry]) =>
        [id, entry.placeholder === undefined ? entry : { ...entry, placeholder: { ...entry.placeholder, controlOrigin: 7 as never } }])),
    }
    const broken = new HostRegistry({ ...rig.deps, store: { load: () => corrupted, save: async () => {} } })
    await expectRefusal('INVALID_REQUEST', /control origin/u, () => broken.activate(ticket, decision))
    await expectRefusal('INVALID_REQUEST', /control origin/u, () => broken.confirmJoin(placeholder.hostAccountId, commit(state, root, value).decision))
    // The sound registry still holds what its own transactions wrote: the corrupted copies refused before anything was read into them.
    expect((await rig.registry.view(BIRTH_ACCOUNT)).account).not.toHaveProperty('placeholder')
    expect((await rig.registry.view(placeholder.hostAccountId)).account.join).toEqual({ opId, confirmed: false })
  })
})

describe('releasing a slot that waits on a join', () => {
  it('free an unconfirmed slot on the root\'s abort of the join it waits on, and leave the account free to be placed again', async () => {
    const { rig, root, state, placeholder, opId } = await joining()
    const abort = commit(state, root, command(state, root, { type: 'op.abort', reason: 'the join was given up' }, { opId })).decision
    expect(await rig.registry.release(account(8), { decision: abort })).toEqual({ released: false })
    expect(await rig.registry.release(account(7), { decision: abort })).toEqual({ released: true })
    expect((await rig.registry.view(account(7))).account).toEqual({
      hostAccountId: account(7), requiredGovernance: false, exceptions: [], terminated: { opId, decision: abort },
    })
    // The termination is the host's own record: a host that released a slot reads its state back after a restart.
    expect((await reopened(rig).view(account(7))).account).toEqual({
      hostAccountId: account(7), requiredGovernance: false, exceptions: [], terminated: { opId, decision: abort },
    })
    rig.live.add(131)
    expect(await rig.registry.admitStart(account(7), start('/home/agent/free', 131))).toEqual({ kind: 'free', launchId: launchIdOf(131) })
    rig.live.delete(131)
    const next = await govern(rig, placeholder)
    expect(next).not.toBe(opId)
    expect((await rig.registry.view(account(7))).account.join).toEqual({ opId: next, confirmed: false })
  })

  it('refuse an abort of another operation, one from another root or network, and every abort once the slot is confirmed or came from a birth', async () => {
    const { rig, root, state, value, placeholder, opId } = await joining()
    const stranger = identity()
    const { decision: record } = commit(state, root, command(state, root, { type: 'op.abort', reason: 'cancelled' }, { opId }))
    const intact = { placeholder, join: { opId, confirmed: false } }
    for (const wrong of [
      commit(state, root, command(state, root, { type: 'op.abort', reason: 'another join' }, { opId: newOpId() })).decision,
      { decision: record.decision, signature: signMessage(stranger.privateKeyPem, decisionMessage(record.decision)) },
      resignedBy(root, record.decision, { networkId: network() }),
    ]) {
      expect(await refusalOf(() => rig.registry.release(account(7), { decision: wrong }))).toMatchObject({ reason: 'INVALID_PROOF' })
      expect((await rig.registry.view(account(7))).account).toMatchObject(intact)
    }
    // The root committed the join: sealing its operation id afterwards says nothing about this slot.
    await rig.registry.confirmJoin(account(7), commit(state, root, value).decision)
    expect(await refusalOf(() => rig.registry.release(account(7), { decision: record }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect((await rig.registry.view(account(7))).account.join).toEqual({ opId, confirmed: true })
    const birth = await reservedBirth(rig, account(9))
    const born = await rig.registry.activate(birth.ticket, commitBirth(birth))
    const sealed = commit(birth.state, birth.root, command(birth.state, birth.root, { type: 'op.abort', reason: 'cancelled' }, { opId: birth.request.opId })).decision
    expect(await refusalOf(() => rig.registry.release(account(9), { decision: sealed }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect((await rig.registry.view(account(9))).account).toMatchObject({ placeholder: born })
  })
})

describe('a slot that moves to another network', () => {
  /** An account holding C's slot in the tree a cut came from, placed for a join its root never committed. */
  async function cutSlot(loose: Cut, hostAccountId = account(7)) {
    const rig = newRig()
    const placeholder = slotFor(loose.c, loose.a, loose.root, '/srv/agent/c', loose.state.network.networkId, hostAccountId)
    const opId = await govern(rig, placeholder)
    return { rig, placeholder, opId }
  }

  it('carries the new domain, the new parent, the origin the requester names, and the record that admitted it there', async () => {
    const loose = cut()
    const { rig, placeholder } = await cutSlot(loose)
    const { a, split } = loose
    const moved = await rig.registry.rebind(account(7), {
      decision: loose.ended,
      successor: {
        networkId: split.networkId, rootId: a.nodeId, rootKey: a.publicKey,
        parentId: a.nodeId, parentKey: a.publicKey, controlOrigin: CONTROL_ORIGIN,
      },
      proof: loose.adopted,
    })
    expect(moved).toEqual({
      ...placeholder, networkId: split.networkId, rootId: a.nodeId, rootKey: a.publicKey,
      since: NOW, controlOrigin: CONTROL_ORIGIN, admission: loose.adopted,
    })
    const held = { hostAccountId: account(7), placeholder: moved, requiredGovernance: true, exceptions: [] }
    expect((await rig.registry.view(account(7))).account).toEqual(held)
    expect((await reopened(rig).view(account(7))).account).toEqual(held)
    // The slot stands in the new network now: its new root's destruction of the member releases it, and the old
    // root's word no longer counts.
    const gone = commit(loose.genesis, a, command(loose.genesis, a, destroy(loose.c.nodeId))).decision
    await expectRefusal('INVALID_PROOF', /not the root's signature/u, () => rig.registry.release(account(7), { decision: loose.ended }))
    expect(await rig.registry.release(account(7), { decision: gone })).toEqual({ released: true })
  })

  it('refuses anything but the old root\'s hand-over of this slot and a record that admits it exactly where the request says', async () => {
    const loose = cut()
    const { rig, placeholder, opId } = await cutSlot(loose)
    const { root, a, c, state, ended, split, adopted } = loose
    const successor = { networkId: split.networkId, rootId: a.nodeId, rootKey: a.publicKey, parentId: a.nodeId, parentKey: a.publicKey }
    const request: RebindRequest = { decision: ended, successor, proof: adopted }
    const intact = { placeholder, join: { opId, confirmed: false } }
    expect(await refusalOf(() => rig.registry.rebind(account(8), request))).toMatchObject({ reason: 'NOT_PLACEHELD' })
    // An instance outside the split, and one whose key the requester names otherwise than the tree registered it.
    const outsider = slotFor(identity(), root, root, '/srv/agent/outsider', state.network.networkId, account(9))
    const otherKey = { ...slotFor(c, a, root, '/srv/agent/c', state.network.networkId, account(10)), identityKey: root.publicKey }
    await govern(rig, outsider)
    await govern(rig, otherKey)
    // The old root sealed an operation; the new root did too, after its adoption.
    const sealed = commit(state, root, command(state, root, { type: 'op.abort', reason: 'given up' })).decision
    const afterwards = commit(loose.genesis, a, command(loose.genesis, a, { type: 'op.abort', reason: 'x' })).decision
    // A hand-over whose successor's record is no merge: that root sealed an operation instead of committing the tree.
    const other = identity()
    const target = createNetwork({
      networkId: network(), rootId: other.nodeId, rootKey: other.publicKey, hostAccountId: BIRTH_ACCOUNT, hosts: [],
    })
    const notAMerge = commit(target, other, command(target, other, { type: 'op.abort', reason: 'x' })).decision
    const handed: NetworkDecision = {
      networkId: state.network.networkId, revision: 2, committedAt: NOW, opId: notAMerge.decision.opId, commandDigest: 'AAAA', actor: root.nodeId,
      initiation: { entry: 'caller' }, operation: 'subtree.succeed', subject: target.network.networkId, basis: 'root',
      affectedIds: [], recipients: [], consumedApprovals: [],
      delta: {
        kind: 'subtree.succeeded', record: notAMerge,
        successor: { networkId: target.network.networkId, rootId: other.nodeId, rootKey: other.publicKey, opId: notAMerge.decision.opId, digest: 'AAAA', phase: 'succeeded' },
      },
    }
    const handedOver = { decision: handed, signature: signMessage(root.privateKeyPem, decisionMessage(handed)) }
    const otherDomain = {
      networkId: target.network.networkId, rootId: other.nodeId, rootKey: other.publicKey,
      parentId: other.nodeId, parentKey: other.publicKey,
    }
    const refused: readonly (readonly [HostAccountId, RebindRequest, RegExp])[] = [
      [outsider.hostAccountId, request, /no split of this slot's instance/u],
      [account(7), { ...request, decision: { decision: ended.decision, signature: 'AAAA' } }, /not the root's signature/u],
      [account(7), { ...request, decision: sealed }, /neither splits this slot's subtree nor hands it over/u],
      [
        account(7), { ...request, decision: handedOver, successor: otherDomain },
        /successor record does not admit this slot's instance/u,
      ],
      [account(7), { ...request, proof: afterwards }, /not the new root's record that admits this slot's instance/u],
      [account(7), { ...request, successor: { ...successor, parentId: root.nodeId } }, /another parent or another identity/u],
      [otherKey.hostAccountId, request, /another parent or another identity/u],
      [account(7), { ...request, successor: { ...successor, rootKey: root.publicKey } }, /another parent or another identity/u],
      [account(7), { ...request, successor: { ...successor, parentKey: root.publicKey } }, /new parent's key does not match the record/u],
    ]
    for (const [hostAccountId, asked, detail] of refused) {
      await expectRefusal('INVALID_PROOF', detail, () => rig.registry.rebind(hostAccountId, asked))
      expect((await rig.registry.view(account(7))).account).toMatchObject(intact)
    }
    // A control origin that is not one is refused before anything is read.
    for (const malformed of NOT_ORIGINS) {
      await expectRefusal('INVALID_REQUEST', /control origin/u, () => rig.registry.rebind(account(7), { ...request, successor: { ...successor, controlOrigin: malformed as never } }))
    }
    expect((await rig.registry.view(account(7))).account).toMatchObject(intact)
  })
})

/** The root's own destruction of itself, signed the way it hands its disposal list over. */
function selfDestruction(): { root: Identity; networkId: NetworkId; decision: SignedDecision } {
  const own = tree()
  return {
    root: own.root, networkId: own.state.network.networkId,
    decision: commit(own.state, own.root, command(own.state, own.root, destroy(own.root.nodeId))).decision,
  }
}

describe('a destroyed root\'s disposal list', () => {
  it('is kept under its network and read back whole, and nothing but the root\'s own destruction is kept', async () => {
    const rig = newRig()
    const own = selfDestruction()
    const loose = cut()
    // A destruction of someone else, signed by that network's root all the same, is not a root handing its own list over.
    const killed = commit(loose.genesis, loose.a, command(loose.genesis, loose.a, destroy(loose.c.nodeId))).decision
    expect(rig.registry.custodyRead(own.networkId)).toBeUndefined()
    await expectRefusal('INVALID_PROOF', /not a root's destruction of its own identity/u, () => rig.registry.custody({ rootKey: loose.root.publicKey, decision: loose.ended }))
    await expectRefusal('INVALID_PROOF', /not a root's destruction of its own identity/u, () => rig.registry.custody({ rootKey: loose.a.publicKey, decision: killed }))
    await expectRefusal('INVALID_PROOF', /not the root's signature/u, () => rig.registry.custody({ rootKey: loose.root.publicKey, decision: own.decision }))
    expect(await rig.registry.custody({ rootKey: own.root.publicKey, decision: own.decision })).toEqual({ networkId: own.networkId })
    expect(rig.registry.custodyRead(own.networkId)).toEqual(own.decision)
    expect(rig.registry.custodyRead(loose.state.network.networkId)).toBeUndefined()
    expect(reopened(rig).custodyRead(own.networkId)).toEqual(own.decision)
  })

  it('starts over a state written before any list was kept, and keeps one per network', async () => {
    const rig = newRig()
    // A file written before custody existed carries no list at all.
    const { custody: _custody, ...older } = rig.store.load()
    await rig.store.save(older)
    const before = reopened(rig)
    const one = selfDestruction()
    const two = selfDestruction()
    expect(before.custodyRead(two.networkId)).toBeUndefined()
    expect(await before.custody({ rootKey: one.root.publicKey, decision: one.decision })).toEqual({ networkId: one.networkId })
    expect(await before.custody({ rootKey: two.root.publicKey, decision: two.decision })).toEqual({ networkId: two.networkId })
    expect(before.custodyRead(one.networkId)).toEqual(one.decision)
    expect(before.custodyRead(two.networkId)).toEqual(two.decision)
    expect(reopened(rig).custodyRead(one.networkId)).toEqual(one.decision)
  })
})

describe('the revision memory', () => {
  it('never moves backwards and refuses a malformed revision', async () => {
    const rig = newRig()
    const networkId = network()
    expect(rig.registry.watermark(networkId)).toBe(0)
    await rig.registry.observe(networkId, 4)
    await rig.registry.observe(networkId, 2)
    expect(rig.registry.watermark(networkId)).toBe(4)
    expect(await refusalOf(() => rig.registry.observe(networkId, -1))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => rig.registry.observe(networkId, 1.5))).toMatchObject({ reason: 'INVALID_REQUEST' })
  })
})

describe('refusals that keep a slot honest', () => {
  it('never reserve a governed slot, nor any slot without confinement, and never activate over one', async () => {
    const { rig } = await placed()
    const { request } = birthOf(tree(), account(7))
    expect(await refusalOf(() => rig.registry.reserve(account(7), request))).toMatchObject({ reason: 'ALREADY_PLACEHELD' })
    const loose = newRig({ confined: false })
    expect(await refusalOf(() => loose.registry.reserve(account(7), request))).toMatchObject({ reason: 'HOST_NOT_ENFORCED' })
    const open = newRig()
    const held = await reservedBirth(open, account(7))
    expect((await open.registry.view(account(7))).reservations).toHaveLength(1)
    const decision = commitBirth(held)
    await open.registry.activate(held.ticket, decision)
    expect(await refusalOf(() => open.registry.activate(held.ticket, decision))).toMatchObject({ reason: 'RESERVATION_ABORTED' })
    expect(await refusalOf(() => open.registry.reserve(account(7), held.request))).toMatchObject({ reason: 'ALREADY_PLACEHELD' })
    expect(await open.registry.abortReservation(held.ticket)).toEqual({ state: 'activated' })
    expect((await open.registry.view(account(7))).reservations).toHaveLength(1)
  })

  it('refuse a ticket this host never issued and one that names another account or home', async () => {
    const { rig, parent, child, placeholder } = await placed()
    const forged = { reservation: { reservationId: randomUUID(), networkId: placeholder.networkId, opId: brandString<NetworkOpId>(randomUUID()), actorId: parent.nodeId, parentKey: parent.publicKey, rootId: child.nodeId, rootKey: parent.publicKey, commandDigest: 'AAAA', childId: child.nodeId, childKey: child.publicKey, hostAccountId: account(7), canonicalHome: '/home/agent/new', runningSetDigest: 'AAAA', hostGeneration: 'g', expiresAt: NOW }, signature: 'AAAA' }
    expect(await refusalOf(() => rig.registry.abortReservation({ ...forged, signature: signMessage(parent.privateKeyPem, reservationMessage(forged.reservation)) }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await refusalOf(() => rig.registry.abortReservation(forged))).toMatchObject({ reason: 'INVALID_PROOF' })
    const { challenge } = await rig.registry.challenge(account(7))
    const stranger = identity()
    const body = { ticketId: randomUUID(), challenge, hostAccountId: account(8), canonicalHome: '/home/agent/free', instanceId: stranger.nodeId, expiresAt: NOW + 1_000 }
    rig.live.add(77)
    const ticket = { ...body, signature: signMessage(parent.privateKeyPem, freeStartMessage(body)) }
    expect(await refusalOf(() => rig.registry.admitStart(account(7), start('/home/agent/free', 77, { identity: identityOf(stranger), freeStart: ticket })))).toMatchObject({ reason: 'DENIED' })
    const elsewhere = { ...body, ticketId: randomUUID(), hostAccountId: account(7), canonicalHome: '/home/agent/elsewhere' }
    const misplaced = { ...elsewhere, signature: signMessage(parent.privateKeyPem, freeStartMessage(elsewhere)) }
    expect(await refusalOf(() => rig.registry.admitStart(account(7), start('/home/agent/free', 77, { identity: identityOf(stranger), freeStart: misplaced })))).toMatchObject({ reason: 'DENIED' })
  })
})

describe('the remaining edges of the registry', () => {
  it('digest the running set into a reservation, refuse to activate over an existing slot, and know its own unknown tickets', async () => {
    const rig = newRig()
    const kept = identity()
    const standing = await freeLaunch(rig, BIRTH_ACCOUNT, kept, '/home/agent/kept', 91)
    const birth = await reservedBirth(rig, BIRTH_ACCOUNT, [standing])
    expect(birth.ticket.reservation.runningSetDigest).toBe(resourceDigestOf([standing.launchId]))
    const decision = commitBirth(birth)
    const { placeholder } = await placed()
    const held = { hostAccountId: BIRTH_ACCOUNT, placeholder, requiredGovernance: true, exceptions: [] }
    await rig.store.save({ ...rig.store.load(), accounts: { [BIRTH_ACCOUNT]: held } })
    const reloaded = reopened(rig)
    expect(await refusalOf(() => reloaded.activate(birth.ticket, decision))).toMatchObject({ reason: 'ALREADY_PLACEHELD' })
    const stranger = { ...birth.ticket.reservation, reservationId: randomUUID() }
    expect(await refusalOf(() => rig.registry.abortReservation({ reservation: stranger, signature: rig.deps.sign(reservationMessage(stranger)) }))).toMatchObject({ reason: 'INVALID_PROOF' })
  })

  it('release a slot to a root-signed destroy as readily as to a detach', async () => {
    const { rig, root, child, placeholder } = await placed()
    const destroyed: NetworkDecision = {
      networkId: placeholder.networkId, revision: 1, committedAt: NOW, opId: brandString<NetworkOpId>(randomUUID()), commandDigest: 'AAAA', actor: root.nodeId,
      initiation: { entry: 'caller' },
      operation: 'node.destroy', subject: 'x', basis: 'root', affectedIds: [], recipients: [], consumedApprovals: [],
      delta: { kind: 'node.destroyed', nodes: [{ nodeId: child.nodeId, identityKey: child.publicKey, hostAccountId: account(7), life: 'destroyed' }], edges: [], admissions: [] },
    }
    const signature = signMessage(root.privateKeyPem, decisionMessage(destroyed))
    expect(await rig.registry.release(account(7), { decision: { decision: destroyed, signature } })).toEqual({ released: true })
  })
})

describe('the durable state', () => {
  it('carries a waiting join and its confirmation across a reopen', async () => {
    const { rig, root, state, value, placeholder, opId } = await joining()
    const joined = commit(state, root, value).decision
    const waiting = reopened(rig)
    expect((await waiting.view(account(7))).account).toMatchObject({ placeholder, join: { opId, confirmed: false } })
    expect(await waiting.confirmJoin(account(7), joined)).toEqual({ confirmed: true })
    const confirmed = reopened(rig)
    expect((await confirmed.view(account(7))).account.join).toEqual({ opId, confirmed: true })
    const abort = commit(state, root, command(state, root, { type: 'op.abort', reason: 'late' }, { opId })).decision
    expect(await refusalOf(() => confirmed.release(account(7), { decision: abort }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect((await confirmed.view(account(7))).account.join).toEqual({ opId, confirmed: true })
  })

  it('carries a reservation\'s exceptions across a reopen, into an identical repeat and into the slot', async () => {
    const rig = newRig()
    const kept = identity()
    const standing = await freeLaunch(rig, BIRTH_ACCOUNT, kept, '/home/agent/kept', 141)
    const birth = await reservedBirth(rig, BIRTH_ACCOUNT, [standing])
    const again = reopened(rig)
    expect((await again.reserve(BIRTH_ACCOUNT, birth.request)).reservation).toEqual(birth.ticket.reservation)
    // The kept instance is gone: nothing live needs an exception, so the reopened record's own exceptions answer.
    rig.live.delete(141)
    await expectRefusal('FREE_INSTANCE_CONFLICT', /another birth reservation is pending/u, () => again.reserve(BIRTH_ACCOUNT, { ...birth.request, freeExceptions: [] }))
    expect(await again.activate(birth.ticket, commitBirth(birth))).toMatchObject({ rootId: birth.root.nodeId })
    expect((await again.view(BIRTH_ACCOUNT)).account).toMatchObject({ exceptions: [kept.nodeId] })
  })
})
