/** Subtree relocation: a whole tree joining another network, the freeze guarding the old domain, and the split a cut tree grows into. */
import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import { describe, expect, it } from 'vitest'
import type { NetworkDecision, NetworkEnvelope, NetworkId, NetworkOutcome, NetworkState, SignedDecision, SubtreeSnapshot } from '../src/index.ts'
import {
  applyNetworkCommand, createNetwork, decisionMessage, foldDecisions, issuePermit, parseDecision, parseEnvelope, seedOf,
  signMessage, subtreeHandoverMessage, subtreeSnapshotDigest, treeSnapshot,
} from '../src/index.ts'
import {
  approve, BIRTH_ACCOUNT, birth, command, create, detach, destroy, host, identity, issue, join, LATER, network,
  newAdmissionId, newEdgeId, newOpId, newRuleId, no, NOW, ok, perform, send, signed, sole, withdraw, withHost,
  type Identity,
} from './harness.ts'

/** A fresh network id, as a seed or another predecessor names one. */
const newNetworkId = (): NetworkId => brandString<NetworkId>(randomUUID())

interface Tree {
  readonly root: Identity
  readonly a: Identity
  readonly c: Identity
  readonly state: NetworkState
  /** The joined edge from the root to A. */
  readonly edge: ReturnType<typeof newEdgeId>
}

/** R1 → A → C: the tree a merge hands over. A joined, so it may also detach. */
function oldTree(): Tree {
  const root = identity()
  const a = identity()
  const c = identity()
  const base = network(root)
  const joinedA = perform(base, root, join(base, root, root, a))
  const granted = issue(joinedA.state, root, a.nodeId, { actions: ['child.create'], targets: [{ kind: 'node', id: a.nodeId }] })
  const underA = create(granted.state, a, c, { basis: granted.ruleId })
  return { root, a, c, state: underA.state, edge: joinedA.operation.edgeId }
}

/** R2 → P: the network that takes a tree over. P is the joining parent. */
function newTree(old?: Tree): { root: Identity; p: Identity; state: NetworkState } {
  const root = identity()
  const p = identity()
  const base = create(network(root), root, p).state
  // Every account a member of the old tree runs under is bound here: the merge refuses a member nowhere bound.
  const accounts = old === undefined ? [] : old.state.nodes.map(node => node.hostAccountId)
  return { root, p, state: accounts.reduce((state, account) => withHost(state, account), base) }
}

interface Handover {
  readonly opId: ReturnType<typeof newOpId>
  readonly snapshot: SubtreeSnapshot
  readonly consent: ReturnType<typeof approve>
}

/**
 * What the old root hands over: its whole tree, as `tweak` varies it, and its consent to join `target` under one
 * operation id. The digest and the consent follow the varied snapshot, so only the varied property is under test.
 */
function handoverOf(
  source: NetworkState, root: Identity, target: NetworkState, tweak: Partial<SubtreeSnapshot> = {}, opId = newOpId(),
): Handover {
  const snapshot: SubtreeSnapshot = { ...treeSnapshot(source), ...tweak, digest: '' }
  const digest = subtreeSnapshotDigest(snapshot.nodes, snapshot.edges)
  const consent = {
    approverId: root.nodeId, role: 'child' as const, expiresAt: LATER,
    signature: signMessage(
      root.privateKeyPem, subtreeHandoverMessage(target.network.networkId, opId, root.nodeId, snapshot.networkId, digest, LATER),
    ),
  }
  return { opId, snapshot: { ...snapshot, digest }, consent }
}

/** The signed `subtree.join` command the joining parent submits. */
function mergeCommand(
  target: NetworkState, parent: Identity, old: Tree, handover: Handover, override: Record<string, unknown> = {},
): NetworkEnvelope {
  const operation = {
    type: 'subtree.join', edgeId: newEdgeId(), admissionId: newAdmissionId(), parent: parent.nodeId, child: old.root.nodeId,
    childKey: old.root.publicKey, hostAccountId: rootAccount(old), basis: 'root', consent: handover.consent, approvals: [], freeExceptions: [],
    snapshot: handover.snapshot, ...override,
  }
  const value = { ...command(target, parent, operation as never), opId: handover.opId }
  return signed(parent, value)
}

const rootAccount = (old: Tree) => old.state.nodes.find(node => node.nodeId === old.root.nodeId)?.hostAccountId ?? BIRTH_ACCOUNT

const signedDecision = (root: Identity, decision: NetworkDecision): SignedDecision =>
  ({ decision, signature: signMessage(root.privateKeyPem, decisionMessage(decision)) })

