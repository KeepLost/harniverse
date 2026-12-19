/** Strict wire parsing: every command is rebuilt field by field from untrusted JSON. */
import { createPublicKey } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import { normalizeMethod, normalizeOrigin, normalizePath, normalizePrefix } from './endpoint.ts'
import { NetworkError } from './errors.ts'
import type { CanonicalValue } from './canonical.ts'
import type {
  AccountException,
  Admission,
  AdmissionChange,
  ApprovalProof,
  ApprovalRole,
  AuthorizationInput,
  DecisionDelta,
  FreeStartTicket,
  HostAccountId,
  HostBinding,
  HostKey,
  Initiation,
  LinkConsent,
  NetworkAction,
  NetworkAdmissionId,
  NetworkCommand,
  NetworkDecision,
  NetworkEdgeId,
  NetworkId,
  NetworkLease,
  NetworkLeaseId,
  NetworkNode,
  NetworkNodeId,
  NetworkOperation,
  NetworkOperationName,
  NetworkOpId,
  NetworkPeerLink,
  NetworkPeerLinkId,
  NetworkPermit,
  NetworkPermitId,
  NetworkReadProof,
  NetworkRule,
  RequestApproval,
  ReservationTicket,
  NetworkRuleId,
  ParentEdge,
  RuleBasis,
  RuleLimits,
  RuleScope,
  RuleSpec,
  ScopeTarget,
} from './types.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const BASE64URL = /^[A-Za-z0-9_-]+$/u
const VISIBLE_ASCII = /^[\x21-\x7e]+$/u

const ACTIONS = [
  'child.create',
  'child.join',
  'free.start',
  'peer.open',
  'peer.use',
  'queue.publish',
  'queue.read',
  'queue.subscribe',
  'queue.audit',
  'rest.call',
  'file.export',
  'file.import',
] as const satisfies readonly NetworkAction[]

const OPERATION_NAMES = [
  'child.create',
  'child.join',
  'rule.delegate',
  'rule.revoke',
  'admission.withdraw',
  'admission.changeMode',
  'admission.readmit',
  'edge.detach',
  'node.destroy',
  'host.bind',
  'op.abort',
  'peer.open',
  'peer.close',
] as const satisfies readonly NetworkOperationName[]

const ROLES = ['approver', 'parent', 'child'] as const satisfies readonly ApprovalRole[]

/** One parsed envelope: the rebuilt command, the actor's detached signature, and a birth's reservation. */
export interface ParsedEnvelope {
  /** The command, rebuilt from validated fields only. */
  readonly command: NetworkCommand
  /** The actor's base64url signature over the command message. */
  readonly signature: string
  /** The host's reservation a birth carries beside its command; absent for every other operation. */
  readonly reservation?: ReservationTicket
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function shape(value: unknown, label: string, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) throw new NetworkError('INVALID_COMMAND', `${label} must be an object`)
  if (Object.keys(value).length !== keys.length || keys.some(key => !(key in value))) {
    throw new NetworkError('INVALID_COMMAND', `${label} must carry exactly ${keys.join(', ')}`)
  }
  return value
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new NetworkError('INVALID_COMMAND', `${label} must be a string of 1 to ${String(max)} characters`)
  }
  return value
}

function integer(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new NetworkError('INVALID_COMMAND', `${label} must be a non-negative safe integer`)
  }
  return value as number
}

function array(value: unknown, label: string, max: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new NetworkError('INVALID_COMMAND', `${label} must be an array of at most ${String(max)} items`)
  }
  return value
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  const member = text(value, label, 64)
  if (!allowed.includes(member as T)) {
    throw new NetworkError('INVALID_COMMAND', `${label} must be one of ${allowed.join(', ')}`)
  }
  return member as T
}

function uuidText(value: unknown, label: string): string {
  const member = text(value, label, 36)
  if (!UUID.test(member)) throw new NetworkError('INVALID_COMMAND', `${label} must be a lowercase UUID`)
  return member
}

const asAdmissionId = (value: unknown, label: string): NetworkAdmissionId => brandString<NetworkAdmissionId>(uuidText(value, label))
const asEdgeId = (value: unknown, label: string): NetworkEdgeId => brandString<NetworkEdgeId>(uuidText(value, label))
const asNetworkId = (value: unknown, label: string): NetworkId => brandString<NetworkId>(uuidText(value, label))
const asNodeId = (value: unknown, label: string): NetworkNodeId => brandString<NetworkNodeId>(uuidText(value, label))
const asOperationId = (value: unknown, label: string): NetworkOpId => brandString<NetworkOpId>(uuidText(value, label))
const asRuleId = (value: unknown, label: string): NetworkRuleId => brandString<NetworkRuleId>(uuidText(value, label))
const asPeerLinkId = (value: unknown, label: string): NetworkPeerLinkId => brandString<NetworkPeerLinkId>(uuidText(value, label))

