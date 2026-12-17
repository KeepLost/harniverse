/** Shared fixtures for the governance suites: identities, signed envelopes, and tree builders. */
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  applyNetworkCommand,
  NetworkError,
  approvalMessage,
  commandMessage,
  commandDigest,
  createNetwork,
  hostOf,
  openAdmissionOf,
  reservationMessage,
  revisionOf,
  signMessage,
  type Admission,
  type AdmissionOperation,
  type ChangeModeOperation,
  type ApprovalProof,
  type AccountException,
  type ApprovalRole,
  type BirthOperation,
  type DelegateOperation,
  type DestroyOperation,
  type DetachOperation,
  type HostAccountId,
  type HostReservation,
  type Initiation,
  type JoinOperation,
  type NetworkAction,
  type NetworkAdmissionId,
  type NetworkCommand,
  type NetworkEdgeId,
  type NetworkEnvelope,
  type NetworkId,
  type NetworkNodeId,
  type NetworkOperation,
  type NetworkOpId,
  type NetworkOutcome,
  type NetworkRejection,
  type NetworkRuleId,
  type NetworkState,
  type ParentEdge,
  type ReadmitOperation,
  type ReservationTicket,
  type RuleBasis,
  type RuleLimits,
  type RuleMode,
  type ScopeTarget,
  type WithdrawOperation,
} from '../src/index.ts'

/** The verifier's clock for every submission. */
export const NOW = 1_800_000_000_000
/** A comfortable approval deadline. */
export const LATER = NOW + 3_600_000

/** One instance: a node id with its P-256 key pair. */
export interface Identity {
  readonly nodeId: NetworkNodeId
  readonly publicKey: string
  readonly privateKeyPem: string
}

/** The parts of a command a test may override. */
export interface CommandInit {
  readonly opId?: NetworkOpId
  readonly expectedRevision?: number
  readonly audience?: NetworkId
  readonly actorId?: NetworkNodeId
  /** Defaults to a local caller outside any agent run. */
  readonly initiation?: Initiation
}

/** Fresh identifiers of each branded kind. */
export const newOpId = (): NetworkOpId => brandString<NetworkOpId>(randomUUID())
export const newEdgeId = (): NetworkEdgeId => brandString<NetworkEdgeId>(randomUUID())
export const newAdmissionId = (): NetworkAdmissionId => brandString<NetworkAdmissionId>(randomUUID())
export const newRuleId = (): NetworkRuleId => brandString<NetworkRuleId>(randomUUID())

let hostCounter = 0

/** Fresh kernel-style account identifier, unique within one test process. */
export function host(): HostAccountId {
  hostCounter += 1
  return brandString<HostAccountId>(`uid:${String(hostCounter)}`)
}

/** Every identity this process minted, so a tree's root can still sign after a test kept only the state. */
const keys = new Map<NetworkNodeId, Identity>()

/** Mint one instance identity. */
export function identity(): Identity {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const minted: Identity = {
    nodeId: brandString<NetworkNodeId>(randomUUID()),
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }
  keys.set(minted.nodeId, minted)
  return minted
}

/** The account every birth names unless a test says otherwise, so one registered host serves a whole tree. */
export const BIRTH_ACCOUNT = brandString<HostAccountId>('uid:9000')

let admission: Identity | undefined

/** The host admission service whose key every tree registers at creation and whose signature every reservation ticket carries. */
export function admissionHost(): Identity {
  return admission ??= identity()
}

/** Sign one reservation as the harness host service does. */
export function ticket(reservation: HostReservation): ReservationTicket {
  return { reservation, signature: signMessage(admissionHost().privateKeyPem, reservationMessage(reservation)) }
}

/** One network whose root is the given identity; its owner registered the default birth account's host service at creation. */
export function network(root: Identity): NetworkState {
  return createNetwork({
    networkId: brandString<NetworkId>(randomUUID()),
    rootId: root.nodeId,
    rootKey: root.publicKey,
    hostAccountId: host(),
    hosts: [{ hostAccountId: BIRTH_ACCOUNT, hostKey: admissionHost().publicKey }],
  })
}

/** Register the harness host service for one more account; the root signs one `host.bind` decision. */
export function withHost(state: NetworkState, hostAccountId: HostAccountId): NetworkState {
  const root = keys.get(state.network.rootId)
  if (root === undefined) throw new Error('this tree lost the identity of its root')
  const binding = command(state, root, { type: 'host.bind', hostAccountId, hostKey: admissionHost().publicKey })
  const outcome = applyNetworkCommand(state, signed(root, binding), NOW)
  if (!outcome.ok) throw new Error(outcome.rejection.detail)
  return outcome.state
}