const apply = (state: NetworkState, envelope: NetworkEnvelope, now = NOW): NetworkOutcome => applyNetworkCommand(state, envelope, now)

const okState = (outcome: NetworkOutcome): NetworkState => ok(outcome)

const accepted = (outcome: NetworkOutcome): NetworkState => {
  if (!outcome.ok) throw new Error(`expected success, got ${outcome.rejection.reason}: ${outcome.rejection.detail}`)
  return outcome.state
}

const rejected = (outcome: NetworkOutcome) => no(outcome)

const roundTrip = (decision: NetworkDecision): unknown => JSON.parse(JSON.stringify(decision))

describe('subtree.join', () => {
  it('joins one whole tree: every member is registered, every carried edge keeps its evidence and gains an origin, and each is admitted afresh', () => {
    const old = oldTree()
    const target = newTree(old)
    const handover = handoverOf(old.state, old.root, target.state)
    const next = accepted(apply(target.state, mergeCommand(target.state, target.root, old, handover)))
    expect(next.nodes.map(node => node.nodeId)).toEqual(expect.arrayContaining([old.root.nodeId, old.a.nodeId, old.c.nodeId]))
    const carried = sole(next.edges.filter(edge => edge.childId === old.c.nodeId))
    expect(carried).toMatchObject({ parentId: old.a.nodeId, state: 'attached', evidence: { kind: 'birth', origin: { networkId: old.state.network.networkId, revision: 3 } } })
    expect(sole(next.admissions.filter(admission => admission.edgeId === carried.edgeId))).toMatchObject({ deciderId: old.a.nodeId, basis: 'root', approvers: [] })
    const top = sole(next.edges.filter(edge => edge.childId === old.root.nodeId))
    expect(top).toMatchObject({ kind: 'joined', parentId: target.root.nodeId, evidence: { kind: 'consent', signatures: [handover.consent.signature] } })
    const decision = sole(next.decisions.filter(entry => entry.operation === 'subtree.join'))
    expect(decision.delta).toMatchObject({ kind: 'subtree.joined', source: { networkId: old.state.network.networkId, digest: treeSnapshot(old.state).digest } })
    expect(decision.recipients).toEqual(expect.arrayContaining([old.root.nodeId, old.a.nodeId, old.c.nodeId, target.root.nodeId]))
    expect(decision.affectedIds).toHaveLength(5)
    // The stored record rebuilds and folds back to the same projections.
    expect(parseDecision(roundTrip(decision))).toEqual(decision)
    expect(foldDecisions(seedOf(next), next.decisions)).toEqual(next)
  })

  it('refuses a joining root that is registered, reused ids, an unknown or closed parent, a full parent, and a self-merge', () => {
    const old = oldTree()
    const target = newTree(old)
    const base = accepted(apply(target.state, mergeCommand(target.state, target.root, old, handoverOf(old.state, old.root, target.state))))
    expect(rejected(apply(base, mergeCommand(base, target.root, old, handoverOf(old.state, old.root, base)))).reason).toBe('EXISTING_IDENTITY')
    const reusedEdge = mergeCommand(target.state, target.root, old, handoverOf(old.state, old.root, target.state),
      { edgeId: sole(target.state.edges).edgeId })
    expect(rejected(apply(target.state, reusedEdge)).reason).toBe('INVALID_COMMAND')
    const reusedAdmission = mergeCommand(target.state, target.root, old, handoverOf(old.state, old.root, target.state),
      { admissionId: sole(target.state.admissions).admissionId })
    expect(rejected(apply(target.state, reusedAdmission)).reason).toBe('INVALID_COMMAND')
    const unknown = mergeCommand(target.state, target.root, old, handoverOf(old.state, old.root, target.state),
      { parent: identity().nodeId })
    expect(rejected(apply(target.state, unknown)).reason).toBe('NOT_FOUND')
    const ruled = issue(target.state, target.root, target.p.nodeId, { actions: ['child.join'], targets: [{ kind: 'node', id: target.p.nodeId }] })
    const closed = perform(ruled.state, target.root, withdraw(sole(ruled.state.admissions).admissionId)).state
    expect(rejected(apply(closed, mergeCommand(closed, target.p, old, handoverOf(old.state, old.root, closed), { basis: ruled.ruleId }))).reason).toBe('DENIED')
    const tight = issue(target.state, target.root, target.p.nodeId, { actions: ['child.join', 'child.create'], targets: [{ kind: 'node', id: target.p.nodeId }], limits: { maxChildren: 1 } })
    const sibling = create(tight.state, target.p, identity(), { basis: tight.ruleId }).state
    const full = mergeCommand(sibling, target.p, old, handoverOf(old.state, old.root, sibling), { basis: tight.ruleId })
    expect(rejected(apply(sibling, full)).reason).toBe('QUOTA_EXCEEDED')
    const self = mergeCommand(target.state, target.root, old, handoverOf(target.state, target.root, target.state, {}, newOpId()))
    expect(rejected(apply(target.state, signed(target.root, self.command))).reason).toBe('INVALID_COMMAND')
  })

  it('refuses a snapshot that is not the tree the digest names, names another root, holds a destroyed member, or collides with this network', () => {
    const old = oldTree()
    const target = newTree(old)
    const whole = handoverOf(old.state, old.root, target.state)
    const stale = mergeCommand(target.state, target.root, old, { ...whole, snapshot: { ...whole.snapshot, digest: 'AAAA' } })
    expect(rejected(apply(target.state, stale)).reason).toBe('INVALID_PROOF')
    const anotherKey = mergeCommand(target.state, target.root, old, handoverOf(old.state, old.root, target.state),
      { childKey: identity().publicKey })
    expect(rejected(apply(target.state, anotherKey)).reason).toBe('INVALID_PROOF')
    const dead = handoverOf(old.state, old.root, target.state, { nodes: old.state.nodes.map((node, index) => index === 1 ? { ...node, life: 'destroyed' as const } : node) })
    expect(rejected(apply(target.state, mergeCommand(target.state, target.root, old, dead))).reason).toBe('INVALID_COMMAND')
    const edges = treeSnapshot(old.state).edges
    const inner = sole(edges.filter(edge => edge.childId === old.c.nodeId))
    const inside = mergeCommand(target.state, target.root, old, handoverOf(old.state, old.root, target.state), { edgeId: inner.edgeId })
    expect(rejected(apply(target.state, inside)).reason).toBe('INVALID_COMMAND')
    const clash = perform(target.state, target.root, birth(target.root.nodeId, identity(), { edgeId: inner.edgeId })).state
    expect(rejected(apply(clash, mergeCommand(clash, target.root, old, handoverOf(old.state, old.root, clash)))).reason).toBe('INVALID_COMMAND')
    const held = perform(target.state, target.root, birth(target.root.nodeId, old.c)).state
    expect(rejected(apply(held, mergeCommand(held, target.root, old, handoverOf(old.state, old.root, held)))).reason).toBe('EXISTING_IDENTITY')
  })

  it('refuses a snapshot whose shape is not one tree rooted at the joining identity', () => {
    const old = oldTree()
    const target = newTree(old)
    const nodes = treeSnapshot(old.state).nodes
    const edges = treeSnapshot(old.state).edges
    const top = sole(edges.filter(edge => edge.childId === old.a.nodeId))
    const twice = handoverOf(old.state, old.root, target.state, { nodes: [...nodes, nodes[0]!] })
    expect(rejected(apply(target.state, mergeCommand(target.state, target.root, old, twice))).reason).toBe('INVALID_COMMAND')
    const outside = handoverOf(old.state, old.root, target.state,
      { edges: [...edges, { ...top, edgeId: newEdgeId(), childId: identity().nodeId }] })
    expect(rejected(apply(target.state, mergeCommand(target.state, target.root, old, outside))).reason).toBe('INVALID_COMMAND')
    const ended = handoverOf(old.state, old.root, target.state, { edges: edges.map((edge, index) => index === 0 ? { ...edge, state: 'ended' as const } : edge) })
    expect(rejected(apply(target.state, mergeCommand(target.state, target.root, old, ended))).reason).toBe('INVALID_COMMAND')
    const rooted = handoverOf(old.state, old.root, target.state,
      { edges: [...edges, { ...top, edgeId: newEdgeId(), childId: old.root.nodeId, parentId: old.a.nodeId }] })
    expect(rejected(apply(target.state, mergeCommand(target.state, target.root, old, rooted))).reason).toBe('INVALID_COMMAND')
    const loose = handoverOf(old.state, old.root, target.state, { edges: edges.slice(1) })
    expect(rejected(apply(target.state, mergeCommand(target.state, target.root, old, loose))).reason).toBe('INVALID_COMMAND')
  })

  it('refuses a consent from the wrong endpoint, role, or key, a stale one, and a member whose account no host service is bound to', () => {
    const old = oldTree()
    const target = newTree(old)
    const handover = handoverOf(old.state, old.root, target.state)
    const wrongRole = mergeCommand(target.state, target.root, old, { ...handover, consent: { ...handover.consent, role: 'approver' } })
    expect(rejected(apply(target.state, wrongRole)).reason).toBe('INVALID_PROOF')
    const wrongNode = mergeCommand(target.state, target.root, old,
      { ...handover, consent: { ...handover.consent, approverId: old.a.nodeId } })
    expect(rejected(apply(target.state, wrongNode)).reason).toBe('INVALID_PROOF')
    const stale = mergeCommand(target.state, target.root, old, { ...handover, consent: { ...handover.consent, expiresAt: NOW } })
    expect(rejected(apply(target.state, stale, NOW)).reason).toBe('EXPIRED')
    const forged = mergeCommand(target.state, target.root, old, {
      ...handover,
      consent: {
        ...handover.consent,
        signature: signMessage(
          old.a.privateKeyPem,
          subtreeHandoverMessage(
            target.state.network.networkId, handover.opId, old.root.nodeId, old.state.network.networkId, handover.snapshot.digest, LATER,
          ),
        ),
      },
    })
    expect(rejected(apply(target.state, forged)).reason).toBe('INVALID_PROOF')
    const elsewhere = handoverOf(old.state, old.root, target.state, {
      nodes: old.state.nodes.map(node => node.nodeId === old.c.nodeId ? { ...node, hostAccountId: host() } : node),
    })
    expect(rejected(apply(target.state, mergeCommand(target.state, target.root, old, elsewhere))).reason).toBe('NOT_FOUND')
  })

  it('parses the join from the wire and refuses a malformed member of it', () => {
    const old = oldTree()
    const target = newTree(old)
    const envelope = mergeCommand(target.state, target.root, old, handoverOf(old.state, old.root, target.state))
    const parsed = parseEnvelope(envelope)
    expect(parsed.command.operation).toEqual(envelope.command.operation)
    const broken: readonly unknown[] = [
      { ...envelope.command.operation, extra: true },
      { ...envelope.command.operation, snapshot: { networkId: old.state.network.networkId, digest: 'AAAA', nodes: [], edges: 'nope' } },
      { ...envelope.command.operation, freeExceptions: 'none' },
    ]
    for (const operation of broken) {
      const brokenCommand = { ...envelope, command: { ...envelope.command, operation: operation as never } }
      expect(() => parseEnvelope(brokenCommand)).toThrow(/INVALID_COMMAND/u)
    }
  })
})

