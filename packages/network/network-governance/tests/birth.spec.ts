/** The two-place birth: the root commits a child only against the host's reservation of its account, and records how commands entered. */
import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import { describe, expect, it } from 'vitest'
import {
  applyNetworkCommand,
  commandDigest,
  createNetwork,
  hostOf,
  parseDecision,
  parseEnvelope,
  reservationMessage,
  signMessage,
  type AccountException,
  type BirthOperation,
  type HostAccountId,
  type Initiation,
  type NetworkCommand,
  type NetworkEnvelope,
  type NetworkId,
  type ReservationTicket,
} from '../src/index.ts'
import { BIRTH_ACCOUNT, LATER, NOW, admissionHost, birth, command, create, failure, identity, join, network, newOpId, no, ok, perform, reservation, send, signed, ticket } from './harness.ts'

/** A birth ready to submit against a bound account, with the envelope the root verifies. */
interface Ready {
  readonly root: ReturnType<typeof identity>
  readonly state: ReturnType<typeof network>
  readonly op: BirthOperation
  readonly value: NetworkCommand
  readonly reserved: ReservationTicket
  readonly envelope: NetworkEnvelope
}

function ready(): Ready {
  const root = identity()
  const op = birth(root.nodeId, identity())
  const state = network(root)
  const value = command(state, root, op)
  const reserved = reservation(state, value, op)
  return { root, state, op, value, reserved, envelope: signed(root, value, reserved) }
}

/** One free instance an approval keeps running. */
function kept(): AccountException {
  const who = identity()
  return { instanceId: who.nodeId, identityKey: who.publicKey, canonicalHome: '/srv/agents/free', launchId: '7:boot' }
}

describe('a birth against its host reservation', () => {
  it('commits once the bound host reserved exactly this command, and records the reservation and the kept exceptions', () => {
    const root = identity()
    const exception = kept()
    const { state } = perform(network(root), root, birth(root.nodeId, identity(), { freeExceptions: [exception] }))
    expect(hostOf(state, BIRTH_ACCOUNT)).toMatchObject({ hostKey: admissionHost().publicKey, boundRevision: 0 })
    expect(state.decisions[0]?.delta).toMatchObject({ kind: 'admission.opened', exceptions: [exception], reservation: { hostGeneration: 'boot-1' } })
    expect(state.decisions[0]?.delta).not.toHaveProperty('reservation.signatures')
  })

  it('refuses a birth without a reservation, on an account whose host is not bound, and once the reservation expired', () => {
    const { root, state, value, envelope } = ready()
    expect(no(applyNetworkCommand(state, signed(root, value), NOW))).toMatchObject({ reason: 'INVALID_PROOF', detail: 'a birth carries no host reservation' })
    const elsewhere = birth(root.nodeId, identity(), { hostAccountId: brandString<HostAccountId>('uid:4242') })
    const unbound = network(root)
    const draft = command(unbound, root, elsewhere)
    expect(no(applyNetworkCommand(unbound, signed(root, draft, reservation(unbound, draft, elsewhere)), NOW)).reason).toBe('NOT_FOUND')
    expect(no(applyNetworkCommand(state, envelope, LATER))).toMatchObject({ reason: 'EXPIRED', retry: 'never' })
    expect(revisionLength(state)).toBe(0)
  })

  it('refuses a reservation that is not the bound host\'s signature over exactly this birth', () => {
    const { state, envelope, reserved } = ready()
    const stranger = identity()
    const { reservation: held } = reserved
    const forged = {
      ...envelope,
      reservation: { reservation: held, signature: signMessage(stranger.privateKeyPem, reservationMessage(held)) },
    }
    expect(no(applyNetworkCommand(state, forged, NOW)).reason).toBe('INVALID_PROOF')
    for (const change of [
      { networkId: brandString<NetworkId>(randomUUID()) },
      { opId: newOpId() },
      { actorId: stranger.nodeId },
      { childId: stranger.nodeId },
      { childKey: stranger.publicKey },
      { hostAccountId: brandString<HostAccountId>('uid:4242') },
      { parentKey: stranger.publicKey },
      { rootKey: stranger.publicKey },
      { rootId: stranger.nodeId },
      { commandDigest: 'AAAA' },
    ]) {
      const altered = ticket({ ...held, ...change })
      expect(no(applyNetworkCommand(state, { ...envelope, reservation: altered }, NOW)).reason).toBe('INVALID_PROOF')
    }
  })

  it('does not let a birth count itself among its own exceptions', () => {
    const root = identity()
    const child = identity()
    const own = { instanceId: child.nodeId, identityKey: child.publicKey, canonicalHome: '/srv/agents/managed', launchId: '1:boot' }
    expect(no(send(network(root), root, birth(root.nodeId, child, { freeExceptions: [own] }))).reason).toBe('INVALID_COMMAND')
  })
})

