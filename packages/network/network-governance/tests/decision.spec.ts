import { describe, expect, it } from 'vitest'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { decisionMessage, parseDecision, signMessage } from '../src/index.ts'
import { failure, fullTree, grant, identity, network, perform } from './harness.ts'

const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

describe('committed records on the wire', () => {
  it('rebuild every decision of every delta kind from JSON unchanged', () => {
    const decisions = fullTree().decisions
    expect(new Set(decisions.map(decision => decision.delta.kind)).size).toBe(7)
    for (const decision of decisions) expect(parseDecision(wire(decision))).toEqual(decision)
  })

  it('refuse unknown fields, malformed values, and delta kinds a reader does not know', () => {
    const decision = fullTree().decisions[0]
    if (decision === undefined) throw new Error('no decision')
    expect(failure(() => parseDecision({ ...decision, extra: 1 })).reason).toBe('INVALID_COMMAND')
    expect(failure(() => parseDecision({ ...decision, revision: '1' })).reason).toBe('INVALID_COMMAND')
    expect(failure(() => parseDecision({ ...decision, delta: { kind: 'edge.reopened' } })).reason).toBe('INVALID_COMMAND')
    expect(failure(() => parseDecision({ ...decision, delta: { kind: 'admission.closed', admission: 1 } })).reason).toBe('INVALID_COMMAND')
    expect(failure(() => parseDecision(null)).reason).toBe('INVALID_COMMAND')
    expect(failure(() => parseDecision({ ...decision, delta: 7 })).reason).toBe('INVALID_COMMAND')
  })

  it('carry a root signature that covers the whole record', () => {
    const root = identity()
    const state = perform(network(root), root, grant(root.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: root.nodeId }] })).state
    const decision = state.decisions[0]
    if (decision === undefined) throw new Error('no decision')
    const signature = signMessage(root.privateKeyPem, decisionMessage(decision))
    expect(decisionMessage(decision)).toMatch(/^harniverse-network-decision\/1:/)
    expect(verifyPeerSignature(root.publicKey, decisionMessage(wire(decision)), signature)).toBe(true)
    expect(verifyPeerSignature(root.publicKey, decisionMessage({ ...decision, affectedIds: ['edited'] }), signature)).toBe(false)
  })
})