function host(value: unknown, label: string): HostAccountId {
  const member = text(value, label, 128)
  if (!VISIBLE_ASCII.test(member)) throw new NetworkError('INVALID_COMMAND', `${label} must be visible ASCII`)
  return brandString<HostAccountId>(member)
}

function signature(value: unknown, label: string): string {
  const member = text(value, label, 512)
  if (!BASE64URL.test(member)) throw new NetworkError('INVALID_COMMAND', `${label} must be base64url`)
  return member
}

function ecKey(value: unknown, label: string): string {
  const member = signature(value, label)
  let valid = false
  try {
    valid = createPublicKey({ key: Buffer.from(member, 'base64url'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ec'
  } catch {
    // createPublicKey throws on malformed DER; the check below reports it like a non-EC key.
  }
  if (!valid) throw new NetworkError('INVALID_COMMAND', `${label} must be a base64url SPKI EC public key`)
  return member
}

function basis(value: unknown): RuleBasis {
  return value === 'root' ? 'root' : asRuleId(value, 'basis')
}

function approval(value: unknown): ApprovalProof {
  const record = shape(value, 'approval', ['approverId', 'role', 'expiresAt', 'signature'])
  return {
    approverId: asNodeId(record.approverId, 'approval.approverId'),
    role: oneOf(record.role, ROLES, 'approval.role'),
    expiresAt: integer(record.expiresAt, 'approval.expiresAt'),
    signature: signature(record.signature, 'approval.signature'),
  }
}

function approvals(value: unknown): readonly ApprovalProof[] {
  return array(value, 'approvals', 16).map(approval)
}

function target(value: unknown, request = false): ScopeTarget {
  if (!isRecord(value)) throw new NetworkError('INVALID_COMMAND', 'target must be an object')
  const kind = oneOf(value.kind, ['node', 'subtree', 'host', 'endpoint'], 'target.kind')
  if (kind === 'endpoint') return endpointTarget(value, request)
  const record = shape(value, 'target', ['kind', 'id'])
  switch (kind) {
    case 'host': return { kind: 'host', id: host(record.id, 'target.id') }
    case 'subtree': return { kind: 'subtree', id: asNodeId(record.id, 'target.id') }
    default: return { kind: 'node', id: asNodeId(record.id, 'target.id') }
  }
}

/** A request target may name the concrete path it asks for; a rule never does. */
function endpointTarget(value: unknown, request: boolean): ScopeTarget {
  const record = optionalShape(value, 'target', ['kind', 'id'], request ? ['method', 'prefix', 'path'] : ['method', 'prefix'])
  return {
    kind: 'endpoint',
    id: normalizeOrigin(text(record.id, 'target.id', 2048)),
    ...(record.method === undefined ? {} : { method: normalizeMethod(text(record.method, 'target.method', 32)) }),
    ...(record.prefix === undefined ? {} : { prefix: normalizePrefix(text(record.prefix, 'target.prefix', 2048)) }),
    ...(record.path === undefined ? {} : { path: normalizePath(text(record.path, 'target.path', 2048)) }),
  }
}

function limits(value: unknown): RuleLimits {
  if (!isRecord(value) || Object.keys(value).some(key => key !== 'maxChildren')) {
    throw new NetworkError('INVALID_COMMAND', 'limits may only carry maxChildren')
  }
  const { maxChildren } = value
  if (maxChildren === undefined) return {}
  const bound = integer(maxChildren, 'limits.maxChildren')
  if (bound === 0) throw new NetworkError('INVALID_COMMAND', 'limits.maxChildren must be positive')
  return { maxChildren: bound }
}

function scope(value: unknown): RuleScope {
  const record = shape(value, 'scope', ['actions', 'targets'])
  return {
    actions: array(record.actions, 'scope.actions', ACTIONS.length).map(action => oneOf(action, ACTIONS, 'scope.actions')),
    targets: array(record.targets, 'scope.targets', 64).map(item => target(item)),
  }
}

function ruleSpec(value: unknown): RuleSpec {
  return ruleFields(shape(value, 'rule', ['ruleId', 'holder', 'effect', 'scope', 'mode', 'limits', 'validUntil', 'redelegable']))
}

function ruleFields(record: Record<string, unknown>): RuleSpec {
  if (typeof record.redelegable !== 'boolean') throw new NetworkError('INVALID_COMMAND', 'rule.redelegable must be a boolean')
  return {
    ruleId: asRuleId(record.ruleId, 'rule.ruleId'),
    holder: asNodeId(record.holder, 'rule.holder'),
    effect: oneOf(record.effect, ['allow', 'deny'], 'rule.effect'),
    scope: scope(record.scope),
    mode: oneOf(record.mode, ['delegated', 'individual'], 'rule.mode'),
    limits: limits(record.limits),
    validUntil: integer(record.validUntil, 'rule.validUntil'),
    redelegable: record.redelegable,
  }
}

/**
 * Rebuild one envelope from untrusted JSON.
 * @param value - the wire envelope.
 * @returns the validated command and its detached signature.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for any unknown field, enum, or malformed value.
 */
export function parseEnvelope(value: unknown): ParsedEnvelope {
  const envelope = optionalShape(value, 'envelope', ['command', 'proof'], ['reservation'])
  const proof = shape(envelope.proof, 'proof', ['signature'])
  const record = shape(envelope.command, 'command', ['v', 'networkId', 'opId', 'expectedRevision', 'actorId', 'audience', 'initiation', 'operation'])
  if (record.v !== 1) throw new NetworkError('INVALID_COMMAND', 'unsupported command version')
  return {
    command: {
      v: 1,
      networkId: asNetworkId(record.networkId, 'command.networkId'),
      opId: asOperationId(record.opId, 'command.opId'),
      expectedRevision: integer(record.expectedRevision, 'command.expectedRevision'),
      actorId: asNodeId(record.actorId, 'command.actorId'),
      audience: asNetworkId(record.audience, 'command.audience'),
      initiation: initiation(record.initiation),
      operation: operation(record.operation),
    },
    signature: signature(proof.signature, 'proof.signature'),
    ...(envelope.reservation === undefined ? {} : { reservation: parseReservationTicket(envelope.reservation) }),
  }
}

function operation(value: unknown): NetworkOperation {
  if (!isRecord(value)) throw new NetworkError('INVALID_COMMAND', 'operation must be an object')
  switch (oneOf(value.type, OPERATION_NAMES, 'operation.type')) {
    case 'child.create': {
      const record = shape(value, 'child.create', [
        'type', 'edgeId', 'admissionId', 'parent', 'child', 'childKey', 'hostAccountId', 'parentDeath', 'basis', 'approvals', 'freeExceptions',
      ])
      return {
        type: 'child.create',
        edgeId: asEdgeId(record.edgeId, 'child.create.edgeId'),
        admissionId: asAdmissionId(record.admissionId, 'child.create.admissionId'),
        parent: asNodeId(record.parent, 'child.create.parent'),
        child: asNodeId(record.child, 'child.create.child'),
        childKey: ecKey(record.childKey, 'child.create.childKey'),
        hostAccountId: host(record.hostAccountId, 'child.create.hostAccountId'),
        parentDeath: oneOf(record.parentDeath, ['survive', 'cascade'], 'child.create.parentDeath'),
        basis: basis(record.basis),
        approvals: approvals(record.approvals),
        freeExceptions: exceptions(record.freeExceptions),
      }
    }
    case 'child.join': {
      const record = shape(value, 'child.join', [
        'type', 'edgeId', 'admissionId', 'parent', 'child', 'childKey', 'hostAccountId', 'basis', 'consent', 'approvals', 'freeExceptions',
      ])
      return {
        type: 'child.join',
        edgeId: asEdgeId(record.edgeId, 'child.join.edgeId'),
        admissionId: asAdmissionId(record.admissionId, 'child.join.admissionId'),
        parent: asNodeId(record.parent, 'child.join.parent'),
        child: asNodeId(record.child, 'child.join.child'),
        childKey: ecKey(record.childKey, 'child.join.childKey'),
        hostAccountId: host(record.hostAccountId, 'child.join.hostAccountId'),
        basis: basis(record.basis),
        consent: approval(record.consent),
        approvals: approvals(record.approvals),
        freeExceptions: exceptions(record.freeExceptions),
      }
    }
    case 'rule.delegate': {
      const record = shape(value, 'rule.delegate', ['type', 'rule', 'basis'])
      return { type: 'rule.delegate', rule: ruleSpec(record.rule), basis: basis(record.basis) }
    }
    case 'rule.revoke': {
      const record = shape(value, 'rule.revoke', ['type', 'ruleId', 'reason'])
      return { type: 'rule.revoke', ruleId: asRuleId(record.ruleId, 'rule.revoke.ruleId'), reason: text(record.reason, 'reason', 512) }
    }
    case 'admission.withdraw': {
      const record = shape(value, 'admission.withdraw', ['type', 'admissionId', 'reason'])
      return {
        type: 'admission.withdraw',
        admissionId: asAdmissionId(record.admissionId, 'admission.withdraw.admissionId'),
        reason: text(record.reason, 'reason', 512),
      }
    }
    case 'admission.changeMode': {
      const record = shape(value, 'admission.changeMode', ['type', 'basis', 'rule', 'existing', 'reason'])
      return {
        type: 'admission.changeMode',
        basis: basis(record.basis),
        rule: ruleSpec(record.rule),
        existing: array(record.existing, 'existing', 256).map(id => asAdmissionId(id, 'existing')),
        reason: text(record.reason, 'reason', 512),
      }
    }
    case 'admission.readmit': {
      const record = shape(value, 'admission.readmit', ['type', 'admissionId', 'edgeId', 'basis', 'approvals'])
      return {
        type: 'admission.readmit',
        admissionId: asAdmissionId(record.admissionId, 'admission.readmit.admissionId'),
        edgeId: asEdgeId(record.edgeId, 'admission.readmit.edgeId'),
        basis: basis(record.basis),
        approvals: approvals(record.approvals),
      }
    }
    case 'edge.detach': {
      const record = shape(value, 'edge.detach', ['type', 'edgeId', 'reason'])
      return { type: 'edge.detach', edgeId: asEdgeId(record.edgeId, 'edge.detach.edgeId'), reason: text(record.reason, 'reason', 512) }
    }
    case 'host.bind': {
      const record = shape(value, 'host.bind', ['type', 'hostAccountId', 'hostKey'])
      return { type: 'host.bind', hostAccountId: host(record.hostAccountId, 'host.bind.hostAccountId'), hostKey: ecKey(record.hostKey, 'host.bind.hostKey') }
    }
    case 'op.abort': {
      const record = shape(value, 'op.abort', ['type', 'reason'])
      return { type: 'op.abort', reason: text(record.reason, 'reason', 512) }
    }
    case 'peer.open': {
      const record = shape(value, 'peer.open', ['type', 'linkId', 'left', 'right', 'basis', 'approvals', 'consent'])
      return {
        type: 'peer.open',
        linkId: asPeerLinkId(record.linkId, 'peer.open.linkId'),
        left: asNodeId(record.left, 'peer.open.left'),
        right: asNodeId(record.right, 'peer.open.right'),
        basis: basis(record.basis),
        approvals: approvals(record.approvals),
        consent: linkConsent(record.consent),
      }
    }
    case 'peer.close': {
      const record = shape(value, 'peer.close', ['type', 'linkId', 'reason'])
      return { type: 'peer.close', linkId: asPeerLinkId(record.linkId, 'peer.close.linkId'), reason: text(record.reason, 'reason', 512) }
    }
    default: {
      const record = shape(value, 'node.destroy', ['type', 'nodeId', 'reason'])
      return { type: 'node.destroy', nodeId: asNodeId(record.nodeId, 'node.destroy.nodeId'), reason: text(record.reason, 'reason', 512) }
    }
  }
}

function optionalShape(value: unknown, label: string, required: readonly string[], optional: readonly string[]): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))
    || required.some(key => !(key in value))) {
    throw new NetworkError('INVALID_COMMAND', `${label} must carry ${required.join(', ')} and only ${optional.join(', ')}`)
  }
  return value
}

