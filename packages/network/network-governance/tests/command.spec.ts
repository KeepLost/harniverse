import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  applyNetworkCommand,
  revisionOf,
  type ApprovalProof,
  type DestroyOperation,
  type NetworkCommand,
  type NetworkOperation,
  type ReservationTicket,
  type RuleSpec,
} from '../src/index.ts'
import { NOW, birth, command, grant, identity, join, network, newRuleId, no, ok, reservation, send, signed } from './harness.ts'

type Path = readonly string[]

function set(value: unknown, path: Path, replacement: unknown): unknown {
  if (path.length === 0) return replacement
  const [head = '', ...rest] = path
  const record = { ...(value as Record<string, unknown>) }
  return { ...record, [head]: set(record[head], rest, replacement) }
}

const OPERATION: Path = ['command', 'operation']
const CREATE: Path = [...OPERATION]
const RULE: Path = [...OPERATION, 'rule']
const LIMITS: Path = [...RULE, 'limits']
const TARGETS: Path = [...RULE, 'scope', 'targets']
const ACTIONS: Path = [...RULE, 'scope', 'actions']

describe('wire parsing', () => {
  it('rejects every malformed envelope as INVALID_COMMAND without a retry', () => {
    const root = identity()
    const state = network(root)
    const approval: ApprovalProof = { approverId: root.nodeId, role: 'approver', expiresAt: NOW, signature: 'AAAA' }
    const rule: RuleSpec = {
      ruleId: newRuleId(),
      holder: root.nodeId,
      effect: 'allow',
      scope: { actions: ['child.create'], targets: [{ kind: 'node', id: root.nodeId }] },
      mode: 'individual',
      limits: {},
      validUntil: NOW,
      redelegable: false,
    }
    const operations: readonly NetworkOperation[] = [
      birth(root.nodeId, identity(), { approvals: [approval] }),
      join(state, root, root, identity()),
      grant(root.nodeId, { actions: ['child.create'], targets: [{ kind: 'node', id: root.nodeId }], limits: { maxChildren: 2 } }),
      { type: 'rule.revoke', ruleId: newRuleId(), reason: 'retired' },
      { type: 'admission.changeMode', basis: 'root', rule, existing: [], reason: 'tighten' },
    ]
    const envelopes = operations.map(operation => signed(root, command(state, root, operation)))
    const [born, entering, issuing, revoking, mode] = envelopes
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
    const thirteen = Array.from({ length: 13 }, () => 'child.create')
    const seventeen = Array.from({ length: 17 }, () => approval)
    const broken: readonly (readonly [unknown, Path, unknown])[] = [
      [null, [], null],
      [born, ['proof'], undefined],
      [{ ...born, extra: 1 }, ['extra'], 1],
      [born, ['proof'], 'sig'],
      [born, ['proof', 'signature'], 7],
      [born, ['proof', 'signature'], ''],
      [born, ['proof', 'signature'], 'A'.repeat(513)],
      [born, ['proof', 'signature'], 'a==='],
      [born, ['command'], []],
      [born, ['command', 'opid'], newRuleId()],
      [born, ['command', 'v'], 2],
      [born, ['command', 'networkId'], 'net'],
      [born, ['command', 'opId'], 'x'.repeat(40)],
      [born, ['command', 'expectedRevision'], -1],
      [born, ['command', 'expectedRevision'], 1.5],
      [born, OPERATION, 'create'],
      [born, [...CREATE, 'type'], 'node.spawn'],
      [born, [...CREATE, 'type'], ''],
      [born, [...CREATE, 'extra'], true],
      [born, [...CREATE, 'childKey'], 'AAAA'],
      [born, [...CREATE, 'childKey'], rsa],
      [born, [...CREATE, 'parentDeath'], 'maybe'],
      [born, [...CREATE, 'hostAccountId'], 'uid: 1'],
      [born, [...CREATE, 'approvals'], 'none'],
      [born, [...CREATE, 'approvals'], seventeen],
      [born, [...CREATE, 'approvals', '0', 'extra'], 1],
      [born, [...CREATE, 'approvals', '0', 'role'], 'god'],
      [born, [...CREATE, 'basis'], 'not-a-uuid'],
      [entering, [...OPERATION, 'consent'], undefined],
      [issuing, [...RULE, 'mode'], undefined],
      [issuing, [...RULE, 'redelegable'], 'yes'],
      [issuing, [...RULE, 'effect'], 'maybe'],
      [issuing, [...RULE, 'mode'], 'auto'],
      [issuing, ACTIONS, ['node.spawn']],
      [issuing, ACTIONS, thirteen],
      [issuing, ACTIONS, 'child.create'],
      [issuing, TARGETS, {}],
      [issuing, TARGETS, [{ kind: 'node', id: root.nodeId, extra: 1 }]],
      [issuing, TARGETS, [{ kind: 'zone', id: root.nodeId }]],
      [issuing, TARGETS, ['node']],
      [issuing, TARGETS, [{ kind: 'host', id: 'uid: 1' }]],
      [issuing, LIMITS, { depth: 2 }],
      [issuing, LIMITS, 5],
      [issuing, [...LIMITS, 'maxChildren'], 0],
      [issuing, [...LIMITS, 'maxChildren'], -1],
      [revoking, [...OPERATION, 'reason'], ''],
      [mode, [...OPERATION, 'existing'], 'x'],
    ]
    for (const [base, path, replacement] of broken) {
      const rejection = no(applyNetworkCommand(state, set(base, path, replacement), NOW))
      expect(rejection, path.join('.')).toMatchObject({ reason: 'INVALID_COMMAND', retry: 'never' })
      expect(rejection, path.join('.')).not.toHaveProperty('opId')
    }
  })

  it('rejects a command that names another network', () => {
    const root = identity()
    const state = network(root)
    const value = command(state, root, birth(root.nodeId, identity()))
    const foreign: NetworkCommand = { ...value, networkId: network(identity()).network.networkId }
    expect(no(applyNetworkCommand(state, signed(root, foreign), NOW))).toMatchObject({ reason: 'INVALID_COMMAND', opId: value.opId })
  })
})