/** The old tree frozen for a merge into `target`, standing at revision four. */
function frozenTree(): { old: Tree; target: ReturnType<typeof newTree>; state: NetworkState; opId: ReturnType<typeof newOpId>; successor: { networkId: NetworkId; rootId: Tree['root']['nodeId']; rootKey: string } } {
  const old = oldTree()
  const target = newTree(old)
  const successor = { networkId: target.state.network.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey }
  const opId = newOpId()
  const state = perform(old.state, old.root, { type: 'subtree.freeze', opId, target: successor, digest: treeSnapshot(old.state).digest }).state
  return { old, target, state, opId, successor }
}

/** The target network with the old tree merged into it, and the record that committed the merge. */
function mergedTree(handover: Handover, target: Tree['state'], root: Identity, old: Tree): NetworkState {
  return accepted(apply(target, mergeCommand(target, root, old, handover)))
}

describe('subtree.freeze', () => {
  it('freezes the whole domain around one merge: nothing else commits and no business permit is issued', async () => {
    const { old, state } = frozenTree()
    expect(state.successor).toMatchObject({ phase: 'frozen', digest: treeSnapshot(old.state).digest })
    expect(sole(state.decisions.filter(decision => decision.operation === 'subtree.freeze')).recipients).toHaveLength(3)
    expect(rejected(apply(state, signed(old.a, command(state, old.a, detach(old.edge))))).reason).toBe('NETWORK_FROZEN')
    expect(rejected(apply(state, signed(old.root, command(state, old.root, { type: 'rule.revoke', ruleId: newRuleId(), reason: 'x' })))).reason).toBe('NETWORK_FROZEN')
    const verdict = await issuePermit(state, { actorId: old.root.nodeId, action: 'rest.call', targets: [{ kind: 'node', id: old.root.nodeId }], resource: { origin: 'https://x.example', method: 'GET', path: '/' }, approvals: [] }, old.root.nodeId, { sign: () => 'AAAA' }, NOW)
    expect(verdict).toMatchObject({ kind: 'rejected', rejection: { reason: 'NETWORK_FROZEN' } })
  })

  it('is the root\'s act alone and refuses a merge into the same network or a digest the tree no longer matches', () => {
    const { old, target, state, successor } = frozenTree()
    expect(rejected(apply(state, signed(old.a, command(state, old.a, { type: 'subtree.freeze', opId: newOpId(), target: successor, digest: 'AAAA' })))).reason).toBe('NETWORK_FROZEN')
    const fresh = oldTree()
    const stranger = signed(fresh.a, command(fresh.state, fresh.a, { type: 'subtree.freeze', opId: newOpId(), target: successor, digest: treeSnapshot(fresh.state).digest }))
    expect(rejected(apply(fresh.state, stranger)).reason).toBe('DENIED')
    const self = signed(fresh.root, command(fresh.state, fresh.root, { type: 'subtree.freeze', opId: newOpId(), target: { ...successor, networkId: fresh.state.network.networkId }, digest: treeSnapshot(fresh.state).digest }))
    expect(rejected(apply(fresh.state, self)).reason).toBe('INVALID_COMMAND')
    const stale = signed(fresh.root, command(fresh.state, fresh.root, { type: 'subtree.freeze', opId: newOpId(), target: successor, digest: 'AAAA' }))
    expect(rejected(apply(fresh.state, stale)).reason).toBe('STALE_REVISION')
    const parsed = parseEnvelope(stale)
    expect(parsed.command.operation).toMatchObject({ type: 'subtree.freeze', target: { networkId: target.state.network.networkId } })
    expect(() => parseEnvelope({ ...stale, command: { ...stale.command, operation: { type: 'subtree.freeze', opId: 'nope', target: successor, digest: 'AAAA' } } })).toThrow(/INVALID_COMMAND/u)
  })

  it('records the committed merge against the target\'s own signed record, and stays handed over afterwards', () => {
    const { old, target, state, opId } = frozenTree()
    const joined = mergedTree(handoverOf(old.state, old.root, target.state, {}, opId), target.state, target.root, old)
    const record = sole(joined.decisions.filter(decision => decision.operation === 'subtree.join'))
    const succeeded = perform(state, old.root, { type: 'subtree.succeed', record: signedDecision(target.root, record) }).state
    expect(succeeded.successor?.phase).toBe('succeeded')
    const delta = sole(succeeded.decisions.filter(decision => decision.operation === 'subtree.succeed')).delta
    expect(delta).toMatchObject({ kind: 'subtree.succeeded' })
    expect(parseDecision(roundTrip(sole(succeeded.decisions.filter(decision => decision.operation === 'subtree.succeed')))).delta).toEqual(delta)
    expect(foldDecisions(seedOf(succeeded), succeeded.decisions)).toEqual(succeeded)
    expect(rejected(apply(succeeded, signed(old.root, command(succeeded, old.root, { type: 'rule.revoke', ruleId: newRuleId(), reason: 'x' })))).reason).toBe('NETWORK_FROZEN')
    const twice = signed(old.root, command(succeeded, old.root, { type: 'subtree.succeed', record: signedDecision(target.root, record) }))
    expect(rejected(apply(succeeded, twice)).reason).toBe('DENIED')
  })

  it('refuses a succeed that is not the root\'s, that comes while nothing is frozen, or that names another record', () => {
    const { old, target, state, opId } = frozenTree()
    const joined = mergedTree(handoverOf(old.state, old.root, target.state, {}, opId), target.state, target.root, old)
    const record = sole(joined.decisions.filter(decision => decision.operation === 'subtree.join'))
    const good = signedDecision(target.root, record)
    expect(rejected(apply(state, signed(old.a, command(state, old.a, { type: 'subtree.succeed', record: good })))).reason).toBe('DENIED')
    const idle = oldTree()
    expect(rejected(apply(idle.state, signed(idle.root, command(idle.state, idle.root, { type: 'subtree.succeed', record: good })))).reason).toBe('DENIED')
    expect(rejected(apply(state, signed(old.root, command(state, old.root, { type: 'subtree.succeed', record: 'nope' as unknown as SignedDecision })))).reason).toBe('INVALID_COMMAND')
    const others = [
      signedDecision(target.root, { ...record, networkId: old.state.network.networkId }),
      signedDecision(target.root, { ...record, opId: newOpId() }),
      signedDecision(target.root, { ...record, operation: 'child.join' }),
      signedDecision(old.root, record),
    ]
    for (const other of others) {
      expect(rejected(apply(state, signed(old.root, command(state, old.root, { type: 'subtree.succeed', record: other })))).reason).toBe('INVALID_PROOF')
    }
    const wrongShape = signedDecision(target.root, { ...record, delta: { kind: 'subtree.adopted', nodes: [], edges: [], admissions: [], source: { networkId: old.state.network.networkId, rootId: old.root.nodeId, rootKey: old.root.publicKey, revision: 1, signature: 'AAAA' } } })
    expect(rejected(apply(state, signed(old.root, command(state, old.root, { type: 'subtree.succeed', record: wrongShape })))).reason).toBe('INVALID_PROOF')
  })

  it('unfreezes on the target\'s sealed record of the very merge, and the domain signs for itself again', () => {
    const { old, target, state, opId } = frozenTree()
    const sealed = okState(send(target.state, target.root, { type: 'op.abort', reason: 'given up' }, { opId }))
    const termination = sole(sealed.decisions.filter(decision => decision.operation === 'op.abort'))
    const sealedRecord = signedDecision(target.root, termination)
    expect(rejected(apply(state, signed(old.a, command(state, old.a, { type: 'subtree.restore', termination: sealedRecord })))).reason).toBe('DENIED')
    const idle = oldTree()
    expect(rejected(apply(idle.state, signed(idle.root, command(idle.state, idle.root, { type: 'subtree.restore', termination: sealedRecord })))).reason).toBe('DENIED')
    expect(rejected(apply(state, signed(old.root, command(state, old.root, { type: 'subtree.restore', termination: 'nope' as unknown as SignedDecision })))).reason).toBe('INVALID_COMMAND')
    const elsewhere = perform(target.state, target.root, { type: 'op.abort', reason: 'other' }).state
    const otherSeal = signedDecision(target.root, sole(elsewhere.decisions.filter(decision => decision.operation === 'op.abort')))
    expect(rejected(apply(state, signed(old.root, command(state, old.root, { type: 'subtree.restore', termination: otherSeal })))).reason).toBe('INVALID_PROOF')
    const foreign = signedDecision(old.root, termination)
    expect(rejected(apply(state, signed(old.root, command(state, old.root, { type: 'subtree.restore', termination: foreign })))).reason).toBe('INVALID_PROOF')
    const restored = perform(state, old.root, { type: 'subtree.restore', termination: sealedRecord }).state
    expect(restored.successor).toBeUndefined()
    expect(sole(restored.decisions.filter(decision => decision.operation === 'subtree.restore')).delta).toMatchObject({ kind: 'subtree.restored' })
    expect(parseDecision(roundTrip(restored.decisions.at(-1)!)).delta).toMatchObject({ kind: 'subtree.restored' })
    expect(foldDecisions(seedOf(restored), restored.decisions)).toEqual(restored)
    const again = perform(restored, old.root, { type: 'subtree.freeze', opId: newOpId(), target: { networkId: target.state.network.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey }, digest: treeSnapshot(restored).digest }).state
    expect(again.successor?.phase).toBe('frozen')
  })
})