function initiation(value: unknown): Initiation {
  const record = optionalShape(value, 'initiation', ['entry'], ['session'])
  const entry = oneOf(record.entry, ['session', 'caller'], 'initiation.entry')
  if (record.session === undefined) {
    if (entry === 'session') throw new NetworkError('INVALID_COMMAND', 'initiation.session is required for a session entry')
    return { entry }
  }
  if (entry !== 'session') throw new NetworkError('INVALID_COMMAND', 'initiation.session belongs to a session entry only')
  const session = shape(record.session, 'initiation.session', ['id', 'seq'])
  return { entry, session: { id: text(session.id, 'initiation.session.id', 256), seq: integer(session.seq, 'initiation.session.seq') } }
}

function exception(value: unknown): AccountException {
  const record = shape(value, 'exception', ['instanceId', 'identityKey', 'canonicalHome', 'launchId'])
  return {
    instanceId: asNodeId(record.instanceId, 'exception.instanceId'),
    identityKey: ecKey(record.identityKey, 'exception.identityKey'),
    canonicalHome: text(record.canonicalHome, 'exception.canonicalHome', 4096),
    launchId: text(record.launchId, 'exception.launchId', 256),
  }
}

function exceptions(value: unknown): readonly AccountException[] {
  return array(value, 'freeExceptions', 64).map(exception)
}