/** Author one command against the state's current revision. */
export function command(state: NetworkState, actor: Identity, operation: NetworkOperation, init: CommandInit = {}): NetworkCommand {
  return {
    v: 1,
    networkId: state.network.networkId,
    opId: init.opId ?? newOpId(),
    expectedRevision: init.expectedRevision ?? revisionOf(state),
    actorId: init.actorId ?? actor.nodeId,
    audience: init.audience ?? state.network.networkId,
    initiation: init.initiation ?? { entry: 'caller' },
    operation,
  }
}

/** The harness host's reservation of the account one birth names, binding exactly that command. */
export function reservation(state: NetworkState, value: NetworkCommand, op: BirthOperation): ReservationTicket {
  const keyOf = (nodeId: NetworkNodeId): string => {
    const node = state.nodes.find(entry => entry.nodeId === nodeId)
    if (node === undefined) throw new Error('no registered identity carries this key')
    return node.identityKey
  }
  return ticket({
    reservationId: randomUUID(),
    networkId: state.network.networkId,
    opId: value.opId,
    actorId: value.actorId,
    parentKey: keyOf(op.parent),
    rootId: state.network.rootId,
    rootKey: keyOf(state.network.rootId),
    commandDigest: commandDigest(value),
    childId: op.child,
    childKey: op.childKey,
    hostAccountId: op.hostAccountId,
    canonicalHome: '/srv/agents/managed',
    runningSetDigest: 'AAAA',
    hostGeneration: 'boot-1',
    expiresAt: LATER,
  })
}

/** Sign one command with the actor's identity key, beside the host reservation a birth carries. */
export function signed(actor: Identity, value: NetworkCommand, reserved?: ReservationTicket): NetworkEnvelope {
  const proof = { signature: signMessage(actor.privateKeyPem, commandMessage(value)) }
  return reserved === undefined ? { command: value, proof } : { command: value, proof, reservation: reserved }
}

/** Author, sign, and submit one operation in a single step; a birth carries its account's reservation. */
export function send(state: NetworkState, actor: Identity, operation: NetworkOperation, init: CommandInit = {}): NetworkOutcome {
  // A birth on an account the owner did not register at creation registers the harness host first.
  const base = operation.type === 'child.create' && hostOf(state, operation.hostAccountId) === undefined ? withHost(state, operation.hostAccountId) : state
  const value = command(base, actor, operation, init)
  const reserved = operation.type === 'child.create' ? reservation(base, value, operation) : undefined
  return applyNetworkCommand(base, signed(actor, value, reserved), NOW)
}

/** The state after a successful submission; throws naming the rejection otherwise. */
export function ok(outcome: NetworkOutcome): NetworkState {
  if (!outcome.ok) throw new Error(`expected success, got ${outcome.rejection.reason}: ${outcome.rejection.detail}`)
  return outcome.state
}

/** The rejection of a failed submission; throws when it succeeded. */
export function no(outcome: NetworkOutcome): NetworkRejection {
  if (outcome.ok) throw new Error('expected a rejection')
  return outcome.rejection
}

/** Submit one operation, commit it, and return the state beside the operation. */
export function perform<O extends NetworkOperation>(
  state: NetworkState,
  actor: Identity,
  operation: O,
): { state: NetworkState; operation: O } {
  return { state: ok(send(state, actor, operation)), operation }
}

/** Sign one proposal on behalf of an approver or a joining endpoint. */
export function approve(
  by: Identity,
  state: NetworkState,
  operation: AdmissionOperation,
  role: ApprovalRole = 'approver',
  expiresAt: number = LATER,
): ApprovalProof {
  return {
    approverId: by.nodeId,
    role,
    expiresAt,
    signature: signMessage(by.privateKeyPem, approvalMessage(state.network.networkId, operation, role, expiresAt)),
  }
}

/** The one item of a list that a test knows to hold exactly one. */
export function sole<T>(items: readonly T[]): T {
  const [only] = items
  if (only === undefined || items.length !== 1) throw new Error(`expected exactly one item, got ${String(items.length)}`)
  return only
}

/** One admission by id. */
export function findAdmission(state: NetworkState, admissionId: NetworkAdmissionId): Admission | undefined {
  return state.admissions.find(admission => admission.admissionId === admissionId)
}

/** One edge by id. */
export function findEdge(state: NetworkState, edgeId: NetworkEdgeId): ParentEdge | undefined {
  return state.edges.find(edge => edge.edgeId === edgeId)
}