describe('splits', () => {
  /** The old tree after A detached with its child, and the record that committed the detach. */
  function cut(): { old: Tree; state: NetworkState; record: SignedDecision; split: NonNullable<Extract<NetworkDecision['delta'], { kind: 'edge.ended' }>['splits']>[number] } {
    const old = oldTree()
    const state = perform(old.state, old.a, detach(old.edge)).state
    const decision = sole(state.decisions.filter(entry => entry.operation === 'edge.detach'))
    const delta = decision.delta
    if (delta.kind !== 'edge.ended' || delta.splits === undefined) throw new Error('the detach carried no split')
    return { old, state, record: signedDecision(old.root, decision), split: sole(delta.splits) }
  }

  it('carries the surviving half of a detached subtree into a new network the survivor roots, with the hosts and nodes it takes over', () => {
    const { old, record, split } = cut()
    expect(split.rootId).toBe(old.a.nodeId)
    expect(split.rootKey).toBe(old.a.publicKey)
    expect(split.networkId).not.toBe(old.state.network.networkId)
    expect(split.nodes.map(node => node.nodeId).sort()).toEqual([old.a.nodeId, old.c.nodeId].sort())
    expect(split.edges.map(edge => edge.childId)).toEqual([old.c.nodeId])
    expect(split.hosts.map(host => host.hostAccountId)).toEqual([BIRTH_ACCOUNT])
    const seed = {
      networkId: split.networkId, rootId: old.a.nodeId, rootKey: old.a.publicKey, hostAccountId: BIRTH_ACCOUNT, hosts: split.hosts,
    }
    const predecessor = { networkId: old.state.network.networkId, rootId: old.root.nodeId, rootKey: old.root.publicKey }
    const genesis = perform(createNetwork(seed), old.a, { type: 'subtree.adopt', record, predecessor }).state
    expect(genesis.nodes.map(node => node.nodeId)).toEqual([old.a.nodeId, old.c.nodeId])
    const edge = sole(genesis.edges)
    expect(edge.evidence.origin).toEqual({ networkId: old.state.network.networkId, revision: 3 })
    expect(sole(genesis.admissions)).toMatchObject({ edgeId: edge.edgeId, deciderId: old.a.nodeId, basis: 'root' })
    const decision = sole(genesis.decisions)
    expect(decision.delta).toMatchObject({ kind: 'subtree.adopted', source: { networkId: old.state.network.networkId, rootId: old.root.nodeId, revision: 4 } })
    expect(decision.actor).toBe(old.a.nodeId)
    expect(parseDecision(roundTrip(decision))).toEqual(decision)
    expect(foldDecisions(seedOf(genesis), genesis.decisions)).toEqual(genesis)
  })

  it('refuses an adoption that is not the first command, that is malformed, or that names another predecessor, root, or network', () => {
    const { old, record, split } = cut()
    const seed = {
      networkId: split.networkId, rootId: old.a.nodeId, rootKey: old.a.publicKey, hostAccountId: BIRTH_ACCOUNT, hosts: split.hosts,
    }
    const predecessor = { networkId: old.state.network.networkId, rootId: old.root.nodeId, rootKey: old.root.publicKey }
    const genesis = perform(createNetwork(seed), old.a, { type: 'subtree.adopt', record, predecessor }).state
    expect(rejected(apply(genesis, signed(old.a, command(genesis, old.a, { type: 'subtree.adopt', record, predecessor })))).reason).toBe('INVALID_COMMAND')
    const fresh = createNetwork(seed)
    expect(rejected(apply(fresh, signed(old.a, command(fresh, old.a, { type: 'subtree.adopt', record: 'nope' as unknown as SignedDecision, predecessor })))).reason).toBe('INVALID_COMMAND')
    const elsewhere = createNetwork(seed)
    const otherNetwork = signed(old.a, command(elsewhere, old.a, { type: 'subtree.adopt', record, predecessor: { ...predecessor, networkId: newNetworkId() } }))
    expect(rejected(apply(elsewhere, otherNetwork)).reason).toBe('INVALID_PROOF')
    const sealed = perform(old.state, old.root, { type: 'op.abort', reason: 'x' }).state
    const notAnEnding = signedDecision(old.root, sole(sealed.decisions.filter(decision => decision.operation === 'op.abort')))
    const open = createNetwork(seed)
    expect(rejected(apply(open, signed(old.a, command(open, old.a, { type: 'subtree.adopt', record: notAnEnding, predecessor })))).reason).toBe('INVALID_PROOF')
    const forged = createNetwork(seed)
    expect(rejected(apply(forged, signed(old.a, command(forged, old.a, { type: 'subtree.adopt', record: signedDecision(old.a, record.decision), predecessor })))).reason).toBe('INVALID_PROOF')
    const strangerSeed = createNetwork({ ...seed, networkId: newNetworkId() })
    expect(rejected(apply(strangerSeed, signed(old.a, command(strangerSeed, old.a, { type: 'subtree.adopt', record, predecessor })))).reason).toBe('NOT_FOUND')
    const wrongRoot = createNetwork({ ...seed, rootId: old.root.nodeId, rootKey: old.root.publicKey })
    const adopted = signed(old.root, command(wrongRoot, old.root, { type: 'subtree.adopt', record, predecessor }))
    expect(rejected(apply(wrongRoot, adopted)).reason).toBe('INVALID_PROOF')
  })

  it('gives a split to every surviving parent under a destroyed node and none to a leaf survivor or a doomed descendant', () => {
    const root = identity()
    const doomed = identity()
    const survivor = identity()
    const grand = identity()
    const leaf = identity()
    const cascade = identity()
    const born = create(network(root), root, doomed)
    const granted = issue(born.state, root, doomed.nodeId, { actions: ['child.create'], targets: [{ kind: 'subtree', id: doomed.nodeId }], redelegable: true })
    const withSurvivor = create(granted.state, doomed, survivor, { basis: granted.ruleId })
    const toSurvivor = issue(withSurvivor.state, doomed, survivor.nodeId, { actions: ['child.create'], targets: [{ kind: 'node', id: survivor.nodeId }], basis: granted.ruleId })
    const withGrand = create(toSurvivor.state, survivor, grand, { basis: toSurvivor.ruleId })
    const withLeaf = create(withGrand.state, doomed, leaf, { basis: granted.ruleId })
    const withCascade = create(withLeaf.state, doomed, cascade, { basis: granted.ruleId, parentDeath: 'cascade' })
    const dead = perform(withCascade.state, root, destroy(doomed.nodeId)).state
    const delta = sole(dead.decisions.filter(decision => decision.operation === 'node.destroy')).delta
    if (delta.kind !== 'node.destroyed') throw new Error('expected a destruction')
    expect(delta.splits?.map(split => split.rootId)).toEqual([survivor.nodeId])
    expect(delta.splits?.[0]?.nodes.map(node => node.nodeId)).toEqual([survivor.nodeId, grand.nodeId])
    expect(parseDecision(roundTrip(sole(dead.decisions.filter(decision => decision.operation === 'node.destroy')))).delta).toEqual(delta)
    const lone = perform(dead, survivor, destroy(grand.nodeId)).state
    const alone = lone.decisions.filter(decision => decision.operation === 'node.destroy').at(-1)?.delta
    expect(alone).toMatchObject({ kind: 'node.destroyed' })
    if (alone === undefined || alone.kind !== 'node.destroyed') throw new Error('expected a destruction')
    expect(alone.splits).toBeUndefined()
  })
})

