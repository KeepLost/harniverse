/**
 * The enrollment sequences over ports that record every call: the order of the calls is the contract, and each answer of
 * the root and each failure of the host maps to one outcome.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  applyNetworkCommand,
  callerInitiation,
  commandDigest,
  commandMessage,
  decisionMessage,
  enrollBirth,
  enrollJoin,
  enrollMerge,
  revisionOf,
  signMessage,
  subtreeHandoverMessage,
  treeSnapshot,
  type AccountException,
  type BirthPlan,
  type JoinOperation,
  type JoinPlan,
  type JoinRequest,
  type NetworkEnvelope,
  type NetworkOpId,
  type NetworkOperation,
  type NetworkRejection,
  type NetworkState,
  type ReservationTicket,
  type ReserveRequest,
  type RootPort,
  type SignedDecision,
  type SlotPort,
  type SlotRefusal,
  type SubtreeHandover,
} from '../src/index.ts'
import {
  BIRTH_ACCOUNT, LATER, NOW, approve, create, detach, identity, joined, network, newAdmissionId, newEdgeId, newOpId,
  perform, sole, ticket, withHost, type Identity,
} from './harness.ts'

type SlotCall = 'reserve' | 'activate' | 'abort' | 'prepareJoin' | 'confirmJoin' | 'release'

/** A rejection a scripted call throws as given. */
type Rejection = { readonly rejects: unknown }

/** How one scripted host call fails: a typed refusal, a transport failure, or any other rejection. */
type Failure = 'refuse' | 'fail' | Rejection

/** How one scripted submission fails on the wire: `drop` never reaches the root, `lose` commits but its answer is lost. */
type Cue = { readonly drop: true } | { readonly lose: true } | { readonly refuse: NetworkRejection } | { readonly replay: true }

/** What the root does differently with one submission, by submission; an absent entry lets the reducer answer. */
type RootScript = { readonly cues?: readonly (Cue | undefined)[]; readonly committedFails?: boolean }

/** The typed refusal a scripted host answers. */
const REFUSAL: SlotRefusal = { reason: 'DENIED', detail: 'a scripted refusal', retry: 'never' }

/** The message of every scripted wire failure. */
const OFFLINE = 'the connection was reset'

/** The origin a network's root serves its control channel on, as the authoring instance knows it. */
const CONTROL_ORIGIN = 'https://root.example:8443'

/** An in-memory host: every call in order, what each call took, and the calls a script fails. */
function fakeSlot(failures: Partial<Record<SlotCall, Failure>> = {}, calls: string[] = []) {
  const requests: ReserveRequest[] = []
  const tickets: ReservationTicket[] = []
  const activated: [ReservationTicket, SignedDecision][] = []
  const aborted: ReservationTicket[] = []
  const joins: JoinRequest[] = []
  const confirmed: SignedDecision[] = []
  const released: SignedDecision[] = []
  const enter = async (call: SlotCall): Promise<void> => {
    calls.push(call)
    const failure = failures[call]
    if (failure === 'refuse') throw REFUSAL
    if (failure === 'fail') throw new Error(OFFLINE)
    if (failure !== undefined) throw failure.rejects
  }
  const slot: SlotPort = {
    async reserve(request) {
      await enter('reserve')
      requests.push(request)
      // The ticket binds the digest the request named: the root verifies it against the submitted command.
      const minted = ticket({
        reservationId: randomUUID(),
        networkId: request.networkId,
        opId: request.opId,
        actorId: request.actorId,
        parentKey: request.parentKey,
        rootId: request.rootId,
        rootKey: request.rootKey,
        commandDigest: request.commandDigest,
        childId: request.childId,
        childKey: request.childKey,
        hostAccountId: request.hostAccountId,
        canonicalHome: request.canonicalHome,
        runningSetDigest: 'AAAA',
        hostGeneration: 'boot-1',
        expiresAt: LATER,
      })
      tickets.push(minted)
      return minted
    },
    async activate(minted, decision) {
      await enter('activate')
      activated.push([minted, decision])
    },
    async abort(minted) {
      await enter('abort')
      aborted.push(minted)
    },
    async prepareJoin(request) {
      await enter('prepareJoin')
      joins.push(request)
    },
    async confirmJoin(decision) {
      await enter('confirmJoin')
      confirmed.push(decision)
    },
    async release(decision) {
      await enter('release')
      released.push(decision)
    },
  }
  return { slot, requests, tickets, activated, aborted, joins, confirmed, released }
}

/**
 * An in-memory root over the pure reducer: it verifies every envelope, commits, and signs what it commits.
 * A script drops or loses a submission, answers a rejection in the root's place, or fails the lookup by operation id.
 */
