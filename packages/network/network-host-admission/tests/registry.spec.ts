/** The host registry through its public transactions: starts, joins, reservations, releases, and the revision memory. */
import { randomUUID } from 'node:crypto'
import { decisionMessage, freeStartMessage, reservationMessage, resourceDigestOf, signMessage, verifyReservation, type NetworkDecision, type NetworkEdgeId, type NetworkOpId } from '@deepseek-ai/dsh-network-governance'
import { brandString } from '@deepseek-ai/dsh-brand'
import { afterEach, describe, expect, it } from 'vitest'
import { identity } from '../../network-governance/tests/harness.ts'
import { account, cleanup, freeLaunch, freeStart, govern, identityOf, launchIdOf, network, newRig, NOW, slotFor, start } from './harness.ts'
import { HostRefused } from '../src/registry.ts'
import { RESERVATION_TTL_MS } from '../src/registry.ts'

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
    const reopened = new (rig.registry.constructor as new (deps: never) => typeof rig.registry)(rig.deps as never)
    expect((await reopened.running(account(7))).map(launch => launch.launchId)).toEqual([launchIdOf(21)])
  })

  it('cannot be placed under governance where no execution domain can be confined', async () => {
    const rig = newRig({ confined: false })
    const child = identity()
    const request = { placeholder: slotFor(child, identity(), identity(), '/home/agent/a', network(), account(7)), expectedLaunches: [], freeExceptions: [] }
    expect(await refusalOf(() => rig.registry.prepareJoin(account(7), request))).toMatchObject({ reason: 'HOST_NOT_ENFORCED' })
    expect((await rig.registry.view(account(7))).account.requiredGovernance).toBe(false)
  })
})