function reservationEvidence(value: unknown): NonNullable<Extract<DecisionDelta, { readonly kind: 'admission.opened' }>['reservation']> {
  const record = shape(value, 'delta.reservation', ['reservationId', 'hostGeneration'])
  return { reservationId: text(record.reservationId, 'delta.reservation.reservationId', 128), hostGeneration: text(record.hostGeneration, 'delta.reservation.hostGeneration', 128) }
}

function linkConsent(value: unknown): LinkConsent {
  const record = shape(value, 'consent', ['endpointId', 'expiresAt', 'signature'])
  return {
    endpointId: asNodeId(record.endpointId, 'consent.endpointId'),
    expiresAt: integer(record.expiresAt, 'consent.expiresAt'),
    signature: signature(record.signature, 'consent.signature'),
  }
}

function peerLink(value: unknown): NetworkPeerLink {
  const record = optionalShape(value, 'link', ['linkId', 'left', 'right', 'openedRevision', 'consent'], ['closedRevision', 'closedBy'])
  return {
    linkId: asPeerLinkId(record.linkId, 'link.linkId'),
    left: asNodeId(record.left, 'link.left'),
    right: asNodeId(record.right, 'link.right'),
    openedRevision: integer(record.openedRevision, 'link.openedRevision'),
    consent: linkConsent(record.consent),
    ...(record.closedRevision === undefined ? {} : { closedRevision: integer(record.closedRevision, 'link.closedRevision') }),
    ...(record.closedBy === undefined ? {} : { closedBy: asNodeId(record.closedBy, 'link.closedBy') }),
  }
}