function revisionLength(state: ReturnType<typeof network>): number {
  return state.decisions.length
}

describe('binding a host admission service', () => {
  it('is the root\'s own decision, one binding per account, and a later binding rotates the key', () => {
    const root = identity()
    // A network whose owner registered no host at creation honors none until the root binds one.
    const bare = createNetwork({ networkId: brandString<NetworkId>(randomUUID()), rootId: root.nodeId, rootKey: root.publicKey, hostAccountId: brandString<HostAccountId>('uid:7') })
    expect(bare.hosts).toEqual([])
    expect(bare.network.hosts).toEqual([])
    const child = identity()
    const base = create(network(root), root, child)
    const successor = identity()
    expect(no(send(base.state, child, { type: 'host.bind', hostAccountId: BIRTH_ACCOUNT, hostKey: successor.publicKey })).reason).toBe('DENIED')
    const rotated = ok(send(base.state, root, { type: 'host.bind', hostAccountId: BIRTH_ACCOUNT, hostKey: successor.publicKey }))
    expect(rotated.hosts).toHaveLength(1)
    expect(hostOf(rotated, BIRTH_ACCOUNT)).toMatchObject({ hostKey: successor.publicKey, boundRevision: 2 })
    expect(rotated.network.hosts).toEqual([{ hostAccountId: BIRTH_ACCOUNT, hostKey: admissionHost().publicKey }])
    const op = birth(root.nodeId, identity())
    const value = command(rotated, root, op)
    expect(no(applyNetworkCommand(rotated, signed(root, value, reservation(rotated, value, op)), NOW)).reason).toBe('INVALID_PROOF')
    const fresh = birth(root.nodeId, identity(), { hostAccountId: brandString<HostAccountId>('uid:4242') })
    const elsewhere = command(rotated, root, fresh)
    expect(no(applyNetworkCommand(rotated, signed(root, elsewhere, reservation(rotated, elsewhere, fresh)), NOW)).reason).toBe('NOT_FOUND')
    expect(rotated.decisions[1]).toMatchObject({
      operation: 'host.bind', subject: BIRTH_ACCOUNT, recipients: [root.nodeId], basis: 'root',
      delta: { kind: 'host.bound', host: { hostAccountId: BIRTH_ACCOUNT, hostKey: successor.publicKey, boundRevision: 2 } },
    })
  })
})