/** An account whose slot is already placed. */
async function placed() {
  const rig = newRig()
  const root = identity()
  const parent = identity()
  const child = identity()
  const placeholder = slotFor(child, parent, root, '/srv/agent/managed', network(), account(7))
  await govern(rig, placeholder)
  return { rig, root, parent, child, placeholder }
}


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
    const child = identity()
    const placeholder = slotFor(child, identity(), identity(), '/srv/agent/managed', network(), account(7))
    const kept = identity()
    const standing = await freeLaunch(rig, account(7), kept, '/home/agent/kept', 51)
    const request = { placeholder, expectedLaunches: [standing.launchId], freeExceptions: [standing] }
    expect(await refusalOf(() => rig.registry.prepareJoin(account(7), { ...request, freeExceptions: [] }))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    expect(await refusalOf(() => rig.registry.prepareJoin(account(7), { ...request, expectedLaunches: [] }))).toMatchObject({ reason: 'HOST_STATE_CHANGED' })
    expect(await refusalOf(() => rig.registry.prepareJoin(account(7), { ...request, freeExceptions: [{ ...standing, identityKey: 'another-key' }] }))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    expect(await rig.registry.prepareJoin(account(7), request)).toEqual(placeholder)
    expect((await rig.registry.view(account(7))).account).toMatchObject({ placeholder, exceptions: [kept.nodeId] })
    expect(await refusalOf(() => rig.registry.prepareJoin(account(7), request))).toMatchObject({ reason: 'ALREADY_PLACEHELD' })
  })

  it('refuses a start while the account is marked governed but holds no slot', async () => {
    const rig = newRig()
    const marked = { hostAccountId: account(7), requiredGovernance: true, exceptions: [] }
    await rig.store.save({ ...rig.store.load(), accounts: { [account(7)]: marked } })
    const broken = new (rig.registry.constructor as new (deps: never) => typeof rig.registry)(rig.deps as never)
    expect(await refusalOf(() => broken.admitStart(account(7), start('/home/agent/a', 61)))).toMatchObject({ reason: 'HOST_STATE_CHANGED' })
  })

  it('releases its slot only to a root-signed decision that ends the relation, and goes free again', async () => {
    const { rig, root, child, placeholder } = await placed()
    const ended: NetworkDecision = {
      networkId: placeholder.networkId,
      revision: 1,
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
    expect(await refusalOf(() => rig.registry.release(account(7), { decision: { decision: ended, signature: 'AAAA' } }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await refusalOf(() => rig.registry.release(account(7), { decision: { decision: 'not a decision' as unknown as NetworkDecision, signature } }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await rig.registry.release(account(8), { decision: { decision: ended, signature } })).toEqual({ released: false })
    expect(await rig.registry.release(account(7), { decision: { decision: ended, signature } })).toEqual({ released: true })
    expect((await rig.registry.view(account(7))).account).toEqual({ hostAccountId: account(7), requiredGovernance: false, exceptions: [] })
    rig.live.add(71)
    expect(await rig.registry.admitStart(account(7), start('/srv/agent/managed', 71))).toEqual({ kind: 'free', launchId: launchIdOf(71) })
  })
})


describe('birth reservations', () => {
  it('hold the slot for one exact command, abort idempotently, and activate once', async () => {
    const rig = newRig()
    const root = identity()
    const parent = identity()
    const child = identity()
    const networkId = network()
    const request = { networkId, opId: brandString<NetworkOpId>(randomUUID()), actorId: parent.nodeId, parentKey: parent.publicKey, rootKey: root.publicKey, commandDigest: 'AAAA', childId: child.nodeId, childKey: child.publicKey, canonicalHome: '/srv/agent/new' }
    const ticket = await rig.registry.reserve(account(7), request)
    expect(verifyReservation(rig.deps.hostKey, ticket)).toEqual(ticket.reservation)
    expect(ticket.reservation).toMatchObject({ ...request, hostAccountId: account(7) })
    expect(typeof ticket.reservation.hostGeneration).toBe('string')
    expect(typeof ticket.reservation.runningSetDigest).toBe('string')
    expect((await rig.registry.reserve(account(7), request)).reservation).toEqual(ticket.reservation)
    expect(await refusalOf(() => rig.registry.reserve(account(7), { ...request, commandDigest: 'BBBB' }))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    rig.live.add(81)
    expect(await refusalOf(() => rig.registry.admitStart(account(7), start('/home/agent/free', 81)))).toMatchObject({ reason: 'FREE_INSTANCE_CONFLICT' })
    expect(await refusalOf(() => rig.registry.activate({ ...ticket, signature: 'AAAA' }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await rig.registry.abortReservation(ticket)).toEqual({ state: 'aborted' })
    expect(await rig.registry.abortReservation(ticket)).toEqual({ state: 'aborted' })
    expect(await refusalOf(() => rig.registry.activate(ticket))).toMatchObject({ reason: 'RESERVATION_ABORTED' })
    const again = await rig.registry.reserve(account(7), request)
    expect(again.reservation.reservationId).not.toBe(ticket.reservation.reservationId)
    const placeholder = await rig.registry.activate(again)
    expect(placeholder).toMatchObject({ hostAccountId: account(7), instanceId: child.nodeId, identityKey: child.publicKey, canonicalHome: '/srv/agent/new', parentId: parent.nodeId })
    expect(await refusalOf(() => rig.registry.activate(again))).toMatchObject({ reason: 'RESERVATION_ABORTED' })
    rig.live.add(82)
    expect((await rig.registry.admitStart(account(7), start('/srv/agent/new', 82, { identity: identityOf(child) }))).kind).toBe('managed')
  })

  it('stop holding the slot once they lapse', async () => {
    const rig = newRig()
    const parent = identity()
    const request = { networkId: network(), opId: brandString<NetworkOpId>(randomUUID()), actorId: parent.nodeId, parentKey: parent.publicKey, rootKey: parent.publicKey, commandDigest: 'AAAA', childId: parent.nodeId, childKey: parent.publicKey, canonicalHome: '/srv/agent/new' }
    await rig.registry.reserve(account(7), request)
    rig.clock.now += RESERVATION_TTL_MS
    rig.live.add(91)
    expect(await rig.registry.admitStart(account(7), start('/home/agent/free', 91))).toEqual({ kind: 'free', launchId: launchIdOf(91) })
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
    const { rig, child, placeholder } = await placed()
    const parent = identity()
    const request = { networkId: placeholder.networkId, opId: brandString<NetworkOpId>(randomUUID()), actorId: parent.nodeId, parentKey: parent.publicKey, rootKey: parent.publicKey, commandDigest: 'AAAA', childId: child.nodeId, childKey: child.publicKey, canonicalHome: '/srv/agent/new' }
    expect(await refusalOf(() => rig.registry.reserve(account(7), request))).toMatchObject({ reason: 'ALREADY_PLACEHELD' })
    const loose = newRig({ confined: false })
    expect(await refusalOf(() => loose.registry.reserve(account(7), request))).toMatchObject({ reason: 'HOST_NOT_ENFORCED' })
    const open = newRig()
    const ticket = await open.registry.reserve(account(7), request)
    expect((await open.registry.view(account(7))).reservations).toHaveLength(1)
    await open.registry.activate(ticket)
    expect(await refusalOf(() => open.registry.activate(ticket))).toMatchObject({ reason: 'RESERVATION_ABORTED' })
    expect(await refusalOf(() => open.registry.reserve(account(7), request))).toMatchObject({ reason: 'ALREADY_PLACEHELD' })
    expect(await open.registry.abortReservation(ticket)).toEqual({ state: 'activated' })
    expect((await open.registry.view(account(7))).reservations).toHaveLength(1)
  })

  it('refuse a ticket this host never issued and one that names another account or home', async () => {
    const { rig, parent, child, placeholder } = await placed()
    const forged = { reservation: { reservationId: randomUUID(), networkId: placeholder.networkId, opId: brandString<NetworkOpId>(randomUUID()), actorId: parent.nodeId, parentKey: parent.publicKey, rootKey: parent.publicKey, commandDigest: 'AAAA', childId: child.nodeId, childKey: child.publicKey, hostAccountId: account(7), canonicalHome: '/srv/agent/new', runningSetDigest: 'AAAA', hostGeneration: 'g', expiresAt: NOW }, signature: 'AAAA' }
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
    const parent = identity()
    const kept = identity()
    const standing = await freeLaunch(rig, account(7), kept, '/home/agent/kept', 91)
    const request = { networkId: network(), opId: brandString<NetworkOpId>(randomUUID()), actorId: parent.nodeId, parentKey: parent.publicKey, rootKey: parent.publicKey, commandDigest: 'AAAA', childId: parent.nodeId, childKey: parent.publicKey, canonicalHome: '/srv/agent/new' }
    const ticket = await rig.registry.reserve(account(7), request)
    expect(ticket.reservation.runningSetDigest).toBe(resourceDigestOf([standing.launchId]))
    const { child, placeholder } = await placed()
    const held = { hostAccountId: account(7), placeholder, requiredGovernance: true, exceptions: [] }
    await rig.store.save({ ...rig.store.load(), accounts: { [account(7)]: held } })
    const reloaded = new (rig.registry.constructor as new (deps: never) => typeof rig.registry)(rig.deps as never)
    expect(await refusalOf(() => reloaded.activate(ticket))).toMatchObject({ reason: 'ALREADY_PLACEHELD' })
    const stranger = { ...ticket.reservation, reservationId: randomUUID() }
    expect(await refusalOf(() => rig.registry.abortReservation({ reservation: stranger, signature: rig.deps.sign(reservationMessage(stranger)) }))).toMatchObject({ reason: 'INVALID_PROOF' })
    void child
  })

  it('release a slot to a root-signed destroy as readily as to a detach', async () => {
    const { rig, root, child, placeholder } = await placed()
    const destroyed: NetworkDecision = {
      networkId: placeholder.networkId, revision: 1, opId: brandString<NetworkOpId>(randomUUID()), commandDigest: 'AAAA', actor: root.nodeId,
      operation: 'node.destroy', subject: 'x', basis: 'root', affectedIds: [], recipients: [], consumedApprovals: [],
      delta: { kind: 'node.destroyed', nodes: [{ nodeId: child.nodeId, identityKey: child.publicKey, hostAccountId: account(7), life: 'destroyed' }], edges: [], admissions: [] },
    }
    const signature = signMessage(root.privateKeyPem, decisionMessage(destroyed))
    expect(await rig.registry.release(account(7), { decision: { decision: destroyed, signature } })).toEqual({ released: true })
  })
})
