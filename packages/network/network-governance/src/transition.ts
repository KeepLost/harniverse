/** The command reducer: verify, deduplicate, and apply one signed command to the network state. */
import { peerLinkMessage, verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { closeQueue, registerEndpoint, registerQueue, releaseEndpoint } from './address.ts'
import { admit, audienceOf, childCount, childQuota, issuedRule, refused, verifyConsent } from './admission.ts'
import { NetworkError, retryOf } from './errors.ts'
import { reservationMessage } from './host.ts'
import { commandDigest, commandMessage } from './proof.ts'
import { closed, withAdmission, withEdge, withHost, withNode, withPeerLink, withRule } from './records.ts'
import { authorize, targetCovers } from './rules.ts'
import { accepted, type Reduction } from './reduction.ts'
import {
  adoptSubtree, freezeSubtree, joinSubtree, restoreSubtree, splitsUnder, succeedSubtree,
} from './subtree.ts'
import { admissionOf, admissionPathOpen, admissionWithEdgeOf, edgeChildOf, edgeOf, hostOf, nodeOf, openAdmissionOf, openPeerLinkBetween, parentEdgeOf, peerLinkOf, revisionOf, ruleOf, subtreeOf } from './topology.ts'
import type {
  AbortOperation,
  Admission,
  AdmissionChange,
  BirthOperation,
  HostAccountId,
  HostBinding,
  HostBindOperation,
  HostKey,
  NetworkAdmissionId,
  NetworkCommand,
  NetworkDecision,
  NetworkEdgeId,
  NetworkErrorReason,
  NetworkId,
  NetworkNode,
  NetworkNodeId,
  ChangeModeOperation,
  NetworkOpId,
  NetworkOutcome,
  NetworkPeerLink,
  NetworkReceipt,
  NetworkRule,
  NetworkRuleId,
  NetworkState,
  ReadmitOperation,
  JoinOperation,
  ParentEdge,
  PeerCloseOperation,
  PeerOpenOperation,
  ReservationTicket,
  RuleBasis,
  RuleSpec,
  ScopeTarget,
} from './types.ts'
import { parseEnvelope } from './validate.ts'

/** The initial state of one network: its root, registered by the local owner. */
export interface NetworkSeed {
  /** Random identifier of the new network. */
  readonly networkId: NetworkId
  /** The instance that will be the root. */
  readonly rootId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the root's P-256 key. */
  readonly rootKey: string
  /** Kernel-provided account the root runs under. */
  readonly hostAccountId: HostAccountId
  /** Host admission services the owner registered at creation; they honor reservation tickets from the first decision on. */
  readonly hosts?: readonly HostKey[]
}

/**
 * Create one network's state before its first command.
 * @param seed - the network id, the root identity, its pinned key, its host account, and the host services registered at creation.
 * @returns the state holding only the live root and no decisions.
 */
export function createNetwork(seed: NetworkSeed): NetworkState {
  const hosts = seed.hosts ?? []
  return {
    network: { networkId: seed.networkId, rootId: seed.rootId, hosts },
    nodes: [{ nodeId: seed.rootId, identityKey: seed.rootKey, hostAccountId: seed.hostAccountId, life: 'live' }],
    edges: [],
    admissions: [],
    rules: [],
    hosts: hosts.map(host => ({ ...host, boundRevision: 0 })),
    peerLinks: [],
    endpoints: [],
    registrations: [],
    decisions: [],
  }
}

type RejectIds = { readonly opId?: NetworkOpId; readonly observedRevision?: number }

function reject(state: NetworkState, reason: NetworkErrorReason, detail: string, ids: RejectIds = {}): NetworkOutcome {
  return { ok: false, rejection: { reason, retry: retryOf(reason), detail, ...ids }, state }
}

/**
 * Submit one signed envelope.
 * The command is rebuilt from its wire form and the actor's signature and audience are verified.
 * A replay returns its original receipt, and a stale revision is refused before any transition.
 * @param state - the committed state.
 * @param envelope - the untrusted envelope.
 * @param now - the verifier's clock in Unix milliseconds.
 * @returns the receipt and next state, or the typed rejection with the state unchanged.
 */
export function applyNetworkCommand(state: NetworkState, envelope: unknown, now: number): NetworkOutcome {
  let command: NetworkCommand
  let actorSignature: string
  let reservation: ReservationTicket | undefined
  try {
    const parsed = parseEnvelope(envelope)
    command = parsed.command
    actorSignature = parsed.signature
    reservation = parsed.reservation
  } catch (error) {
    // The parser reports every malformed value as NetworkError and throws nothing else.
    const failure = error as NetworkError
    return reject(state, failure.reason, failure.detail)
  }
  if (command.networkId !== state.network.networkId) return reject(state, 'INVALID_COMMAND', 'command names another network', { opId: command.opId })
  const actor = nodeOf(state, command.actorId)
  if (actor === undefined || actor.life !== 'live' || command.audience !== state.network.networkId
    || !verifyPeerSignature(actor.identityKey, commandMessage(command), actorSignature)) {
    return reject(state, 'INVALID_PROOF', 'signature or audience does not match the actor', { opId: command.opId })
  }
  const digest = commandDigest(command)
  const prior = state.decisions.find(decision => decision.opId === command.opId && decision.actor === command.actorId)
  if (prior !== undefined) {
    if (prior.commandDigest === digest) {
      const receipt = { opId: prior.opId, revision: prior.revision, affectedIds: prior.affectedIds }
      return { ok: true, replayed: true, receipt, state }
    }
    return reject(state, 'OP_ID_CONFLICT', 'this operation id already committed different content', { opId: command.opId })
  }
  if (command.expectedRevision !== revisionOf(state)) {
    return reject(state, 'STALE_REVISION', 'the author read an older revision', { opId: command.opId, observedRevision: revisionOf(state) })
  }
  const result = reduce(state, command, now, reservation)
  if ('rejection' in result) return { ok: false, rejection: result.rejection, state }
  const revision = revisionOf(result.next) + 1
  const decision: NetworkDecision = {
    networkId: state.network.networkId,
    revision,
    committedAt: now,
    opId: command.opId,
    commandDigest: digest,
    actor: command.actorId,
    initiation: command.initiation,
    operation: command.operation.type,
    subject: result.change.subject,
    basis: result.change.basis,
    affectedIds: result.change.affectedIds,
    recipients: result.change.recipients,
    ...(result.change.reason === undefined ? {} : { reason: result.change.reason }),
    consumedApprovals: result.change.consumedApprovals,
    delta: result.change.delta,
  }
  const next = { ...result.next, decisions: [...result.next.decisions, decision] }
  const receipt: NetworkReceipt = { opId: decision.opId, revision, affectedIds: decision.affectedIds }
  return { ok: true, replayed: false, receipt, state: next }
}

function reduce(state: NetworkState, command: NetworkCommand, now: number, reservation: ReservationTicket | undefined): Reduction {
  const op = command.operation
  if (state.successor !== undefined && op.type !== 'subtree.succeed' && op.type !== 'subtree.restore') {
    return refused(command.opId, 'NETWORK_FROZEN', 'this network is frozen for a merge; nothing else commits here')
  }
  switch (op.type) {
    case 'child.create': return createChild(state, command, op, now, reservation)
    case 'child.join': return joinChild(state, command, op, now)
    case 'rule.delegate': return issueRule(state, command, op.rule, op.basis, now)
    case 'rule.revoke': return revokeRule(state, command, op.ruleId, op.reason, now)
    case 'admission.withdraw': return withdraw(state, command, op.admissionId, op.reason)
    case 'admission.changeMode': return changeMode(state, command, op, now)
    case 'admission.readmit': return readmit(state, command, op, now)
    case 'edge.detach': return detach(state, command, op.edgeId, op.reason, now)
    case 'host.bind': return bindHost(state, command, op)
    case 'op.abort': return abortOperation(state, command, op)
    case 'peer.open': return openPeerLink(state, command, op, now)
    case 'peer.close': return closePeerLink(state, command, op)
    case 'endpoint.register': return registerEndpoint(state, command, op)
    case 'endpoint.release': return releaseEndpoint(state, command, op)
    case 'queue.register': return registerQueue(state, command, op, now)
    case 'queue.close': return closeQueue(state, command, op)
    case 'subtree.join': return joinSubtree(state, command, op, now)
    case 'subtree.adopt': return adoptSubtree(state, command, op)
    case 'subtree.freeze': return freezeSubtree(state, command, op)
    case 'subtree.succeed': return succeedSubtree(state, command, op)
    case 'subtree.restore': return restoreSubtree(state, command, op)
    default: return destroy(state, command, op.nodeId, op.reason, now)
  }
}

function createChild(
  state: NetworkState, command: NetworkCommand, op: BirthOperation, now: number, reservation: ReservationTicket | undefined,
): Reduction {
  const { opId } = command
  if (nodeOf(state, op.child) !== undefined) return refused(opId, 'EXISTING_IDENTITY', 'the identity is already registered; join it instead')
  if (command.actorId !== op.parent) return refused(opId, 'DENIED', 'only the parent creates a child')
  if (edgeOf(state, op.edgeId) !== undefined || admissionOf(state, op.admissionId) !== undefined) return refused(opId, 'INVALID_COMMAND', 'edge or admission id already used')
  if (!admissionPathOpen(state, op.parent)) return refused(opId, 'DENIED', 'the parent has no open admission path')
  if (op.freeExceptions.some(exception => exception.instanceId === op.child)) return refused(opId, 'INVALID_COMMAND', 'the new identity cannot be one of its own exceptions')
  const quota = childQuota(state, op.basis)
  if (quota !== undefined && childCount(state, op.parent) >= quota) return refused(opId, 'QUOTA_EXCEEDED', `the parent already has ${String(quota)} attached children`)
  const verified = reservationFailure(state, command, op, reservation, now)
  if (!('reservation' in verified)) return verified
  const targets: readonly ScopeTarget[] = [{ kind: 'node', id: op.parent }, { kind: 'host', id: op.hostAccountId }]
  const admitted = admit(state, command, op, op.parent, op.basis, op.approvals, 'child.create', targets, now)
  if ('rejection' in admitted) return admitted
  const revision = revisionOf(state) + 1
  const node: NetworkNode = { nodeId: op.child, identityKey: op.childKey, hostAccountId: op.hostAccountId, life: 'live' }
  const edge: ParentEdge = {
    edgeId: op.edgeId,
    parentId: op.parent,
    childId: op.child,
    kind: 'born',
    parentDeath: op.parentDeath,
    evidence: { kind: 'birth', revision, signatures: admitted.consumed },
    state: 'attached',
  }
  const admission: Admission = {
    admissionId: op.admissionId,
    edgeId: op.edgeId,
    deciderId: admitted.deciderId,
    basis: op.basis,
    approvers: admitted.approvers,
    openedRevision: revision,
  }
  return accepted(withAdmission(withEdge(withNode(state, node), edge), admission), {
    subject: op.child,
    basis: op.basis,
    affectedIds: [op.child, op.edgeId, op.admissionId],
    recipients: [op.child],
    consumedApprovals: admitted.consumed,
    delta: {
      kind: 'admission.opened', edge, admission, node, exceptions: op.freeExceptions,
      reservation: { reservationId: verified.reservation.reservationId, hostGeneration: verified.reservation.hostGeneration },
    },
  })
}

/**
 * Refuse a birth whose reservation is absent, expired, or not the bound host's signature over exactly this command.
 * @param state - the committed state.
 * @param command - the birth command.
 * @param op - its operation.
 * @param reservation - the ticket carried beside the command.
 * @param now - the verifier's clock in Unix milliseconds.
 * @returns the refusal, or the verified ticket once the reservation stands.
 */
function reservationFailure(
  state: NetworkState, command: NetworkCommand, op: BirthOperation, reservation: ReservationTicket | undefined, now: number,
): Reduction | ReservationTicket {
  const { opId } = command
  if (reservation === undefined) return refused(opId, 'INVALID_PROOF', 'a birth carries no host reservation')
  const bound = hostOf(state, op.hostAccountId)
  if (bound === undefined) return refused(opId, 'NOT_FOUND', 'no host admission service is bound to this account')
  const { reservation: held } = reservation
  const parent = nodeOf(state, op.parent)
  const root = nodeOf(state, state.network.rootId)
  const own = held.networkId === command.networkId && held.opId === command.opId && held.actorId === command.actorId
    && held.childId === op.child && held.childKey === op.childKey && held.hostAccountId === op.hostAccountId
    && held.commandDigest === commandDigest(command)
    && parent !== undefined && held.parentKey === parent.identityKey && root !== undefined && held.rootKey === root.identityKey
    && held.rootId === state.network.rootId
  if (!own || !verifyPeerSignature(bound.hostKey, reservationMessage(held), reservation.signature)) {
    return refused(opId, 'INVALID_PROOF', 'the reservation is not the bound host\'s signature over this birth')
  }
  if (now >= held.expiresAt) return refused(opId, 'EXPIRED', 'the host reservation expired')
  return reservation
}

function joinChild(state: NetworkState, command: NetworkCommand, op: JoinOperation, now: number): Reduction {
  const { opId } = command
  const registered = nodeOf(state, op.child)
  const born: NetworkNode = { nodeId: op.child, identityKey: op.childKey, hostAccountId: op.hostAccountId, life: 'live' }
  if (registered?.life === 'destroyed') return refused(opId, 'DENIED', 'a destroyed identity never joins again')
  if (registered !== undefined && registered.identityKey !== op.childKey) return refused(opId, 'INVALID_PROOF', 'another key claims a registered identity')
  const actorIsParent = command.actorId === op.parent
  if (!actorIsParent && (registered === undefined || command.actorId !== op.child)) return refused(opId, 'DENIED', 'only an endpoint may join')
  if (edgeOf(state, op.edgeId) !== undefined || admissionOf(state, op.admissionId) !== undefined) return refused(opId, 'INVALID_COMMAND', 'edge or admission id already used')
  const parent = nodeOf(state, op.parent)
  if (parent === undefined) return refused(opId, 'NOT_FOUND', 'the parent identity is not registered')
  if (parent.life !== 'live' || !admissionPathOpen(state, op.parent)) return refused(opId, 'DENIED', 'the parent has no open admission path')
  const base = registered === undefined ? withNode(state, born) : state
  const endpoint = actorIsParent ? op.child : op.parent
  const role = actorIsParent ? 'child' : 'parent'
  const consent = verifyConsent(base, command, op, op.consent, endpoint, role, now)
  if (consent !== undefined) return consent
  if (parentEdgeOf(base, op.child) !== undefined) return refused(opId, 'PARENT_CONFLICT', 'the child already has an attached parent')
  if (subtreeOf(base, op.child).includes(op.parent)) return refused(opId, 'CYCLE', 'the parent lies inside the child subtree')
  if (base.edges.some(edge => edge.parentId === op.child && edge.state === 'attached')) return refused(opId, 'HAS_SUBTREE', 'a node with attached children joins through a subtree merge')
  const quota = childQuota(state, op.basis)
  if (quota !== undefined && childCount(state, op.parent) >= quota) return refused(opId, 'QUOTA_EXCEEDED', `the parent already has ${String(quota)} attached children`)
  const targets: readonly ScopeTarget[] = [{ kind: 'node', id: op.parent }, { kind: 'node', id: op.child }, { kind: 'host', id: op.hostAccountId }]
  const admitted = admit(base, command, op, op.parent, op.basis, op.approvals, 'child.join', targets, now)
  if ('rejection' in admitted) return admitted
  const revision = revisionOf(state) + 1
  const edge: ParentEdge = {
    edgeId: op.edgeId,
    parentId: op.parent,
    childId: op.child,
    kind: 'joined',
    parentDeath: 'detach',
    evidence: { kind: 'consent', revision, signatures: [op.consent.signature] },
    state: 'attached',
  }
  const admission: Admission = {
    admissionId: op.admissionId,
    edgeId: op.edgeId,
    deciderId: admitted.deciderId,
    basis: op.basis,
    approvers: admitted.approvers,
    openedRevision: revision,
  }
  return accepted(withAdmission(withEdge(base, edge), admission), {
    subject: op.child,
    basis: op.basis,
    affectedIds: [op.child, op.edgeId, op.admissionId],
    recipients: [op.parent, op.child],
    consumedApprovals: admitted.consumed,
    delta: registered === undefined
      ? { kind: 'admission.opened', edge, admission, node: born, exceptions: op.freeExceptions }
      : { kind: 'admission.opened', edge, admission, exceptions: op.freeExceptions },
  })
}

function bindHost(state: NetworkState, command: NetworkCommand, op: HostBindOperation): Reduction {
  const { opId } = command
  if (command.actorId !== state.network.rootId) return refused(opId, 'DENIED', 'only the root binds a host admission service')
  const host: HostBinding = { hostAccountId: op.hostAccountId, hostKey: op.hostKey, boundRevision: revisionOf(state) + 1 }
  return accepted(withHost(state, host), {
    subject: op.hostAccountId,
    basis: 'root',
    affectedIds: [op.hostAccountId],
    recipients: [state.network.rootId],
    consumedApprovals: [],
    delta: { kind: 'host.bound', host },
  })
}

function abortOperation(state: NetworkState, command: NetworkCommand, op: AbortOperation): Reduction {
  return accepted(state, {
    subject: command.opId,
    basis: 'root',
    affectedIds: [command.opId],
    recipients: [command.actorId],
    reason: op.reason,
    consumedApprovals: [],
    delta: { kind: 'op.aborted', opId: command.opId },
  })
}

/**
 * Open one bilateral peer link: the actor's command signature is its consent, the other endpoint's consent rides the operation.
 * Both endpoints must be live nodes on open paths, each end's gates must allow the link, and no open link may bind them already.
 */
function openPeerLink(state: NetworkState, command: NetworkCommand, op: PeerOpenOperation, now: number): Reduction {
  const { opId } = command
  const other = command.actorId === op.left ? op.right : command.actorId === op.right ? op.left : undefined
  if (other === undefined) return refused(opId, 'DENIED', 'only an endpoint opens a peer link')
  if (peerLinkOf(state, op.linkId) !== undefined) return refused(opId, 'INVALID_COMMAND', 'link id already used')
  if (op.left === op.right) return refused(opId, 'INVALID_COMMAND', 'the two endpoints of a link differ')
  if (nodeOf(state, op.left) === undefined || nodeOf(state, op.right) === undefined) {
    return refused(opId, 'NOT_FOUND', 'both endpoints must be registered nodes')
  }
  if (!admissionPathOpen(state, op.left) || !admissionPathOpen(state, op.right)) {
    return refused(opId, 'DENIED', 'an endpoint has no open admission path')
  }
  if (openPeerLinkBetween(state, op.left, op.right) !== undefined) return refused(opId, 'DENIED', 'an open link already binds these endpoints')
  if (op.consent.endpointId !== other) return refused(opId, 'INVALID_PROOF', 'the consent must come from the endpoint opposite the actor')
  if (op.consent.expiresAt <= now) return refused(opId, 'EXPIRED', 'the link consent expired')
  const consentKey = nodeOf(state, other)?.identityKey
  if (consentKey === undefined
    || !verifyPeerSignature(consentKey, peerLinkMessage(op.linkId, op.left, op.right, op.consent.expiresAt), op.consent.signature)) {
    return refused(opId, 'INVALID_PROOF', 'the consent is not the other endpoint\'s signature over this link')
  }
  // The other endpoint consented by signature; a deny rule it holds still stops the link.
  const targets: readonly ScopeTarget[] = [{ kind: 'node', id: op.left }, { kind: 'node', id: op.right }]
  const opposite = authorize(state, { actorId: other, action: 'peer.open', targets, now })
  if (opposite.kind === 'deny') return refused(opId, 'DENIED', 'a deny rule blocks the link at the other endpoint')
  const admitted = admit(state, command, op, command.actorId, op.basis, op.approvals, 'peer.open', targets, now)
  if ('rejection' in admitted) return admitted
  const link: NetworkPeerLink = {
    linkId: op.linkId, left: op.left, right: op.right, openedRevision: revisionOf(state) + 1, consent: op.consent,
  }
  return accepted(withPeerLink(state, link), {
    subject: op.linkId,
    basis: op.basis,
    affectedIds: [op.linkId],
    recipients: audienceOf(state, [op.left, op.right]),
    consumedApprovals: admitted.consumed,
    delta: { kind: 'peerLink.opened', link },
  })
}

/** Close one peer link from either endpoint alone; the closure is final and the link id is never reused. */
function closePeerLink(state: NetworkState, command: NetworkCommand, op: PeerCloseOperation): Reduction {
  const { opId } = command
  const link = peerLinkOf(state, op.linkId)
  if (link === undefined) return refused(opId, 'NOT_FOUND', 'unknown peer link')
  if (link.closedRevision !== undefined) return refused(opId, 'DENIED', 'the peer link is already closed')
  if (command.actorId !== link.left && command.actorId !== link.right) return refused(opId, 'DENIED', 'only an endpoint closes a peer link')
  const closedLink: NetworkPeerLink = { ...link, closedRevision: revisionOf(state) + 1, closedBy: command.actorId }
  return accepted(withPeerLink(state, closedLink), {
    subject: op.linkId,
    basis: 'root',
    affectedIds: [op.linkId],
    recipients: audienceOf(state, [link.left, link.right]),
    reason: op.reason,
    consumedApprovals: [],
    delta: { kind: 'peerLink.closed', link: closedLink },
  })
}

function issueRule(state: NetworkState, command: NetworkCommand, spec: RuleSpec, basis: RuleBasis, now: number): Reduction {
  const rule = issuedRule(state, command, spec, basis, now)
  if ('rejection' in rule) return rule
  return accepted(withRule(state, rule), {
    subject: rule.ruleId,
    basis,
    affectedIds: [rule.ruleId],
    recipients: [rule.holder],
    consumedApprovals: [],
    delta: { kind: 'rule.issued', rule },
  })
}

function revokeRule(state: NetworkState, command: NetworkCommand, ruleId: NetworkRuleId, reason: string, now: number): Reduction {
  const { opId } = command
  const rule = ruleOf(state, ruleId)
  if (rule === undefined) return refused(opId, 'NOT_FOUND', 'unknown rule')
  if (rule.issuer !== command.actorId) return refused(opId, 'NOT_DECIDER', 'only the issuer revokes its rule')
  if (rule.revokedAt !== undefined) return refused(opId, 'DENIED', 'the rule is already revoked')
  const revoked: NetworkRule = { ...rule, revokedAt: now }
  return accepted(withRule(state, revoked), {
    subject: rule.ruleId,
    basis: rule.basis,
    affectedIds: [rule.ruleId],
    recipients: [rule.holder],
    reason,
    consumedApprovals: [],
    delta: { kind: 'rule.revoked', rule: revoked },
  })
}

function withdraw(state: NetworkState, command: NetworkCommand, admissionId: NetworkAdmissionId, reason: string): Reduction {
  const { opId } = command
  const found = admissionWithEdgeOf(state, admissionId)
  if (found === undefined) return refused(opId, 'NOT_FOUND', 'unknown admission')
  const { admission, edge } = found
  if (admission.closedRevision !== undefined) return refused(opId, 'ADMISSION_CLOSED', 'the admission is already closed')
  if (admission.deciderId !== command.actorId) return refused(opId, 'NOT_DECIDER', 'only the decider withdraws an admission')
  const shut = closed(admission, revisionOf(state) + 1)
  return accepted(withAdmission(state, shut), {
    subject: admission.admissionId,
    basis: admission.basis,
    affectedIds: [admission.admissionId],
    recipients: audienceOf(state, [edge.childId, edge.parentId, ...subtreeOf(state, edge.childId)]),
    reason,
    consumedApprovals: [],
    delta: { kind: 'admission.closed', admission: shut },
  })
}

function changeMode(state: NetworkState, command: NetworkCommand, op: ChangeModeOperation, now: number): Reduction {
  const { opId } = command
  if (op.rule.effect !== 'allow') return refused(opId, 'INVALID_COMMAND', 'a mode rule must allow')
  const rule = issuedRule(state, command, op.rule, op.basis, now)
  if ('rejection' in rule) return rule
  const changed: AdmissionChange[] = []
  const touched: NetworkNodeId[] = [rule.holder]
  for (const admissionId of op.existing) {
    const found = admissionWithEdgeOf(state, admissionId)
    if (found === undefined) return refused(opId, 'NOT_FOUND', 'unknown admission')
    const { admission, edge } = found
    if (admission.closedRevision !== undefined || edge.state !== 'attached') return refused(opId, 'ADMISSION_CLOSED', 'a listed admission is already closed')
    if (!subtreeOf(state, command.actorId).includes(admission.deciderId)) return refused(opId, 'DENIED', 'only the current decider or one of its ancestors takes an admission over')
    if (!rule.scope.targets.some(target => targetCovers(state, target, { kind: 'node', id: edge.childId }))) {
      return refused(opId, 'SCOPE_VIOLATION', 'a listed admission lies outside the rule scope')
    }
    touched.push(edge.childId, edge.parentId)
    changed.push({
      before: admission,
      after: {
        ...admission,
        deciderId: command.actorId,
        approvers: [command.actorId, ...admission.approvers.filter(id => id !== command.actorId)],
      },
    })
  }
  const next = changed.reduce((current, entry) => withAdmission(current, entry.after), withRule(state, rule))
  return accepted(next, {
    subject: rule.ruleId,
    basis: op.basis,
    affectedIds: [rule.ruleId, ...op.existing],
    recipients: audienceOf(state, touched),
    reason: op.reason,
    consumedApprovals: [],
    delta: { kind: 'admission.modeChanged', rule, changed },
  })
}

function readmit(state: NetworkState, command: NetworkCommand, op: ReadmitOperation, now: number): Reduction {
  const { opId } = command
  const found = edgeChildOf(state, op.edgeId)
  if (found === undefined) return refused(opId, 'NOT_FOUND', 'unknown edge')
  const { edge } = found
  if (edge.state !== 'attached') return refused(opId, 'DENIED', 'an ended edge never re-admits')
  if (openAdmissionOf(state, op.edgeId) !== undefined) return refused(opId, 'DENIED', 'the edge already has an open admission')
  if (admissionOf(state, op.admissionId) !== undefined) return refused(opId, 'INVALID_COMMAND', 'admission id already used')
  if (command.actorId !== edge.parentId) return refused(opId, 'DENIED', 'only the parent readmits')
  if (!admissionPathOpen(state, edge.parentId)) return refused(opId, 'DENIED', 'the parent has no open admission path')
  const action = edge.kind === 'born' ? 'child.create' : 'child.join'
  const targets: readonly ScopeTarget[] = [{ kind: 'node', id: edge.parentId }, { kind: 'node', id: edge.childId }, { kind: 'host', id: found.child.hostAccountId }]
  const admitted = admit(state, command, op, edge.parentId, op.basis, op.approvals, action, targets, now)
  if ('rejection' in admitted) return admitted
  const admission: Admission = {
    admissionId: op.admissionId,
    edgeId: op.edgeId,
    deciderId: admitted.deciderId,
    basis: op.basis,
    approvers: admitted.approvers,
    openedRevision: revisionOf(state) + 1,
  }
  return accepted(withAdmission(state, admission), {
    subject: op.admissionId,
    basis: op.basis,
    affectedIds: [op.admissionId, op.edgeId],
    recipients: [edge.parentId, edge.childId],
    consumedApprovals: admitted.consumed,
    delta: { kind: 'admission.opened', edge, admission },
  })
}

function detach(state: NetworkState, command: NetworkCommand, edgeId: NetworkEdgeId, reason: string, now: number): Reduction {
  const { opId } = command
  const edge = edgeOf(state, edgeId)
  if (edge === undefined) return refused(opId, 'NOT_FOUND', 'unknown edge')
  if (edge.state !== 'attached') return refused(opId, 'DENIED', 'the edge already ended')
  if (command.actorId !== edge.parentId && command.actorId !== edge.childId) return refused(opId, 'DENIED', 'only an endpoint may detach')
  if (edge.kind !== 'joined') return refused(opId, 'BIRTH_IMMUTABLE', 'a born edge never detaches')
  const revision = revisionOf(state) + 1
  const admissions = state.admissions
    .filter(admission => admission.edgeId === edgeId && admission.closedRevision === undefined)
    .map(admission => closed(admission, revision))
  const ended: ParentEdge = { ...edge, state: 'ended', endedAt: now }
  const next = admissions.reduce((current, admission) => withAdmission(current, admission), withEdge(state, ended))
  const splits = splitsUnder(next, revision, [edge.childId])
  return accepted(next, {
    subject: edgeId,
    basis: 'root',
    affectedIds: [edgeId, ...admissions.map(admission => admission.admissionId)],
    recipients: audienceOf(state, [edge.parentId, edge.childId, ...subtreeOf(next, edge.childId)]),
    reason,
    consumedApprovals: [],
    delta: { kind: 'edge.ended', edge: ended, admissions, ...(splits.length === 0 ? {} : { splits }) },
  })
}

function destroy(state: NetworkState, command: NetworkCommand, nodeId: NetworkNodeId, reason: string, now: number): Reduction {
  const { opId } = command
  const node = nodeOf(state, nodeId)
  if (node === undefined) return refused(opId, 'NOT_FOUND', 'unknown node')
  if (node.life !== 'live') return refused(opId, 'ALREADY_DESTROYED', 'the identity is already a tombstone')
  const own = parentEdgeOf(state, nodeId)
  const creator = own !== undefined && own.kind === 'born' && own.parentId === command.actorId
  if (command.actorId !== nodeId && !creator) return refused(opId, 'DENIED', 'only the instance or its born creator destroys it')
  const doomed = new Set<NetworkNodeId>([nodeId])
  for (const member of doomed) {
    for (const edge of state.edges) {
      if (edge.state === 'attached' && edge.parentId === member && edge.parentDeath === 'cascade') doomed.add(edge.childId)
    }
  }
  const revision = revisionOf(state) + 1
  const edges = state.edges.filter(edge => edge.state === 'attached' && (doomed.has(edge.childId) || doomed.has(edge.parentId)))
  const ended = edges.map(edge => ({ ...edge, state: 'ended' as const, endedAt: now }))
  const endedIds = new Set(ended.map(edge => edge.edgeId))
  const admissions = state.admissions
    .filter(admission => admission.closedRevision === undefined && endedIds.has(admission.edgeId))
    .map(admission => closed(admission, revision))
  const nodes = state.nodes.filter(candidate => doomed.has(candidate.nodeId)).map(candidate => ({ ...candidate, life: 'destroyed' as const }))
  const withEdges = ended.reduce((current, edge) => withEdge(current, edge), state)
  const withAdmissions = admissions.reduce((current, admission) => withAdmission(current, admission), withEdges)
  const next = nodes.reduce((current, dead) => withNode(current, dead), withAdmissions)
  const survivors = ended.filter(edge => !doomed.has(edge.childId)).map(edge => edge.childId)
  const splits = splitsUnder(next, revision, survivors)
  return accepted(next, {
    subject: nodeId,
    basis: 'root',
    affectedIds: [...doomed, ...ended.map(edge => edge.edgeId), ...admissions.map(admission => admission.admissionId)],
    recipients: audienceOf(state, edges.flatMap(edge => [edge.parentId, edge.childId])),
    reason,
    consumedApprovals: [],
    delta: { kind: 'node.destroyed', nodes, edges: ended, admissions, ...(splits.length === 0 ? {} : { splits }) },
  })
}