/** Options of one birth. */
export interface BirthInit {
  readonly parentDeath?: 'survive' | 'cascade'
  readonly basis?: RuleBasis
  readonly approvals?: readonly ApprovalProof[]
  readonly hostAccountId?: HostAccountId
  readonly freeExceptions?: readonly AccountException[]
  readonly edgeId?: NetworkEdgeId
  readonly admissionId?: NetworkAdmissionId
}

/** A `child.create` operation. */
export function birth(parent: NetworkNodeId, child: Identity, init: BirthInit = {}): BirthOperation {
  return {
    type: 'child.create',
    edgeId: init.edgeId ?? newEdgeId(),
    admissionId: init.admissionId ?? newAdmissionId(),
    parent,
    child: child.nodeId,
    childKey: child.publicKey,
    hostAccountId: init.hostAccountId ?? BIRTH_ACCOUNT,
    parentDeath: init.parentDeath ?? 'survive',
    basis: init.basis ?? 'root',
    approvals: [...init.approvals ?? []],
    freeExceptions: [...init.freeExceptions ?? []],
  }
}

/** Create one child and commit it; returns the state and the ids the operation named. */
export function create(
  state: NetworkState,
  parent: Identity,
  child: Identity,
  init: BirthInit = {},
): { state: NetworkState; edgeId: NetworkEdgeId; admissionId: NetworkAdmissionId } {
  const operation = birth(parent.nodeId, child, init)
  return { state: ok(send(state, parent, operation)), edgeId: operation.edgeId, admissionId: operation.admissionId }
}

/** Options of one join. */
export interface JoinInit {
  readonly basis?: RuleBasis
  readonly approvals?: readonly ApprovalProof[]
  readonly freeExceptions?: readonly AccountException[]
}

/** A `child.join` operation whose consent comes from the endpoint opposite `actor`. */
export function join(state: NetworkState, actor: Identity, parent: Identity, child: Identity, init: JoinInit = {}): JoinOperation {
  const actorIsParent = actor.nodeId === parent.nodeId
  const consentRole: ApprovalRole = actorIsParent ? 'child' : 'parent'
  const other = actorIsParent ? child : parent
  const basis = init.basis ?? 'root'
  const draft: JoinOperation = {
    type: 'child.join',
    edgeId: newEdgeId(),
    admissionId: newAdmissionId(),
    parent: parent.nodeId,
    child: child.nodeId,
    childKey: child.publicKey,
    hostAccountId: host(),
    basis,
    consent: { approverId: other.nodeId, role: consentRole, expiresAt: LATER, signature: '' },
    approvals: [],
    freeExceptions: [...init.freeExceptions ?? []],
  }
  return { ...draft, consent: approve(other, state, draft, consentRole), approvals: [...init.approvals ?? []] }
}

/** R joined one independent identity X; the root signed the command. */
export function joined(): { root: Identity; x: Identity; state: NetworkState; edgeId: NetworkEdgeId; admissionId: NetworkAdmissionId } {
  const root = identity()
  const x = identity()
  const base = network(root)
  const operation = join(base, root, root, x)
  return { root, x, state: perform(base, root, operation).state, edgeId: operation.edgeId, admissionId: operation.admissionId }
}

/** Options of one issued rule. */
export interface GrantInit {
  readonly actions: readonly NetworkAction[]
  readonly targets: readonly ScopeTarget[]
  readonly mode?: RuleMode
  readonly limits?: RuleLimits
  readonly validUntil?: number
  readonly redelegable?: boolean
  readonly basis?: RuleBasis
  readonly effect?: 'allow' | 'deny'
  readonly ruleId?: NetworkRuleId
}

/** A `rule.delegate` operation for one holder. */
export function grant(holder: NetworkNodeId, init: GrantInit): DelegateOperation {
  return {
    type: 'rule.delegate',
    basis: init.basis ?? 'root',
    rule: {
      ruleId: init.ruleId ?? newRuleId(),
      holder,
      effect: init.effect ?? 'allow',
      scope: { actions: [...init.actions], targets: [...init.targets] },
      mode: init.mode ?? 'delegated',
      limits: init.limits ?? {},
      validUntil: init.validUntil ?? LATER,
      redelegable: init.redelegable ?? false,
    },
  }
}

/** Issue one rule and commit it; returns the state and the rule's id. */
export function issue(
  state: NetworkState,
  issuer: Identity,
  holder: NetworkNodeId,
  init: GrantInit,
): { state: NetworkState; ruleId: NetworkRuleId } {
  const operation = grant(holder, init)
  return { state: ok(send(state, issuer, operation)), ruleId: operation.rule.ruleId }
}

/** What the root's rule to A allows beyond creating and admitting children. */
export interface DelegatedInit {
  readonly subtree?: boolean
  readonly redelegable?: boolean
  readonly limits?: RuleLimits
}