describe('sealing an operation id', () => {
  it('lets the abort and the operation race, and whichever commits first keeps the other out', () => {
    const { root, state, value, reserved } = ready()
    const abort = command(state, root, { type: 'op.abort', reason: 'cancelled' }, { opId: value.opId })
    const sealed = ok(applyNetworkCommand(state, signed(root, abort), NOW))
    expect(sealed.decisions[0]).toMatchObject({
      operation: 'op.abort', subject: value.opId, recipients: [root.nodeId], reason: 'cancelled', affectedIds: [value.opId], delta: { kind: 'op.aborted', opId: value.opId },
    })
    expect(sealed.nodes).toEqual(state.nodes)
    expect(no(applyNetworkCommand(sealed, signed(root, value, reserved), NOW)).reason).toBe('OP_ID_CONFLICT')
    const committed = ok(applyNetworkCommand(state, signed(root, value, reserved), NOW))
    expect(no(applyNetworkCommand(committed, signed(root, abort), NOW)).reason).toBe('OP_ID_CONFLICT')
    const replay = applyNetworkCommand(sealed, signed(root, abort), NOW)
    expect(replay).toMatchObject({ ok: true, replayed: true, receipt: { opId: value.opId, revision: 1 } })
  })

  it('records when each decision committed and how its command entered', () => {
    const { root, value } = ready()
    const born = ok(send(network(root), root, birth(root.nodeId, identity())))
    const inside = command(born, root, { type: 'op.abort', reason: 'run' }, { initiation: { entry: 'session', session: { id: 's-1', seq: 42 } } })
    const done = ok(applyNetworkCommand(born, signed(root, inside), NOW + 5))
    expect(done.decisions[0]).toMatchObject({ operation: 'child.create', committedAt: NOW, initiation: { entry: 'caller' } })
    expect(done.decisions[1]).toMatchObject({ committedAt: NOW + 5, initiation: { entry: 'session', session: { id: 's-1', seq: 42 } } })
    expect(parseDecision(JSON.parse(JSON.stringify(done.decisions[1])))).toEqual(done.decisions[1])
    expect(commandDigest({ ...value, initiation: { entry: 'session', session: { id: 's-1', seq: 42 } } })).not.toBe(commandDigest(value))
  })

  it('refuses an initiation that names no session for a session entry, one for a caller, or no known entry', () => {
    const { root, state } = ready()
    const draft = command(state, root, { type: 'op.abort', reason: 'x' })
    const wire = (initiation: unknown) => JSON.parse(JSON.stringify({ ...draft, initiation })) as NetworkCommand
    for (const initiation of [{ entry: 'session' }, { entry: 'caller', session: { id: 's-1', seq: 1 } }, { entry: 'agent' }, undefined]) {
      expect(failure(() => parseEnvelope(signed(root, wire(initiation)))).reason).toBe('INVALID_COMMAND')
    }
    expect(parseEnvelope(signed(root, wire({ entry: 'session', session: { id: 's-1', seq: 0 } })))).toMatchObject({ command: { initiation: { entry: 'session', session: { id: 's-1', seq: 0 } } } })
  })

  it('carries the principal a caller entry boundary authenticated into the signed command and the decision', () => {
    const { root, state, value } = ready()
    const caller: Initiation = { entry: 'caller', caller: { principal: 'uid:1000', auth: 'home-lease' } }
    const parsed = parseEnvelope(signed(root, command(state, root, { type: 'op.abort', reason: 'x' }, { initiation: caller })))
    expect(parsed.command.initiation).toEqual(caller)
    const done = ok(applyNetworkCommand(state, signed(root, command(state, root, { type: 'op.abort', reason: 'x' }, { initiation: caller })), NOW))
    expect(done.decisions[0]?.initiation).toEqual(caller)
    expect(parseDecision(JSON.parse(JSON.stringify(done.decisions[0])) as unknown)).toEqual(done.decisions[0])
    // The principal is part of what the signature covers.
    expect(commandDigest({ ...value, initiation: caller })).not.toBe(commandDigest({ ...value, initiation: { entry: 'caller' } }))
  })

  it('refuses a caller description that is malformed, unbounded, or rides a session entry', () => {
    const { root, state } = ready()
    const draft = command(state, root, { type: 'op.abort', reason: 'x' })
    const wire = (initiation: unknown) => JSON.parse(JSON.stringify({ ...draft, initiation })) as NetworkCommand
    const sound = { principal: 'uid:1000', auth: 'home-lease' }
    for (const initiation of [
      { entry: 'session', session: { id: 's-1', seq: 1 }, caller: sound },
      { entry: 'caller', caller: 'uid:1000' },
      { entry: 'caller', caller: { principal: 'uid:1000' } },
      { entry: 'caller', caller: { ...sound, extra: 1 } },
      { entry: 'caller', caller: { ...sound, principal: '' } },
      { entry: 'caller', caller: { ...sound, auth: 'a'.repeat(65) } },
      { entry: 'caller', caller: { ...sound, principal: 'uid 1000' } },
    ]) {
      expect(failure(() => parseEnvelope(signed(root, wire(initiation)))).reason).toBe('INVALID_COMMAND')
    }
  })
})

describe('the exceptions an approval keeps', () => {
  it('travel with a join and are part of what the joining endpoint consents to', () => {
    const root = identity()
    const outsider = identity()
    const base = network(root)
    const exception = kept()
    const op = join(base, root, root, outsider, { freeExceptions: [exception] })
    const { state } = perform(base, root, op)
    expect(state.decisions[0]?.delta).toMatchObject({ kind: 'admission.opened', node: { nodeId: outsider.nodeId }, exceptions: [exception] })
    const edited = command(base, root, { ...op, freeExceptions: [] })
    expect(no(applyNetworkCommand(base, signed(root, edited), NOW)).reason).toBe('INVALID_PROOF')
  })
})