function requestApproval(value: unknown): RequestApproval {
  const record = shape(value, 'approval', ['approverId', 'expiresAt', 'signature'])
  return {
    approverId: asNodeId(record.approverId, 'approval.approverId'),
    expiresAt: integer(record.expiresAt, 'approval.expiresAt'),
    signature: signature(record.signature, 'approval.signature'),
  }
}

/** Rebuild one JSON value a signature will cover: every number a safe integer, no undefined member, bounded depth. */
function canonical(value: unknown, label: string, depth = 0): CanonicalValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new NetworkError('INVALID_COMMAND', label + ' must hold safe integers only')
    return value
  }
  if (typeof value !== 'object' || depth >= 16) throw new NetworkError('INVALID_COMMAND', label + ' must be JSON')
  if (Array.isArray(value)) return array(value, label, 4096).map(item => canonical(item, label, depth + 1))
  const record = value as Record<string, unknown>
  return Object.fromEntries(Object.entries(record)
    .filter(([, member]) => member !== undefined)
    .map(([key, member]) => [key, canonical(member, label, depth + 1)]))
}

/**
 * Rebuild one authorization request from untrusted JSON.
 * @param value - the request as presented to the root.
 * @returns the validated request.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for any unknown field, enum, or malformed value.
 */
export function parseAuthorizationInput(value: unknown): AuthorizationInput {
  const record = shape(value, 'authorization', ['actorId', 'action', 'targets', 'resource', 'approvals'])
  return {
    actorId: asNodeId(record.actorId, 'actorId'),
    action: oneOf(record.action, ACTIONS, 'action'),
    targets: array(record.targets, 'targets', 64).map(item => target(item, true)),
    resource: canonical(record.resource, 'resource'),
    approvals: array(record.approvals, 'approvals', 16).map(requestApproval),
  }
}

function hostBinding(value: unknown): HostBinding {
  const record = shape(value, 'host', ['hostAccountId', 'hostKey', 'boundRevision'])
  return { hostAccountId: host(record.hostAccountId, 'host.hostAccountId'), hostKey: ecKey(record.hostKey, 'host.hostKey'), boundRevision: integer(record.boundRevision, 'host.boundRevision') }
}

function hostKey(value: unknown): HostKey {
  const record = shape(value, 'host', ['hostAccountId', 'hostKey'])
  return { hostAccountId: host(record.hostAccountId, 'host.hostAccountId'), hostKey: ecKey(record.hostKey, 'host.hostKey') }
}

/**
 * Rebuild the host services a network's owner registers from untrusted JSON.
 * @param value - the list of account and public key pairs.
 * @returns the validated host keys.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for any malformed account or key.
 */
export function parseHostKeys(value: unknown): readonly HostKey[] {
  return array(value, 'hosts', 64).map(hostKey)
}

function digest(value: unknown, label: string): string {
  return signature(value, label)
}

function idList(
  value: unknown, label: string, brand: (value: unknown, label: string) => NetworkNodeId, max: number,
): readonly NetworkNodeId[] {
  return array(value, label, max).map(id => brand(id, label))
}