describe('subtree.join under a rule', () => {
  it('takes the approval an individual rule asks for, and refuses the merge without it', () => {
    const old = oldTree()
    const target = newTree(old)
    const strict = issue(target.state, target.root, target.p.nodeId, { actions: ['child.join'], targets: [{ kind: 'node', id: target.p.nodeId }], mode: 'individual' })
    const handover = handoverOf(old.state, old.root, strict.state)
    const bare = mergeCommand(strict.state, target.p, old, handover, { basis: strict.ruleId })
    expect(rejected(apply(strict.state, bare)).reason).toBe('APPROVAL_REQUIRED')
    const operation = bare.command.operation
    if (operation.type !== 'subtree.join') throw new Error('expected a merge')
    const approved = mergeCommand(strict.state, target.p, old, handover, {
      basis: strict.ruleId, edgeId: operation.edgeId, admissionId: operation.admissionId,
      approvals: [approve(target.root, strict.state, operation)],
    })
    const next = accepted(apply(strict.state, approved))
    expect(sole(next.decisions.filter(decision => decision.operation === 'subtree.join')).consumedApprovals).toHaveLength(1)
  })

  it('refuses a parent that is a tombstone', () => {
    const old = oldTree()
    const target = newTree(old)
    const dead = perform(target.state, target.root, destroy(target.p.nodeId)).state
    expect(rejected(apply(dead, mergeCommand(dead, target.root, old, handoverOf(old.state, old.root, dead), { parent: target.p.nodeId }))).reason).toBe('DENIED')
  })
})