function fakeRoot(state: NetworkState, root: Identity, script: RootScript = {}, calls: string[] = []) {
  const envelopes: NetworkEnvelope[] = []
  const records = new Map<NetworkOpId, SignedDecision>()
  const port: RootPort = {
    async apply(envelope) {
      calls.push('apply')
      envelopes.push(envelope)
      const cue = script.cues?.[envelopes.length - 1]
      if (cue !== undefined && 'drop' in cue) throw new Error(OFFLINE)
      if (cue !== undefined && 'refuse' in cue) return { ok: false, rejection: cue.refuse }
      const outcome = applyNetworkCommand(state, envelope, NOW)
      if (!outcome.ok) return { ok: false, rejection: outcome.rejection }
      state = outcome.state
      const decision = state.decisions.find(record => record.opId === envelope.command.opId)
      if (decision === undefined) throw new Error('the committed command appended no decision')
      const record = { decision, signature: signMessage(root.privateKeyPem, decisionMessage(decision)) }
      records.set(decision.opId, record)
      if (cue !== undefined && 'lose' in cue) throw new Error(OFFLINE)
      return { ok: true, replayed: outcome.replayed || (cue !== undefined && 'replay' in cue), receipt: outcome.receipt, record }
    },
    async committed(opId) {
      calls.push('committed')
      if (script.committedFails === true) throw new Error(OFFLINE)
      return records.get(opId)
    },
  }
  return { port, envelopes, records, state: () => state }
}

/** The fields a birth and a join share here: read against the state's current revision and signed by `who`. */
function planOf(state: NetworkState, root: Identity, parent: Identity, child: Identity, who: Identity, signatures: string[]) {
  return {
    networkId: state.network.networkId,
    rootId: root.nodeId,
    rootKey: root.publicKey,
    revision: revisionOf(state),
    opId: newOpId(),
    edgeId: newEdgeId(),
    admissionId: newAdmissionId(),
    parent: { nodeId: parent.nodeId, publicKey: parent.publicKey },
    child: { nodeId: child.nodeId, publicKey: child.publicKey },
    hostAccountId: BIRTH_ACCOUNT,
    canonicalHome: '/srv/agents/managed',
    basis: 'root' as const,
    approvals: [],
    freeExceptions: [],
    initiation: callerInitiation(),
    sign: async (message: string) => {
      signatures.push(message)
      return signMessage(who.privateKeyPem, message)
    },
  }
}

/** A birth its tree's root authors against a free account; `init` replaces the fields a scenario varies. */
function birth(init: Partial<BirthPlan> = {}) {
  const root = identity()
  const signatures: string[] = []
  const base = network(root)
  const plan: BirthPlan = { ...planOf(base, root, root, identity(), root, signatures), parentDeath: 'survive', ...init }
  return { root, base, plan, signatures }
}

/** A `child.join` operation as the plan submits it, for the endpoint that does not sign to consent to. */
function joinPlan(
  state: NetworkState, root: Identity, parent: Identity, child: Identity, signer: 'parent' | 'child', signatures: string[],
  consentExpiresAt: number = LATER,
): JoinPlan {
  const who = signer === 'parent' ? parent : child
  const fields = planOf(state, root, parent, child, who, signatures)
  const draft: JoinOperation = {
    type: 'child.join',
    edgeId: fields.edgeId,
    admissionId: fields.admissionId,
    parent: parent.nodeId,
    child: child.nodeId,
    childKey: child.publicKey,
    hostAccountId: fields.hostAccountId,
    basis: fields.basis,
    consent: { approverId: root.nodeId, role: 'approver', expiresAt: LATER, signature: '' },
    approvals: [],
    freeExceptions: fields.freeExceptions,
  }
  const role = signer === 'parent' ? 'child' : 'parent'
  const consent = approve(signer === 'parent' ? child : parent, state, draft, role, consentExpiresAt)
  return { ...fields, signer, consent, expectedLaunches: [] }
}

/** A join its tree's root authors, bringing a fresh identity under it. */
function aJoin(consentExpiresAt: number = LATER) {
  const root = identity()
  const signatures: string[] = []
  const base = network(root)
  return { root, base, signatures, plan: joinPlan(base, root, root, identity(), 'parent', signatures, consentExpiresAt) }
}

/** One free instance an approval keeps running under the account. */
function keptRunning(): AccountException {
  const who = identity()
  return { instanceId: who.nodeId, identityKey: who.publicKey, canonicalHome: '/srv/agents/free', launchId: '7:boot' }
}

/** A birth a parent that holds no rule authors, so the root refuses it; `init` replaces the fields a scenario varies. */
function refusedBirth(init: Partial<BirthPlan> = {}) {
  const root = identity()
  const parent = identity()
  const child = identity()
  const signatures: string[] = []
  const base = create(network(root), root, parent).state
  const plan: BirthPlan = { ...planOf(base, root, parent, child, parent, signatures), parentDeath: 'survive', ...init }
  return { root, base, plan, signatures }
}

