/** Host-issued proofs: a reservation carries the host's signature, a free start carries the parent's, and neither survives editing. */
import { describe, expect, it } from 'vitest'
import { freeStartMessage, NetworkError, reservationMessage, signMessage, verifyFreeStart, verifyReservation, type NetworkId, type NetworkOpId } from '../src/index.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { host, identity, LATER, NOW } from './harness.ts'

function failure(body: () => unknown): string {
  try {
    body()
  } catch (error) {
    if (error instanceof NetworkError) return error.reason
    throw error
  }
  throw new Error('expected a NetworkError')
}

describe('host-issued proofs', () => {
  const networkId = brandString<NetworkId>('22222222-3333-4444-8555-666666666666')
  it('accept the host\'s own reservation and the parent\'s own free start, and nothing edited or foreign', () => {
    const admission = identity()
    const parent = identity()
    const child = identity()
    const reservation = {
      reservationId: '11111111-2222-4333-8444-555555555555',
      networkId: networkId,
      opId: brandString<NetworkOpId>('00000000-0000-4000-8000-000000000001'),
      actorId: parent.nodeId,
      parentKey: parent.publicKey,
      rootId: admission.nodeId,
      rootKey: admission.publicKey,
      commandDigest: 'AAAA',
      childId: child.nodeId,
      childKey: child.publicKey,
      hostAccountId: host(),
      canonicalHome: '/srv/agents/child',
      runningSetDigest: 'BBBB',
      hostGeneration: 'boot-1',
      expiresAt: LATER,
    }
    const ticket = { reservation, signature: signMessage(admission.privateKeyPem, reservationMessage(reservation)) }
    expect(verifyReservation(admission.publicKey, JSON.parse(JSON.stringify(ticket)))).toEqual(reservation)
    expect(failure(() => verifyReservation(admission.publicKey, { ...ticket, reservation: { ...reservation, canonicalHome: '/srv/agents/other' } }))).toBe('INVALID_PROOF')
    expect(failure(() => verifyReservation(parent.publicKey, ticket))).toBe('INVALID_PROOF')
    expect(failure(() => verifyReservation(admission.publicKey, { reservation, signature: 'AAAA' }))).toBe('INVALID_PROOF')
    expect(failure(() => verifyReservation(admission.publicKey, 'not-a-ticket'))).toBe('INVALID_PROOF')
    const body = {
      ticketId: '11111111-2222-4333-8444-555555555556',
      challenge: '11111111-2222-4333-8444-555555555557',
      hostAccountId: reservation.hostAccountId,
      canonicalHome: '/home/agent/free',
      instanceId: child.nodeId,
      expiresAt: LATER,
    }
    const free = { ...body, signature: signMessage(parent.privateKeyPem, freeStartMessage(body)) }
    expect(verifyFreeStart(parent.publicKey, JSON.parse(JSON.stringify(free)))).toEqual(free)
    expect(failure(() => verifyFreeStart(parent.publicKey, { ...free, expiresAt: NOW }))).toBe('INVALID_PROOF')
    expect(failure(() => verifyFreeStart(admission.publicKey, free))).toBe('INVALID_PROOF')
    expect(failure(() => verifyFreeStart(parent.publicKey, { ...free, extra: 1 }))).toBe('INVALID_PROOF')
  })
})