function networkNode(value: unknown): NetworkNode {
  const record = shape(value, 'node', ['nodeId', 'identityKey', 'hostAccountId', 'life'])
  return {
    nodeId: asNodeId(record.nodeId, 'node.nodeId'),
    identityKey: ecKey(record.identityKey, 'node.identityKey'),
    hostAccountId: host(record.hostAccountId, 'node.hostAccountId'),
    life: oneOf(record.life, ['live', 'destroyed'], 'node.life'),
  }
}

function parentEdge(value: unknown): ParentEdge {
  const record = optionalShape(value, 'edge', ['edgeId', 'parentId', 'childId', 'kind', 'parentDeath', 'evidence', 'state'], ['endedAt'])
  const evidence = shape(record.evidence, 'edge.evidence', ['kind', 'revision', 'signatures'])
  return {
    edgeId: asEdgeId(record.edgeId, 'edge.edgeId'),
    parentId: asNodeId(record.parentId, 'edge.parentId'),
    childId: asNodeId(record.childId, 'edge.childId'),
    kind: oneOf(record.kind, ['born', 'joined'], 'edge.kind'),
    parentDeath: oneOf(record.parentDeath, ['survive', 'cascade', 'detach'], 'edge.parentDeath'),
    evidence: {
      kind: oneOf(evidence.kind, ['birth', 'consent'], 'edge.evidence.kind'),
      revision: integer(evidence.revision, 'edge.evidence.revision'),
      signatures: array(evidence.signatures, 'edge.evidence.signatures', 16).map(item => signature(item, 'edge.evidence.signature')),
    },
    state: oneOf(record.state, ['attached', 'ended'], 'edge.state'),
    ...(record.endedAt === undefined ? {} : { endedAt: integer(record.endedAt, 'edge.endedAt') }),
  }
}

function admission(value: unknown): Admission {
  const record = optionalShape(value, 'admission', ['admissionId', 'edgeId', 'deciderId', 'basis', 'approvers', 'openedRevision'], ['closedRevision'])
  return {
    admissionId: asAdmissionId(record.admissionId, 'admission.admissionId'),
    edgeId: asEdgeId(record.edgeId, 'admission.edgeId'),
    deciderId: asNodeId(record.deciderId, 'admission.deciderId'),
    basis: basis(record.basis),
    approvers: idList(record.approvers, 'admission.approver', asNodeId, 16),
    openedRevision: integer(record.openedRevision, 'admission.openedRevision'),
    ...(record.closedRevision === undefined ? {} : { closedRevision: integer(record.closedRevision, 'admission.closedRevision') }),
  }
}

function networkRule(value: unknown): NetworkRule {
  const record = optionalShape(value, 'rule', ['ruleId', 'holder', 'effect', 'scope', 'mode', 'limits', 'validUntil', 'redelegable', 'issuer', 'basis'], ['revokedAt'])
  return {
    ...ruleFields(record),
    issuer: asNodeId(record.issuer, 'rule.issuer'),
    basis: basis(record.basis),
    ...(record.revokedAt === undefined ? {} : { revokedAt: integer(record.revokedAt, 'rule.revokedAt') }),
  }
}

function admissionChange(value: unknown): AdmissionChange {
  const record = shape(value, 'change', ['before', 'after'])
  return { before: admission(record.before), after: admission(record.after) }
}

function delta(value: unknown): DecisionDelta {
  if (!isRecord(value)) throw new NetworkError('INVALID_COMMAND', 'delta must be an object')
  const kind = oneOf(value.kind, [
    'admission.opened', 'admission.closed', 'admission.modeChanged', 'rule.issued', 'rule.revoked', 'edge.ended', 'node.destroyed', 'host.bound', 'op.aborted',
    'peerLink.opened', 'peerLink.closed',
  ], 'delta.kind')
  switch (kind) {
    case 'admission.opened': {
      const record = optionalShape(value, 'delta', ['kind', 'edge', 'admission'], ['node', 'exceptions', 'reservation'])
      const node = record.node === undefined ? {} : { node: networkNode(record.node) }
      const kept = record.exceptions === undefined ? {} : { exceptions: exceptions(record.exceptions) }
      const reserved = record.reservation === undefined ? {} : { reservation: reservationEvidence(record.reservation) }
      return { kind, edge: parentEdge(record.edge), admission: admission(record.admission), ...node, ...kept, ...reserved }
    }
    case 'admission.closed': return { kind, admission: admission(shape(value, 'delta', ['kind', 'admission']).admission) }
    case 'admission.modeChanged': {
      const record = shape(value, 'delta', ['kind', 'rule', 'changed'])
      return { kind, rule: networkRule(record.rule), changed: array(record.changed, 'delta.changed', 256).map(admissionChange) }
    }
    case 'rule.issued':
    case 'rule.revoked': return { kind, rule: networkRule(shape(value, 'delta', ['kind', 'rule']).rule) }
    case 'edge.ended': {
      const record = shape(value, 'delta', ['kind', 'edge', 'admissions'])
      return { kind, edge: parentEdge(record.edge), admissions: array(record.admissions, 'delta.admissions', 16).map(admission) }
    }
    case 'host.bound': return { kind, host: hostBinding(shape(value, 'delta', ['kind', 'host']).host) }
    case 'op.aborted': {
      const record = shape(value, 'delta', ['kind', 'opId'])
      return { kind, opId: asOperationId(record.opId, 'delta.opId') }
    }
    case 'peerLink.opened':
    case 'peerLink.closed': return { kind, link: peerLink(shape(value, 'delta', ['kind', 'link']).link) }
    default: {
      const record = shape(value, 'delta', ['kind', 'nodes', 'edges', 'admissions'])
      return {
        kind,
        nodes: array(record.nodes, 'delta.nodes', 1024).map(networkNode),
        edges: array(record.edges, 'delta.edges', 1024).map(parentEdge),
        admissions: array(record.admissions, 'delta.admissions', 1024).map(admission),
      }
    }
  }
}

