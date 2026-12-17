/** Strict wire parsing: every command is rebuilt field by field from untrusted JSON. */
import { createPublicKey } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import { NetworkError } from './errors.ts'
import type {
  ApprovalProof,
  ApprovalRole,
  HostAccountId,
  NetworkAction,
  NetworkAdmissionId,
  NetworkCommand,
  NetworkEdgeId,
  NetworkId,
  NetworkNodeId,
  NetworkOperation,
  NetworkOperationName,
  NetworkOpId,
  NetworkRuleId,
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
] as const satisfies readonly NetworkOperationName[]

const ROLES = ['approver', 'parent', 'child'] as const satisfies readonly ApprovalRole[]

/** One parsed envelope: the rebuilt command and the actor's detached signature. */
export interface ParsedEnvelope {
  /** The command, rebuilt from validated fields only. */
  readonly command: NetworkCommand
  /** The actor's base64url signature over the command message. */
  readonly signature: string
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

function target(value: unknown): ScopeTarget {
  const record = shape(value, 'target', ['kind', 'id'])
  switch (oneOf(record.kind, ['node', 'subtree', 'host'], 'target.kind')) {
    case 'host': return { kind: 'host', id: host(record.id, 'target.id') }
    case 'subtree': return { kind: 'subtree', id: asNodeId(record.id, 'target.id') }
    default: return { kind: 'node', id: asNodeId(record.id, 'target.id') }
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
    targets: array(record.targets, 'scope.targets', 64).map(target),
  }
}

function ruleSpec(value: unknown): RuleSpec {
  const record = shape(value, 'rule', ['ruleId', 'holder', 'effect', 'scope', 'mode', 'limits', 'validUntil', 'redelegable'])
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
  const envelope = shape(value, 'envelope', ['command', 'proof'])
  const proof = shape(envelope.proof, 'proof', ['signature'])
  const record = shape(envelope.command, 'command', ['v', 'networkId', 'opId', 'expectedRevision', 'actorId', 'audience', 'operation'])
  if (record.v !== 1) throw new NetworkError('INVALID_COMMAND', 'unsupported command version')
  return {
    command: {
      v: 1,
      networkId: asNetworkId(record.networkId, 'command.networkId'),
      opId: asOperationId(record.opId, 'command.opId'),
      expectedRevision: integer(record.expectedRevision, 'command.expectedRevision'),
      actorId: asNodeId(record.actorId, 'command.actorId'),
      audience: asNetworkId(record.audience, 'command.audience'),
      operation: operation(record.operation),
    },
    signature: signature(proof.signature, 'proof.signature'),
  }
}

function operation(value: unknown): NetworkOperation {
  if (!isRecord(value)) throw new NetworkError('INVALID_COMMAND', 'operation must be an object')
  switch (oneOf(value.type, OPERATION_NAMES, 'operation.type')) {
    case 'child.create': {
      const record = shape(value, 'child.create', [
        'type', 'edgeId', 'admissionId', 'parent', 'child', 'childKey', 'hostAccountId', 'parentDeath', 'basis', 'approvals',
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
      }
    }
    case 'child.join': {
      const record = shape(value, 'child.join', [
        'type', 'edgeId', 'admissionId', 'parent', 'child', 'childKey', 'hostAccountId', 'basis', 'consent', 'approvals',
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
    default: {
      const record = shape(value, 'node.destroy', ['type', 'nodeId', 'reason'])
      return { type: 'node.destroy', nodeId: asNodeId(record.nodeId, 'node.destroy.nodeId'), reason: text(record.reason, 'reason', 512) }
    }
  }
}
