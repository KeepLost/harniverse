/** The stored records: every parser rebuilds its record and refuses each malformed shape. */
import { describe, expect, it } from 'vitest'
import { parseAckRecord, parseAuthorityRecord, parseLeaseRecord, parsePermitRecord, parseSignedDecision } from '../src/spec.ts'
import { fullTree } from '../../network-governance/tests/harness.ts'

const ID = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-8888-4777-8666-555544443333'

/** The message of the error a parser raised; throws naming a value that was accepted. */
function refusal(body: () => unknown): string {
  try {
    body()
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('expected the parser to refuse')
}

const permit = { permitId: ID, actorId: ID, audience: ID, executorId: OTHER, action: 'rest.call', resourceDigest: 'AAAA', pathAdmissionIds: [], revision: 1, expiresAt: 2, signature: 'AAAA' }
const lease = { leaseId: ID, holder: ID, audience: ID, executorId: OTHER, action: 'rest.call', resourceDigest: 'AAAA', pathAdmissionIds: [], revision: 1, issuedAt: 1, expiresAt: 2, signature: 'AAAA' }

describe('stored records', () => {
  it('rebuild the home\'s network record and refuse every malformed shape', () => {
    const identity = { networkId: ID, rootId: OTHER, rootKey: 'AAAA', hostAccountId: 'uid:1000' }
    expect(parseAuthorityRecord({ kind: 'none' })).toEqual({ kind: 'none' })
    expect(parseAuthorityRecord({ kind: 'root', ...identity, createdAt: 7 })).toEqual({ kind: 'root', ...identity, createdAt: 7, hosts: [] })
    expect(parseAuthorityRecord({ kind: 'node', ...identity, nodeId: ID, joinedAt: 8 })).toEqual({ kind: 'node', ...identity, nodeId: ID, joinedAt: 8 })
    const control = { origin: 'https://root.example:8443', grantId: 'grant-1' }
    expect(parseAuthorityRecord({ kind: 'node', ...identity, nodeId: ID, joinedAt: 8, control })).toEqual({ kind: 'node', ...identity, nodeId: ID, joinedAt: 8, control })
    expect(parseAuthorityRecord({ kind: 'node', ...identity, nodeId: ID, joinedAt: 8, control: { origin: 'http://127.0.0.1:80' } })).toMatchObject({ control: { origin: 'http://127.0.0.1' } })
    expect(refusal(() => parseAuthorityRecord({ kind: 'node', ...identity, nodeId: ID, joinedAt: 8, control: { origin: 'https://root.example', extra: 1 } }))).toMatch(/must carry exactly/)
    expect(refusal(() => parseAuthorityRecord({ kind: 'node', ...identity, nodeId: ID, joinedAt: 8, control: { origin: 'https://root.example/path' } }))).toMatch(/control.origin/)
    expect(refusal(() => parseAuthorityRecord({ kind: 'node', ...identity, nodeId: ID, joinedAt: 8, control: { origin: 7 } }))).toMatch(/control.origin/)
    expect(refusal(() => parseAuthorityRecord({ kind: 'node', ...identity, nodeId: ID, joinedAt: 8, control: { origin: 'https://root.example', grantId: 1 } }))).toMatch(/control.grantId/)
    expect(refusal(() => parseAuthorityRecord('x'))).toMatch(/must be an object/)
    expect(refusal(() => parseAuthorityRecord({ kind: 'root' }))).toMatch(/must carry exactly/)
    expect(refusal(() => parseAuthorityRecord({ kind: 'node', ...identity }))).toMatch(/must carry exactly/)
    expect(refusal(() => parseAuthorityRecord({ kind: 'root', ...identity, networkId: 'nope', createdAt: 1 }))).toMatch(/networkId/)
    expect(refusal(() => parseAuthorityRecord({ kind: 'root', ...identity, hostAccountId: 'has space', createdAt: 1 }))).toMatch(/hostAccountId/)
    expect(refusal(() => parseAuthorityRecord({ kind: 'root', ...identity, rootKey: 'not base64!', createdAt: 1 }))).toMatch(/rootKey/)
    expect(refusal(() => parseAuthorityRecord({ kind: 'root', ...identity, createdAt: -1 }))).toMatch(/createdAt/)
    expect(refusal(() => parseAuthorityRecord({ kind: 'root', ...identity, createdAt: 1.5 }))).toMatch(/createdAt/)
  })

  it('rebuild acknowledgements and signed decisions and refuse every malformed shape', () => {
    const ack = { nodeId: ID, throughRevision: 3, at: 4 }
    expect(parseAckRecord(ack)).toEqual(ack)
    expect(refusal(() => parseAckRecord([]))).toMatch(/must be an object/)
    expect(refusal(() => parseAckRecord({ nodeId: ID }))).toMatch(/must carry exactly/)
    expect(refusal(() => parseAckRecord({ ...ack, throughRevision: -1 }))).toMatch(/throughRevision/)
    expect(refusal(() => parseAckRecord({ ...ack, nodeId: 'nope' }))).toMatch(/nodeId/)
    const decision = fullTree().decisions[0]
    if (decision === undefined) throw new Error('the tree holds no decision')
    expect(parseSignedDecision({ decision, signature: 'AAAA' })).toEqual({ decision, signature: 'AAAA' })
    expect(refusal(() => parseSignedDecision({ decision: {}, signature: 'AAAA' }))).toMatch(/decision/)
    expect(refusal(() => parseSignedDecision({ decision: 1, signature: 'AAAA' }))).toMatch(/decision/)
    expect(refusal(() => parseSignedDecision({ decision, signature: 'not base64!' }))).toMatch(/signature/)
  })

  it('rebuild every settlement a spent permit may carry and refuse the others', () => {
    expect(parsePermitRecord({ permit, issuedAt: 1 })).toEqual({ permit, issuedAt: 1 })
    expect(parsePermitRecord({ permit, issuedAt: 1, settlement: { kind: 'pending', at: 2 } })).toMatchObject({ settlement: { kind: 'pending', at: 2 } })
    expect(parsePermitRecord({ permit, issuedAt: 1, settlement: { kind: 'consumed', at: 2, value: '{"value":1}' } })).toMatchObject({ settlement: { kind: 'consumed', value: '{"value":1}' } })
    expect(parsePermitRecord({ permit, issuedAt: 1, settlement: { kind: 'failed', at: 2, error: 'remote hung up' } })).toMatchObject({ settlement: { kind: 'failed', error: 'remote hung up' } })
    expect(refusal(() => parsePermitRecord({ permit: { ...permit, extra: 1 }, issuedAt: 1 }))).toMatch(/permit: /)
    expect(refusal(() => parsePermitRecord({ permit, issuedAt: 1, settlement: { kind: 'spent', at: 2 } }))).toMatch(/settlement kind/)
    expect(refusal(() => parsePermitRecord({ permit, issuedAt: 1, settlement: 'x' }))).toMatch(/must be an object/)
    expect(refusal(() => parsePermitRecord({ permit, issuedAt: 1, settlement: { kind: 'consumed', at: 2 } }))).toMatch(/value/)
    expect(refusal(() => parsePermitRecord({ permit, issuedAt: 1, settlement: { kind: 'consumed', at: 2, value: '' } }))).toMatch(/value/)
  })

  it('rebuild a lease record and refuse a lease the governance parser rejects', () => {
    expect(parseLeaseRecord({ lease, issuedAt: 1 })).toEqual({ lease, issuedAt: 1 })
    expect(refusal(() => parseLeaseRecord({ lease: { ...lease, extra: 1 }, issuedAt: 1 }))).toMatch(/lease: /)
    expect(refusal(() => parseLeaseRecord({ lease, issuedAt: -1 }))).toMatch(/issuedAt/)
  })
})