/**
 * Rebuild one committed decision from untrusted JSON, wire or medium.
 * @param value - the decision record.
 * @returns the validated decision.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for any unknown field, enum, or malformed value.
 */
export function parseDecision(value: unknown): NetworkDecision {
  const record = optionalShape(value, 'decision', [
    'networkId', 'revision', 'committedAt', 'opId', 'commandDigest', 'actor', 'initiation', 'operation', 'subject', 'basis', 'affectedIds', 'recipients', 'consumedApprovals', 'delta',
  ], ['reason'])
  return {
    networkId: asNetworkId(record.networkId, 'decision.networkId'),
    revision: integer(record.revision, 'decision.revision'),
    committedAt: integer(record.committedAt, 'decision.committedAt'),
    opId: asOperationId(record.opId, 'decision.opId'),
    commandDigest: digest(record.commandDigest, 'decision.commandDigest'),
    actor: asNodeId(record.actor, 'decision.actor'),
    initiation: initiation(record.initiation),
    operation: oneOf(record.operation, OPERATION_NAMES, 'decision.operation'),
    subject: text(record.subject, 'decision.subject', 128),
    basis: basis(record.basis),
    affectedIds: array(record.affectedIds, 'decision.affectedIds', 4096).map(id => text(id, 'decision.affectedId', 128)),
    recipients: idList(record.recipients, 'decision.recipient', asNodeId, 4096),
    ...(record.reason === undefined ? {} : { reason: text(record.reason, 'decision.reason', 512) }),
    consumedApprovals: array(record.consumedApprovals, 'decision.consumedApprovals', 16).map(item => signature(item, 'decision.consumedApproval')),
    delta: delta(record.delta),
  }
}

/** One token's bound fields, shared by the permit and the lease parsers. */
interface TokenFields {
  readonly issuer: NetworkNodeId
  readonly audience: NetworkId
  readonly executorId: NetworkNodeId
  readonly action: NetworkAction
  readonly resourceDigest: string
  readonly pathAdmissionIds: readonly NetworkAdmissionId[]
  readonly revision: number
  readonly expiresAt: number
}

function tokenFields(record: Record<string, unknown>, issuerLabel: string): TokenFields {
  return {
    issuer: asNodeId(record[issuerLabel], issuerLabel),
    audience: asNetworkId(record.audience, 'audience'),
    executorId: asNodeId(record.executorId, 'executorId'),
    action: oneOf(record.action, ACTIONS, 'action'),
    resourceDigest: digest(record.resourceDigest, 'resourceDigest'),
    pathAdmissionIds: array(record.pathAdmissionIds, 'pathAdmissionIds', 64).map(id => asAdmissionId(id, 'pathAdmissionId')),
    revision: integer(record.revision, 'revision'),
    expiresAt: integer(record.expiresAt, 'expiresAt'),
  }
}

const asPermitId = (value: unknown, label: string): NetworkPermitId => brandString<NetworkPermitId>(uuidText(value, label))
const asLeaseId = (value: unknown, label: string): NetworkLeaseId => brandString<NetworkLeaseId>(uuidText(value, label))

/**
 * Rebuild one permit from untrusted JSON.
 * @param value - the token as presented.
 * @returns the validated permit.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for any unknown field, enum, or malformed value.
 */