describe('replay and revision', () => {
  const resubmit = (
    root: ReturnType<typeof identity>, state: ReturnType<typeof network>, value: ReturnType<typeof command>, reserved: ReservationTicket,
  ) => applyNetworkCommand(state, signed(root, value, reserved), NOW)

  it('returns the original receipt for an identical resubmission', () => {
    const root = identity()
    const state = network(root)
    const op = birth(root.nodeId, identity())
    const value = command(state, root, op)
    const reserved = reservation(state, value, op)
    const first = resubmit(root, state, value, reserved)
    if (!first.ok) throw new Error(first.rejection.detail)
    const second = resubmit(root, first.state, value, reserved)
    expect(second).toMatchObject({ ok: true, replayed: true, receipt: first.receipt })
    if (!second.ok) throw new Error(second.rejection.detail)
    expect(second.state.decisions).toHaveLength(revisionOf(first.state))
  })

  it('reports OP_ID_CONFLICT when the same operation id carries other content', () => {
    const root = identity()
    const state = network(root)
    const opId = command(state, root, birth(root.nodeId, identity())).opId
    const seeded = ok(send(state, root, birth(root.nodeId, identity()), { opId }))
    const rejection = no(send(seeded, root, birth(root.nodeId, identity()), { opId }))
    expect(rejection).toMatchObject({ reason: 'OP_ID_CONFLICT', retry: 'never', opId })
  })

  it('scopes an operation id to its actor', () => {
    const root = identity()
    const child = identity()
    const state = network(root)
    const opId = command(state, root, birth(root.nodeId, child)).opId
    const seeded = ok(send(state, root, birth(root.nodeId, child), { opId }))
    const reused = no(send(seeded, root, birth(root.nodeId, identity()), { opId }))
    expect(reused.reason).toBe('OP_ID_CONFLICT')
    const leaving: DestroyOperation = { type: 'node.destroy', nodeId: child.nodeId, reason: 'retired' }
    expect(send(seeded, child, leaving, { opId }).ok).toBe(true)
  })

  it('reports STALE_REVISION with the current revision before any transition', () => {
    const root = identity()
    const state = network(root)
    const op = birth(root.nodeId, identity())
    const value = command(state, root, op, { expectedRevision: 5 })
    const stale = no(resubmit(root, state, value, reservation(state, value, op)))
    expect(stale).toMatchObject({ reason: 'STALE_REVISION', retry: 'refresh', opId: value.opId, observedRevision: 0 })
    expect(typeof stale.detail).toBe('string')
  })
})
