/**
 * Host-issued proofs a birth or a free start rests on: the host admission service signs reservations with its own key,
 * and a parent signs a free start.
 */
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { canonicalJson, sha256Base64Url } from './canonical.ts'
import { NetworkError } from './errors.ts'
import { parseFreeStartTicket, parseReservationTicket } from './validate.ts'
import type { FreeStartTicket, ReservationTicket } from './types.ts'

const RESERVATION_LABEL = 'harniverse-network-reservation/1:'
const FREE_START_LABEL = 'harniverse-network-free-start/1:'

/**
 * Build the message the host signs for one reservation.
 * @param reservation - the reserved birth.
 * @returns the reservation domain label followed by the digest of every bound field.
 */
export function reservationMessage(reservation: Omit<ReservationTicket['reservation'], never>): string {
  return `${RESERVATION_LABEL}${sha256Base64Url(canonicalJson(reservation))}`
}

/**
 * Build the message a managed instance's parent signs to admit one free start.
 * @param ticket - the ticket's bound fields, without its signature.
 * @returns the free-start domain label followed by the digest of every bound field.
 */
export function freeStartMessage(ticket: Omit<FreeStartTicket, 'signature'>): string {
  return `${FREE_START_LABEL}${sha256Base64Url(canonicalJson(ticket))}`
}

/**
 * Verify a presented reservation ticket against a host key.
 * @param hostKey - the base64url SPKI key the host admission service pinned.
 * @param value - the untrusted ticket.
 * @returns the validated reservation.
 * @throws a {@link NetworkError} with `INVALID_PROOF` for a malformed or foreign ticket.
 */
export function verifyReservation(hostKey: string, value: unknown): ReservationTicket['reservation'] {
  let ticket: ReservationTicket
  try {
    ticket = parseReservationTicket(value)
  } catch {
    // The parser reports every malformed field as NetworkError; a presented ticket is only ever INVALID_PROOF.
    throw new NetworkError('INVALID_PROOF', 'the reservation ticket is malformed')
  }
  if (!verifyPeerSignature(hostKey, reservationMessage(ticket.reservation), ticket.signature)) {
    throw new NetworkError('INVALID_PROOF', 'the reservation ticket is not the host\'s signature')
  }
  return ticket.reservation
}

/**
 * Verify a presented free-start ticket against the signing parent's key.
 * @param parentKey - the base64url SPKI key of the managed instance's parent.
 * @param value - the untrusted ticket.
 * @returns the validated ticket.
 * @throws a {@link NetworkError} with `INVALID_PROOF` for a malformed or foreign ticket.
 */
export function verifyFreeStart(parentKey: string, value: unknown): FreeStartTicket {
  let ticket: FreeStartTicket
  try {
    ticket = parseFreeStartTicket(value)
  } catch {
    // The parser reports every malformed field as NetworkError; a presented ticket is only ever INVALID_PROOF.
    throw new NetworkError('INVALID_PROOF', 'the free-start ticket is malformed')
  }
  const { signature, ...body } = ticket
  if (!verifyPeerSignature(parentKey, freeStartMessage(body), signature)) {
    throw new NetworkError('INVALID_PROOF', 'the free-start ticket is not the parent\'s signature')
  }
  return ticket
}