export function parsePermit(value: unknown): NetworkPermit {
  const record = shape(value, 'permit', ['permitId', 'actorId', 'audience', 'executorId', 'action', 'resourceDigest', 'pathAdmissionIds', 'revision', 'expiresAt', 'signature'])
  const { issuer: actorId, ...bound } = tokenFields(record, 'actorId')
  return { permitId: asPermitId(record.permitId, 'permit.permitId'), actorId, ...bound, signature: signature(record.signature, 'permit.signature') }
}

/**
 * Rebuild one lease from untrusted JSON.
 * @param value - the token as presented.
 * @returns the validated lease.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for any unknown field, enum, or malformed value.
 */
export function parseLease(value: unknown): NetworkLease {
  const record = shape(value, 'lease', ['leaseId', 'holder', 'audience', 'executorId', 'action', 'resourceDigest', 'pathAdmissionIds', 'revision', 'issuedAt', 'expiresAt', 'signature'])
  const { issuer: holder, ...bound } = tokenFields(record, 'holder')
  return {
    leaseId: asLeaseId(record.leaseId, 'lease.leaseId'),
    holder,
    ...bound,
    issuedAt: integer(record.issuedAt, 'lease.issuedAt'),
    signature: signature(record.signature, 'lease.signature'),
  }
}

/**
 * Rebuild one reservation ticket from untrusted JSON.
 * @param value - the ticket as presented.
 * @returns the validated ticket.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for any unknown field or malformed value.
 */
export function parseReservationTicket(value: unknown): ReservationTicket {
  const record = shape(value, 'ticket', ['reservation', 'signature'])
  const body = shape(record.reservation, 'reservation', [
    'reservationId', 'networkId', 'opId', 'actorId', 'parentKey', 'rootId', 'rootKey', 'commandDigest', 'childId', 'childKey', 'hostAccountId',
    'canonicalHome', 'runningSetDigest', 'hostGeneration', 'expiresAt',
  ])
  return {
    reservation: {
      reservationId: uuidText(body.reservationId, 'reservation.reservationId'),
      networkId: asNetworkId(body.networkId, 'reservation.networkId'),
      opId: asOperationId(body.opId, 'reservation.opId'),
      actorId: asNodeId(body.actorId, 'reservation.actorId'),
      parentKey: ecKey(body.parentKey, 'reservation.parentKey'),
      rootId: asNodeId(body.rootId, 'reservation.rootId'),
      rootKey: ecKey(body.rootKey, 'reservation.rootKey'),
      commandDigest: signature(body.commandDigest, 'reservation.commandDigest'),
      childId: asNodeId(body.childId, 'reservation.childId'),
      childKey: ecKey(body.childKey, 'reservation.childKey'),
      hostAccountId: host(body.hostAccountId, 'reservation.hostAccountId'),
      canonicalHome: text(body.canonicalHome, 'reservation.canonicalHome', 4096),
      runningSetDigest: signature(body.runningSetDigest, 'reservation.runningSetDigest'),
      hostGeneration: text(body.hostGeneration, 'reservation.hostGeneration', 128),
      expiresAt: integer(body.expiresAt, 'reservation.expiresAt'),
    },
    signature: signature(record.signature, 'ticket.signature'),
  }
}

/**
 * Rebuild one free-start ticket from untrusted JSON.
 * @param value - the ticket as presented.
 * @returns the validated ticket.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for any unknown field or malformed value.
 */
export function parseFreeStartTicket(value: unknown): FreeStartTicket {
  const record = shape(value, 'ticket', ['ticketId', 'challenge', 'hostAccountId', 'canonicalHome', 'instanceId', 'expiresAt', 'signature'])
  return {
    ticketId: uuidText(record.ticketId, 'ticket.ticketId'),
    challenge: uuidText(record.challenge, 'ticket.challenge'),
    hostAccountId: host(record.hostAccountId, 'ticket.hostAccountId'),
    canonicalHome: text(record.canonicalHome, 'ticket.canonicalHome', 4096),
    instanceId: asNodeId(record.instanceId, 'ticket.instanceId'),
    expiresAt: integer(record.expiresAt, 'ticket.expiresAt'),
    signature: signature(record.signature, 'ticket.signature'),
  }
}

/**
 * Rebuild one read proof from untrusted JSON.
 * @param value - the proof as presented.
 * @returns the validated proof.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for any unknown field or malformed value.
 */
export function parseReadProof(value: unknown): NetworkReadProof {
  const record = shape(value, 'proof', ['viewerId', 'timestamp', 'nonce', 'signature'])
  return {
    viewerId: asNodeId(record.viewerId, 'proof.viewerId'),
    timestamp: integer(record.timestamp, 'proof.timestamp'),
    nonce: text(record.nonce, 'proof.nonce', 128),
    signature: signature(record.signature, 'proof.signature'),
  }
}