/**
 * R with a born child A that holds a delegated rule to create and admit children.
 * `subtree` widens the rule to A's whole subtree.
 */
export function delegated(
  init: DelegatedInit = {},
): { root: Identity; a: Identity; state: NetworkState; ruleId: NetworkRuleId; admissionId: NetworkAdmissionId } {
  const root = identity()
  const a = identity()
  const born = create(network(root), root, a)
  const targets: readonly ScopeTarget[] = [init.subtree === true ? { kind: 'subtree', id: a.nodeId } : { kind: 'node', id: a.nodeId }]
  const granted = issue(born.state, root, a.nodeId, { actions: ['child.create', 'child.join'], targets, redelegable: init.redelegable ?? false, limits: init.limits ?? {} })
  return { root, a, state: granted.state, ruleId: granted.ruleId, admissionId: born.admissionId }
}

/** An `admission.withdraw` operation with a fixed reason. */
export function withdraw(admissionId: NetworkAdmissionId): WithdrawOperation {
  return { type: 'admission.withdraw', admissionId, reason: 'audit' }
}

/** A `node.destroy` operation with a fixed reason. */
export function destroy(nodeId: NetworkNodeId): DestroyOperation {
  return { type: 'node.destroy', nodeId, reason: 'retired' }
}

/** An `edge.detach` operation with a fixed reason. */
export function detach(edgeId: NetworkEdgeId): DetachOperation {
  return { type: 'edge.detach', edgeId, reason: 'leave' }
}

/** An `admission.readmit` operation carrying no approvals. */
export function readmit(edgeId: NetworkEdgeId, basis: RuleBasis): ReadmitOperation {
  return { type: 'admission.readmit', admissionId: newAdmissionId(), edgeId, basis, approvals: [] }
}

/** The admission that currently opens one edge. */
export function openEdge(state: NetworkState, edgeId: NetworkEdgeId): Admission | undefined {
  return openAdmissionOf(state, edgeId)
}

/** The node that may currently withdraw one admission. */
export function deciderOf(state: NetworkState, admissionId: NetworkAdmissionId): NetworkNodeId {
  return sole(state.admissions.filter(admission => admission.admissionId === admissionId)).deciderId
}

/** The typed rejection a throwing body raised; throws naming anything else. */
export function failure(body: () => unknown): NetworkError {
  try {
    body()
  } catch (error) {
    if (error instanceof NetworkError) return error
    throw error
  }
  throw new Error('expected a NetworkError')
}

/** One tree exercising every delta kind; fourteen decisions stand. The seed carries the root, so no delta kind creates a lone node. */
export function fullTree(): NetworkState {
  const { root, a, state: granted, ruleId } = delegated({ redelegable: true })
  const underA = create(granted, a, identity(), { basis: ruleId })
  const outsider = identity()
  const joined = perform(underA.state, a, join(underA.state, a, a, outsider, { basis: ruleId }))
  const doomedChild = identity()
  const doomed = create(joined.state, a, doomedChild, { basis: ruleId, parentDeath: 'cascade' })
  const closed = perform(doomed.state, a, withdraw(underA.admissionId))
  const again = perform(closed.state, a, readmit(underA.edgeId, ruleId))
  const left = perform(again.state, outsider, detach(joined.operation.edgeId))
  const destroyed = perform(left.state, a, destroy(doomedChild.nodeId))
  const mode: ChangeModeOperation = {
    type: 'admission.changeMode',
    basis: 'root',
    rule: {
      ruleId: newRuleId(),
      holder: a.nodeId,
      effect: 'allow',
      scope: { actions: ['child.create', 'child.join'], targets: [{ kind: 'subtree', id: a.nodeId }] },
      mode: 'individual',
      limits: {},
      validUntil: LATER,
      redelegable: false,
    },
    existing: [again.operation.admissionId],
    reason: 'audit',
  }
  const changed = perform(destroyed.state, root, mode)
  const approvedChild = identity()
  const proposal = birth(a.nodeId, approvedChild, { basis: mode.rule.ruleId })
  const approved = perform(changed.state, a, { ...proposal, approvals: [approve(root, changed.state, proposal)] })
  const elsewhere = perform(approved.state, root, { type: 'host.bind', hostAccountId: brandString<HostAccountId>('uid:4242'), hostKey: admissionHost().publicKey })
  const sealed = perform(elsewhere.state, a, { type: 'op.abort', reason: 'cancelled' })
  return perform(sealed.state, root, { type: 'rule.revoke', ruleId, reason: 'retired' }).state
}