describe('a birth', () => {
  it('reserves the account, submits the signed command against the reservation, and activates the slot with the committed record', async () => {
    const kept = keptRunning()
    const { root, base, plan, signatures } = birth({ freeExceptions: [kept] })
    const calls: string[] = []
    const authority = fakeRoot(base, root, {}, calls)
    const host = fakeSlot({}, calls)
    const result = await enrollBirth(authority.port, host.slot, plan)
    const envelope = sole(authority.envelopes)
    const record = authority.records.get(plan.opId)
    const minted = sole(host.tickets)
    expect(result).toEqual({
      kind: 'born',
      receipt: { opId: plan.opId, revision: 1, affectedIds: [plan.child.nodeId, plan.edgeId, plan.admissionId] },
      record,
    })
    expect(calls).toEqual(['reserve', 'apply', 'activate'])
    expect(sole(host.requests)).toEqual({
      hostAccountId: BIRTH_ACCOUNT,
      networkId: plan.networkId,
      rootId: root.nodeId,
      opId: plan.opId,
      actorId: root.nodeId,
      parentKey: root.publicKey,
      rootKey: root.publicKey,
      commandDigest: commandDigest(envelope.command),
      childId: plan.child.nodeId,
      childKey: plan.child.publicKey,
      canonicalHome: '/srv/agents/managed',
      freeExceptions: [kept],
    })
    expect(signatures).toEqual([commandMessage(envelope.command)])
    expect(envelope).toEqual({
      command: {
        v: 1,
        networkId: plan.networkId,
        opId: plan.opId,
        expectedRevision: 0,
        actorId: root.nodeId,
        audience: plan.networkId,
        initiation: { entry: 'caller' },
        operation: {
          type: 'child.create',
          edgeId: plan.edgeId,
          admissionId: plan.admissionId,
          parent: root.nodeId,
          child: plan.child.nodeId,
          childKey: plan.child.publicKey,
          hostAccountId: BIRTH_ACCOUNT,
          parentDeath: 'survive',
          basis: 'root',
          approvals: [],
          freeExceptions: [kept],
        },
      },
      proof: { signature: expect.stringMatching(/^[A-Za-z0-9_-]+$/u) as string },
      reservation: minted,
    })
    expect(host.activated).toEqual([[minted, record]])
    expect(host.activated[0]?.[1]).toBe(record)
  })

  it('hands the root\'s control origin to the host with the reservation, unchanged, and keeps it out of the command', async () => {
    const withOrigin = birth({ controlOrigin: CONTROL_ORIGIN })
    const authority = fakeRoot(withOrigin.base, withOrigin.root)
    const host = fakeSlot()
    expect(await enrollBirth(authority.port, host.slot, withOrigin.plan)).toMatchObject({ kind: 'born' })
    // The host learns the origin exactly as the plan named it; nothing that reaches the root carries it.
    expect(sole(host.requests).controlOrigin).toBe(CONTROL_ORIGIN)
    expect(sole(authority.envelopes).command).not.toHaveProperty('controlOrigin')
    expect(JSON.stringify(sole(authority.envelopes))).not.toContain(CONTROL_ORIGIN)
    const bare = birth()
    const bareHost = fakeSlot()
    expect(await enrollBirth(fakeRoot(bare.base, bare.root).port, bareHost.slot, bare.plan)).toMatchObject({ kind: 'born' })
    // A plan that carries no origin leaves the member out: the host is told nothing about one.
    expect(Object.keys(sole(bareHost.requests))).not.toContain('controlOrigin')
  })

  it('activates the slot on a replayed answer as well', async () => {
    const { root, base, plan } = birth()
    const calls: string[] = []
    const authority = fakeRoot(base, root, { cues: [{ replay: true }] }, calls)
    const host = fakeSlot({}, calls)
    const result = await enrollBirth(authority.port, host.slot, plan)
    expect(result).toMatchObject({ kind: 'born', record: authority.records.get(plan.opId) })
    expect(calls).toEqual(['reserve', 'apply', 'activate'])
    expect(host.activated).toHaveLength(1)
  })

  it('releases the reservation on a stale revision without sealing anything, and reports the revision the root observed', async () => {
    const { root, base, plan } = birth()
    // Another decision committed after the author read revision zero.
    const moved = create(base, root, identity()).state
    const calls: string[] = []
    const authority = fakeRoot(moved, root, {}, calls)
    const host = fakeSlot({}, calls)
    const result = await enrollBirth(authority.port, host.slot, plan)
    expect(result).toEqual({ kind: 'stale', observedRevision: 1 })
    expect(calls).toEqual(['reserve', 'apply', 'abort'])
    expect(host.aborted).toEqual([sole(authority.envelopes).reservation])
    expect(authority.envelopes).toHaveLength(1)
    expect(authority.state().decisions).toHaveLength(1)
  })

  it('answers a stale revision as the root reported it, even when the rejection names none', async () => {
    const { root, base, plan } = birth()
    const stale: NetworkRejection = { reason: 'STALE_REVISION', retry: 'refresh', detail: 'the author read an older revision', opId: plan.opId }
    const authority = fakeRoot(base, root, { cues: [{ refuse: stale }] })
    const host = fakeSlot()
    expect(await enrollBirth(authority.port, host.slot, plan)).toEqual({ kind: 'stale', observedRevision: undefined })
    expect(host.aborted).toHaveLength(1)
    expect(authority.envelopes).toHaveLength(1)
  })

  it('seals a refused operation id under the same actor before it releases the reservation, so nothing commits under it afterwards', async () => {
    const { root, base, plan, signatures } = refusedBirth({
      parentDeath: 'cascade',
      initiation: { entry: 'session', session: { id: 's-1', seq: 7 } },
    })
    const calls: string[] = []
    const authority = fakeRoot(base, root, {}, calls)
    const host = fakeSlot({}, calls)
    const result = await enrollBirth(authority.port, host.slot, plan)
    expect(result).toMatchObject({ kind: 'refused', rejection: { reason: 'DENIED', opId: plan.opId }, sealed: true })
    expect(calls).toEqual(['reserve', 'apply', 'apply', 'abort'])
    expect(authority.envelopes).toHaveLength(2)
    const [submitted, seal] = authority.envelopes
    expect(submitted!.command).toMatchObject({ actorId: plan.parent.nodeId, initiation: plan.initiation, operation: { parentDeath: 'cascade' } })
    expect(seal!.command).toMatchObject({
      opId: plan.opId,
      expectedRevision: plan.revision,
      actorId: plan.parent.nodeId,
      audience: plan.networkId,
      initiation: plan.initiation,
      operation: { type: 'op.abort', reason: 'the root refused this operation: DENIED' },
    })
    expect(seal).not.toHaveProperty('reservation')
    expect(signatures).toEqual([commandMessage(submitted!.command), commandMessage(seal!.command)])
    expect(host.aborted).toEqual([submitted!.reservation])
    expect(host.activated).toEqual([])
    expect(authority.state().decisions.map(decision => decision.operation)).toEqual(['child.create', 'op.abort'])
    // The seal stands: the refused command can no longer commit under that operation id.
    expect(applyNetworkCommand(authority.state(), submitted!, NOW)).toMatchObject({ ok: false, rejection: { reason: 'OP_ID_CONFLICT' } })
  })

  it('reports a seal the root did not commit and releases the reservation all the same', async () => {
    const { root, base, plan } = refusedBirth()
    const sealedAlready: NetworkRejection = { reason: 'OP_ID_CONFLICT', retry: 'never', detail: 'sealed already', opId: plan.opId }
    const scripts: readonly RootScript[] = [{ cues: [undefined, { drop: true }] }, { cues: [undefined, { refuse: sealedAlready }] }]
    for (const script of scripts) {
      const calls: string[] = []
      const authority = fakeRoot(base, root, script, calls)
      const host = fakeSlot({}, calls)
      const result = await enrollBirth(authority.port, host.slot, plan)
      expect(result).toMatchObject({ kind: 'refused', rejection: { reason: 'DENIED' }, sealed: false })
      expect(calls).toEqual(['reserve', 'apply', 'apply', 'abort'])
      expect(host.aborted).toHaveLength(1)
    }
  })

  it('activates against the record the root committed when the answer to the submission was lost', async () => {
    const { root, base, plan } = birth()
    const calls: string[] = []
    const authority = fakeRoot(base, root, { cues: [{ lose: true }] }, calls)
    const host = fakeSlot({}, calls)
    const result = await enrollBirth(authority.port, host.slot, plan)
    const record = authority.records.get(plan.opId)
    expect(result).toEqual({ kind: 'born', receipt: { opId: plan.opId, revision: 1, affectedIds: record?.decision.affectedIds }, record })
    expect(calls).toEqual(['reserve', 'apply', 'committed', 'activate'])
    expect(host.activated).toEqual([[sole(authority.envelopes).reservation, record]])
  })

  it('answers unknown and leaves the reservation alone when nothing reached the root, even when the root cannot be asked', async () => {
    const { root, base, plan } = birth()
    const scripts: readonly RootScript[] = [{ cues: [{ drop: true }] }, { cues: [{ drop: true }], committedFails: true }]
    for (const script of scripts) {
      const calls: string[] = []
      const authority = fakeRoot(base, root, script, calls)
      const host = fakeSlot({}, calls)
      expect(await enrollBirth(authority.port, host.slot, plan)).toEqual({ kind: 'unknown', committed: false })
      expect(calls).toEqual(['reserve', 'apply', 'committed'])
      expect(host.aborted).toEqual([])
      expect(host.activated).toEqual([])
    }
  })

  it('answers a committed birth whose activation the host refused: the network holds it and the reservation is not released', async () => {
    const { root, base, plan } = birth()
    const authority = fakeRoot(base, root)
    const host = fakeSlot({ activate: 'refuse' })
    const result = await enrollBirth(authority.port, host.slot, plan)
    expect(result).toMatchObject({ kind: 'committed', record: authority.records.get(plan.opId), refusal: REFUSAL })
    expect(authority.state().nodes.map(node => node.nodeId)).toContain(plan.child.nodeId)
    expect(host.aborted).toEqual([])
  })

  it('takes a host refusal from the rejection itself or from an error exposing it, and from nothing else', async () => {
    const lapsed: SlotRefusal = { reason: 'RESERVATION_ABORTED', detail: 'the reservation is no longer pending', retry: 'never' }
    const bare: SlotRefusal = { reason: 'DENIED', detail: 'a bare refusal', retry: 'never' }
    const cases: readonly [Rejection, SlotRefusal | undefined][] = [
      [{ rejects: bare }, bare],
      [{ rejects: lapsed }, lapsed],
      [{ rejects: Object.assign(new Error('host admission: RESERVATION_ABORTED'), { rejection: lapsed }) }, lapsed],
      [{ rejects: new Error('the host admission socket is unreachable') }, undefined],
      [{ rejects: Object.assign(new Error('an odd error'), { rejection: 'not a refusal' }) }, undefined],
      [{ rejects: 'a bare string' }, undefined],
      [{ rejects: null }, undefined],
      [{ rejects: { reason: 1, detail: 'x', retry: 'never' } }, undefined],
      [{ rejects: { reason: 'DENIED', detail: 2, retry: 'never' } }, undefined],
      [{ rejects: { reason: 'DENIED', detail: 'x' } }, undefined],
    ]
    for (const [failure, refusal] of cases) {
      const { root, base, plan } = birth()
      const authority = fakeRoot(base, root)
      const pending = enrollBirth(authority.port, fakeSlot({ activate: failure }).slot, plan)
      if (refusal === undefined) {
        await expect(pending).rejects.toBe(failure.rejects)
      } else {
        expect(await pending).toMatchObject({ kind: 'committed', record: authority.records.get(plan.opId), refusal })
      }
    }
  })

  it('rejects when the activation fails on the wire: the birth is committed and only the caller can reconcile', async () => {
    const { root, base, plan } = birth()
    const authority = fakeRoot(base, root)
    const host = fakeSlot({ activate: 'fail' })
    await expect(enrollBirth(authority.port, host.slot, plan)).rejects.toThrow(OFFLINE)
    expect(authority.state().decisions).toHaveLength(1)
  })

  it('rejects with the host\'s refusal when the account cannot be reserved, before anything is submitted', async () => {
    const { root, base, plan } = birth()
    const authority = fakeRoot(base, root)
    await expect(enrollBirth(authority.port, fakeSlot({ reserve: 'refuse' }).slot, plan)).rejects.toBe(REFUSAL)
    expect(authority.envelopes).toEqual([])
  })

  it('hands the derived operation to the plan\'s record hook before it signs anything, under the plan\'s operation id', async () => {
    const { root, base, plan, signatures } = birth()
    const calls: string[] = []
    const authority = fakeRoot(base, root, {}, calls)
    const host = fakeSlot({}, calls)
    const recorded: [NetworkOperation, NetworkOpId][] = []
    const result = await enrollBirth(authority.port, host.slot, {
      ...plan,
      record: async (operation, opId) => { calls.push('record'); recorded.push([operation, opId]) },
      sign: async (message) => { calls.push('sign'); signatures.push(message); return signMessage(root.privateKeyPem, message) },
    })
    expect(result).toMatchObject({ kind: 'born' })
    expect(recorded).toEqual([[sole(authority.envelopes).command.operation, plan.opId]])
    expect(recorded[0]?.[0]).toMatchObject({ type: 'child.create', parent: root.nodeId, child: plan.child.nodeId })
    expect(calls).toEqual(['record', 'sign', 'reserve', 'apply', 'activate'])
  })

  it('ends with no answer when the record hook rejects: nothing is signed, reserved, or submitted', async () => {
    const { root, base, plan, signatures } = birth()
    const calls: string[] = []
    const authority = fakeRoot(base, root, {}, calls)
    const host = fakeSlot({}, calls)
    const refusal = new Error('ENTRY_LOG_UNAVAILABLE: the entry log medium is full')
    await expect(enrollBirth(authority.port, host.slot, { ...plan, record: async () => { throw refusal } })).rejects.toBe(refusal)
    expect(signatures).toEqual([])
    expect(calls).toEqual([])
    expect(host.tickets).toEqual([])
    expect(authority.envelopes).toEqual([])
  })
})