describe('stored merge phases', () => {
  it('rebuild every freeze, hand-over, and restore record from its stored form', () => {
    const { old, target, state, opId } = frozenTree()
    expect(parseDecision(roundTrip(state.decisions.at(-1)!)).delta).toMatchObject({ kind: 'subtree.frozen' })
    expect(foldDecisions(seedOf(state), state.decisions)).toEqual(state)
    const joined = mergedTree(handoverOf(old.state, old.root, target.state, {}, opId), target.state, target.root, old)
    const record = sole(joined.decisions.filter(decision => decision.operation === 'subtree.join'))
    const succeeded = perform(state, old.root, { type: 'subtree.succeed', record: signedDecision(target.root, record) }).state
    expect(foldDecisions(seedOf(succeeded), succeeded.decisions)).toEqual(succeeded)
    const sealedMerge = sole(okState(send(target.state, target.root, { type: 'op.abort', reason: 'given up' }, { opId })).decisions
      .filter(decision => decision.operation === 'op.abort'))
    // A handed-over domain takes no restore: its phase moved past the freeze.
    expect(rejected(apply(succeeded, signed(old.root, command(succeeded, old.root, { type: 'subtree.restore', termination: signedDecision(target.root, sealedMerge) })))).reason).toBe('DENIED')
    expect(parseDecision(roundTrip(sealedMerge)).operation).toBe('op.abort')
  })

  it('refuse to adopt an ending that carries no split', () => {
    const root = identity()
    const leaf = identity()
    const base = network(root)
    const joinedLeaf = perform(base, root, join(base, root, root, leaf)).state
    const left = okState(send(joinedLeaf, leaf, detach(sole(joinedLeaf.edges).edgeId)))
    const ended = sole(left.decisions.filter(decision => decision.operation === 'edge.detach'))
    const seed = { networkId: newNetworkId(), rootId: leaf.nodeId, rootKey: leaf.publicKey, hostAccountId: BIRTH_ACCOUNT, hosts: [] }
    expect(rejected(apply(createNetwork(seed), signed(leaf, command(createNetwork(seed), leaf, {
      type: 'subtree.adopt', record: signedDecision(root, ended), predecessor: { networkId: left.network.networkId, rootId: root.nodeId, rootKey: root.publicKey },
    })))).reason).toBe('NOT_FOUND')
  })
})