describe('a join', () => {
  it('places the account, submits the signed command, and confirms the slot with the committed record', async () => {
    const { root, base, plan, signatures } = aJoin()
    const calls: string[] = []
    const authority = fakeRoot(base, root, {}, calls)
    const host = fakeSlot({}, calls)
    const result = await enrollJoin(authority.port, host.slot, plan)
    const envelope = sole(authority.envelopes)
    const record = authority.records.get(plan.opId)
    expect(result).toMatchObject({ kind: 'joined', receipt: { opId: plan.opId, revision: 1 }, record })
    expect(calls).toEqual(['prepareJoin', 'apply', 'confirmJoin'])
    expect(sole(host.joins)).toEqual({
      placeholder: {
        hostAccountId: BIRTH_ACCOUNT,
        networkId: plan.networkId,
        rootId: root.nodeId,
        instanceId: plan.child.nodeId,
        identityKey: plan.child.publicKey,
        canonicalHome: '/srv/agents/managed',
        parentId: root.nodeId,
        parentKey: root.publicKey,
        rootKey: root.publicKey,
      },
      expectedLaunches: [],
      freeExceptions: [],
      opId: plan.opId,
    })
    expect(signatures).toEqual([commandMessage(envelope.command)])
    expect(envelope).toEqual({
      command: {
        v: 1,
        networkId: plan.networkId,
        opId: plan.opId,
        expectedRevision: 0,
        actorId: root.nodeId,
        audience: plan.networkId,
        initiation: { entry: 'caller' },
        operation: {
          type: 'child.join',
          edgeId: plan.edgeId,
          admissionId: plan.admissionId,
          parent: root.nodeId,
          child: plan.child.nodeId,
          childKey: plan.child.publicKey,
          hostAccountId: BIRTH_ACCOUNT,
          basis: 'root',
          consent: plan.consent,
          approvals: [],
          freeExceptions: [],
        },
      },
      proof: { signature: expect.stringMatching(/^[A-Za-z0-9_-]+$/u) as string },
    })
    expect(host.confirmed).toEqual([record])
    expect(host.confirmed[0]).toBe(record)
  })

  it('hands the root\'s control origin to the host with the placed slot, unchanged, and keeps it out of the command', async () => {
    const withOrigin = aJoin()
    const plan: JoinPlan = { ...withOrigin.plan, controlOrigin: CONTROL_ORIGIN }
    const authority = fakeRoot(withOrigin.base, withOrigin.root)
    const host = fakeSlot()
    expect(await enrollJoin(authority.port, host.slot, plan)).toMatchObject({ kind: 'joined' })
    // The host learns the origin exactly as the plan named it; nothing that reaches the root carries it.
    expect(sole(host.joins)?.placeholder.controlOrigin).toBe(CONTROL_ORIGIN)
    expect(sole(authority.envelopes).command).not.toHaveProperty('controlOrigin')
    expect(JSON.stringify(sole(authority.envelopes))).not.toContain(CONTROL_ORIGIN)
    const bare = aJoin()
    const bareHost = fakeSlot()
    expect(await enrollJoin(fakeRoot(bare.base, bare.root).port, bareHost.slot, bare.plan)).toMatchObject({ kind: 'joined' })
    // A plan that carries no origin leaves the member out: the host is told nothing about one.
    expect(Object.keys(sole(bareHost.joins)?.placeholder ?? {})).not.toContain('controlOrigin')
  })

  it('lets the joining identity sign once it is registered, with the parent consenting', async () => {
    const { root, x, state: joinedState, edgeId } = joined()
    // x left the tree: still registered, detached, and free to join again.
    const left = perform(joinedState, x, detach(edgeId)).state
    const signatures: string[] = []
    const plan = joinPlan(left, root, root, x, 'child', signatures)
    const calls: string[] = []
    const authority = fakeRoot(left, root, {}, calls)
    const result = await enrollJoin(authority.port, fakeSlot({}, calls).slot, plan)
    const envelope = sole(authority.envelopes)
    expect(result).toMatchObject({ kind: 'joined' })
    expect(calls).toEqual(['prepareJoin', 'apply', 'confirmJoin'])
    expect(envelope.command.actorId).toBe(x.nodeId)
    expect(envelope.command.operation).toMatchObject({ type: 'child.join', consent: { approverId: root.nodeId, role: 'parent' } })
    expect(signatures).toEqual([commandMessage(envelope.command)])
  })

  it('seals a refused operation id under the same actor and releases the placed slot with that sealed record', async () => {
    // A consent that expired makes the root refuse the join.
    const { root, base, plan, signatures } = aJoin(NOW)
    const calls: string[] = []
    const authority = fakeRoot(base, root, {}, calls)
    const host = fakeSlot({}, calls)
    const result = await enrollJoin(authority.port, host.slot, plan)
    expect(result).toMatchObject({ kind: 'refused', rejection: { reason: 'EXPIRED', opId: plan.opId }, released: true })
    expect(calls).toEqual(['prepareJoin', 'apply', 'apply', 'release'])
    expect(authority.envelopes).toHaveLength(2)
    const [submitted, seal] = authority.envelopes
    expect(seal!.command).toMatchObject({
      opId: plan.opId,
      expectedRevision: plan.revision,
      actorId: root.nodeId,
      initiation: { entry: 'caller' },
      operation: { type: 'op.abort', reason: 'the root refused this operation: EXPIRED' },
    })
    const sealed = authority.records.get(plan.opId)
    expect(sealed?.decision).toMatchObject({ operation: 'op.abort', actor: root.nodeId, delta: { kind: 'op.aborted', opId: plan.opId } })
    expect(signatures).toEqual([commandMessage(submitted!.command), commandMessage(seal!.command)])
    expect(host.released).toEqual([sealed])
    expect(host.confirmed).toEqual([])
    // The seal stands: the refused command can no longer commit under that operation id.
    expect(applyNetworkCommand(authority.state(), submitted!, NOW)).toMatchObject({ ok: false, rejection: { reason: 'OP_ID_CONFLICT' } })
  })

  it('seals and releases on a stale revision too, against the revision the root observed', async () => {
    const { root, base, plan } = aJoin()
    // Another decision committed after the author read revision zero.
    const moved = create(base, root, identity()).state
    const calls: string[] = []
    const authority = fakeRoot(moved, root, {}, calls)
    const host = fakeSlot({}, calls)
    const result = await enrollJoin(authority.port, host.slot, plan)
    expect(result).toEqual({ kind: 'stale', observedRevision: 1 })
    expect(calls).toEqual(['prepareJoin', 'apply', 'apply', 'release'])
    expect(authority.envelopes[1]?.command).toMatchObject({
      opId: plan.opId,
      expectedRevision: 1,
      actorId: root.nodeId,
      operation: { type: 'op.abort', reason: 'the root refused this operation: STALE_REVISION' },
    })
    expect(host.released).toEqual([authority.records.get(plan.opId)])
    expect(host.confirmed).toEqual([])
  })

  it('confirms the slot against the record the root committed when the answer to the submission was lost', async () => {
    const { root, base, plan } = aJoin()
    const calls: string[] = []
    const authority = fakeRoot(base, root, { cues: [{ lose: true }] }, calls)
    const host = fakeSlot({}, calls)
    const result = await enrollJoin(authority.port, host.slot, plan)
    const record = authority.records.get(plan.opId)
    expect(result).toEqual({ kind: 'joined', receipt: { opId: plan.opId, revision: 1, affectedIds: record?.decision.affectedIds }, record })
    expect(calls).toEqual(['prepareJoin', 'apply', 'committed', 'confirmJoin'])
    expect(host.confirmed).toEqual([record])
  })

  it('answers unknown and leaves the slot placed when nothing reached the root, even when the root cannot be asked', async () => {
    const { root, base, plan } = aJoin()
    const scripts: readonly RootScript[] = [{ cues: [{ drop: true }] }, { cues: [{ drop: true }], committedFails: true }]
    for (const script of scripts) {
      const calls: string[] = []
      const authority = fakeRoot(base, root, script, calls)
      const host = fakeSlot({}, calls)
      expect(await enrollJoin(authority.port, host.slot, plan)).toEqual({ kind: 'unknown', committed: false })
      expect(calls).toEqual(['prepareJoin', 'apply', 'committed'])
      expect(host.released).toEqual([])
      expect(host.confirmed).toEqual([])
    }
  })

  it('answers a committed join whose confirmation the host refused: the network holds it and the slot is not released', async () => {
    const { root, base, plan } = aJoin()
    const authority = fakeRoot(base, root)
    const host = fakeSlot({ confirmJoin: 'refuse' })
    const result = await enrollJoin(authority.port, host.slot, plan)
    expect(result).toMatchObject({ kind: 'committed', record: authority.records.get(plan.opId), refusal: REFUSAL })
    expect(authority.state().edges.map(edge => edge.childId)).toContain(plan.child.nodeId)
    expect(host.released).toEqual([])
  })

  it('rejects when the confirmation fails on the wire: the join is committed and only the caller can reconcile', async () => {
    const { root, base, plan } = aJoin()
    const authority = fakeRoot(base, root)
    await expect(enrollJoin(authority.port, fakeSlot({ confirmJoin: 'fail' }).slot, plan)).rejects.toThrow(OFFLINE)
    expect(authority.state().decisions).toHaveLength(1)
  })

  it('reports a slot it could not give back: nothing reaches the host without a sealed record, and a failed release is not retried', async () => {
    const { root, base, plan } = aJoin(NOW)
    const sealedAlready: NetworkRejection = { reason: 'OP_ID_CONFLICT', retry: 'never', detail: 'sealed already', opId: plan.opId }
    const scenarios: readonly { readonly script: RootScript; readonly release?: Failure; readonly calls: readonly string[] }[] = [
      { script: { cues: [undefined, { drop: true }] }, calls: ['prepareJoin', 'apply', 'apply'] },
      { script: { cues: [undefined, { refuse: sealedAlready }] }, calls: ['prepareJoin', 'apply', 'apply'] },
      { script: {}, release: 'fail', calls: ['prepareJoin', 'apply', 'apply', 'release'] },
      { script: {}, release: 'refuse', calls: ['prepareJoin', 'apply', 'apply', 'release'] },
    ]
    for (const { script, release, calls: expected } of scenarios) {
      const calls: string[] = []
      const authority = fakeRoot(base, root, script, calls)
      const host = fakeSlot(release === undefined ? {} : { release }, calls)
      const result = await enrollJoin(authority.port, host.slot, plan)
      expect(result).toMatchObject({ kind: 'refused', rejection: { reason: 'EXPIRED' }, released: false })
      expect(calls).toEqual(expected)
    }
  })

  it('answers stale even when the release that follows its seal fails', async () => {
    const { root, base, plan } = aJoin()
    const moved = create(base, root, identity()).state
    const calls: string[] = []
    const authority = fakeRoot(moved, root, {}, calls)
    const host = fakeSlot({ release: 'fail' }, calls)
    expect(await enrollJoin(authority.port, host.slot, plan)).toEqual({ kind: 'stale', observedRevision: 1 })
    expect(calls).toEqual(['prepareJoin', 'apply', 'apply', 'release'])
  })

  it('rejects with the host\'s refusal when the account cannot be placed, before anything is submitted', async () => {
    const { root, base, plan } = aJoin()
    const authority = fakeRoot(base, root)
    await expect(enrollJoin(authority.port, fakeSlot({ prepareJoin: 'refuse' }).slot, plan)).rejects.toBe(REFUSAL)
    expect(authority.envelopes).toEqual([])
  })

  it('hands the derived operation to the plan\'s record hook before it signs anything, under the plan\'s operation id', async () => {
    const { root, base, plan, signatures } = aJoin()
    const calls: string[] = []
    const authority = fakeRoot(base, root, {}, calls)
    const host = fakeSlot({}, calls)
    const recorded: [NetworkOperation, NetworkOpId][] = []
    const result = await enrollJoin(authority.port, host.slot, {
      ...plan,
      record: async (operation, opId) => { calls.push('record'); recorded.push([operation, opId]) },
      sign: async (message) => { calls.push('sign'); signatures.push(message); return signMessage(root.privateKeyPem, message) },
    })
    expect(result).toMatchObject({ kind: 'joined' })
    expect(recorded).toEqual([[sole(authority.envelopes).command.operation, plan.opId]])
    expect(recorded[0]?.[0]).toMatchObject({ type: 'child.join', parent: root.nodeId, child: plan.child.nodeId })
    expect(calls).toEqual(['record', 'sign', 'prepareJoin', 'apply', 'confirmJoin'])
  })

  it('ends with no answer when the record hook rejects: nothing is signed, placed, or submitted', async () => {
    const { root, base, plan, signatures } = aJoin()
    const calls: string[] = []
    const authority = fakeRoot(base, root, {}, calls)
    const host = fakeSlot({}, calls)
    const refusal = new Error('ENTRY_LOG_UNAVAILABLE: the entry log medium is full')
    await expect(enrollJoin(authority.port, host.slot, { ...plan, record: async () => { throw refusal } })).rejects.toBe(refusal)
    expect(signatures).toEqual([])
    expect(calls).toEqual([])
    expect(host.joins).toEqual([])
    expect(authority.envelopes).toEqual([])
  })
})

describe('a merge', () => {
  /** A merge the root of a second network authors: an old root with one child hands its whole tree over. */
  function aMerge(init: { revision?: number; digest?: string } = {}) {
    const root = identity()
    const old = identity()
    const member = identity()
    const oldTree = create(network(old), old, member).state
    const rootOfOld = oldTree.nodes[0]
    if (rootOfOld === undefined) throw new Error('the old tree lost its root')
    const base = withHost(network(root), rootOfOld.hostAccountId)
    const signatures: string[] = []
    const fields = planOf(base, root, root, old, root, signatures)
    const whole = treeSnapshot(oldTree)
    const snapshot = { ...whole, digest: init.digest ?? whole.digest }
    const consent = {
      approverId: old.nodeId, role: 'child' as const, expiresAt: LATER,
      signature: signMessage(
        old.privateKeyPem,
        subtreeHandoverMessage(base.network.networkId, fields.opId, old.nodeId, snapshot.networkId, snapshot.digest, LATER),
      ),
    }
    const handover: SubtreeHandover = {
      networkId: snapshot.networkId, rootId: old.nodeId, rootKey: old.publicKey, digest: snapshot.digest,
      opId: fields.opId, expiresAt: LATER, consent, snapshot,
    }
    const plan = {
      ...fields, hostAccountId: rootOfOld.hostAccountId, revision: init.revision ?? fields.revision, handover,
    }
    return { root, old, base, plan }
  }

  it("places the old root's account, submits the join the old root consented to, and confirms the slot", async () => {
    const { root, old, base, plan } = aMerge()
    const host = fakeSlot()
    const port = fakeRoot(base, root)
    const result = await enrollMerge(port.port, host.slot, plan)
    if (result.kind !== 'merged') throw new Error(`expected the merge to merge, got ${result.kind}`)
    expect(result.receipt.revision).toBe(2)
    const placed = host.joins[0]
    expect(placed).toMatchObject({ placeholder: { instanceId: old.nodeId, parentId: root.nodeId }, opId: plan.opId })
    expect(host.confirmed).toEqual([result.record])
    expect(result.record.decision.delta.kind).toBe('subtree.joined')
    expect(port.envelopes[0]?.command.operation).toMatchObject({ type: 'subtree.join', child: old.nodeId })
  })

  it('seals a refused merge under the same actor and releases the placed slot with that sealed record', async () => {
    const { root, base, plan } = aMerge({ digest: 'AAAA' })
    const host = fakeSlot()
    const port = fakeRoot(base, root)
    expect(await enrollMerge(port.port, host.slot, plan)).toMatchObject({
      kind: 'refused', rejection: { reason: 'INVALID_PROOF' }, released: true,
    })
    const sealed = host.released[0]
    expect(sealed?.decision.operation).toBe('op.abort')
  })

  it('answers stale and releases the slot when the author read an older revision', async () => {
    const { root, base, plan } = aMerge({ revision: 9 })
    const host = fakeSlot()
    const port = fakeRoot(base, root)
    expect(await enrollMerge(port.port, host.slot, plan)).toEqual({ kind: 'stale', observedRevision: 1 })
    expect(host.released).toHaveLength(1)
  })
})
