/** The host's durable state: one JSON document per installation, rewritten atomically after every transaction. */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { normalizeOrigin } from '@deepseek-ai/dsh-network-governance'
import type { HostState } from './types.ts'

/** Durable medium of the host state. */
export interface HostStore {
  /** Load the state; a malformed document is corrupt, never empty. */
  load(): HostState
  /** Replace the whole state durably. */
  save(state: HostState): Promise<void>
}

const CANONICAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/**
 * Whether a network identity or operation id carries the form the governance parsers accept: a lowercase UUID.
 * @param value - an id from the wire or the stored state.
 * @returns whether the id is canonical.
 */
export function isCanonicalId(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_ID.test(value)
}

/**
 * Whether a value is a control origin the host keeps: an absolute `http` or `https` origin with no path, query,
 * fragment, or credentials, as the governance parser accepts an endpoint.
 * @param value - an origin from the wire or the stored state.
 * @returns whether the value is a control origin.
 */
export function isControlOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    normalizeOrigin(value)
  } catch {
    // Swallows the governance parser's refusal only: a value it refuses as an origin is not one.
    return false
  }
  return true
}

/** A state that holds nothing yet. */
export function emptyHostState(generation: string): HostState {
  return { version: 1, generation, accounts: {}, launches: {}, reservations: {}, challenges: {}, watermarks: {}, custody: {} }
}

/**
 * Parse the stored document.
 * @param value - the parsed JSON of the state file.
 * @returns the validated state.
 * @throws an `Error` naming the first malformed field; a caller must treat that as corruption, not as an empty host.
 */
export function parseHostState(value: unknown): HostState {
  const state = object(value, 'state')
  if (state.version !== 1 || typeof state.generation !== 'string') throw new Error('host admission state: version or generation is malformed')
  const accounts = record(state.accounts, 'accounts')
  const launches = record(state.launches, 'launches')
  const reservations = record(state.reservations, 'reservations')
  const challenges = record(state.challenges, 'challenges')
  const watermarks = object(state.watermarks, 'watermarks')
  for (const [key, entry] of Object.entries(accounts)) {
    const account = object(entry, `account ${key}`)
    if (account.hostAccountId !== key || typeof account.requiredGovernance !== 'boolean' || !Array.isArray(account.exceptions)) {
      throw new Error(`host admission state: account ${key} is malformed`)
    }
    if (account.placeholder !== undefined) {
      const slot = object(account.placeholder, `account ${key} placeholder`)
      if (!isCanonicalId(slot.rootId) || (slot.controlOrigin !== undefined && !isControlOrigin(slot.controlOrigin))
        || (slot.admission !== undefined && isMalformedAdmission(slot.admission))) {
        throw new Error(`host admission state: the placeholder of account ${key} is malformed`)
      }
    }
    const { join } = account
    if (join !== undefined) {
      const marker = object(join, `account ${key} join`)
      if (account.placeholder === undefined || !isCanonicalId(marker.opId) || typeof marker.confirmed !== 'boolean') {
        throw new Error(`host admission state: the join of account ${key} is malformed`)
      }
    }
    const { terminated } = account
    if (terminated !== undefined) {
      const sealed = object(terminated, `account ${key} termination`)
      if (!isCanonicalId(sealed.opId) || isMalformedAdmission(sealed.decision)) {
        throw new Error(`host admission state: the termination of account ${key} is malformed`)
      }
    }
  }
  // A state written before custody existed holds none; anything else must be a record of signed decisions.
  if (state.custody !== undefined && Object.values(record(state.custody, 'custody')).some(isMalformedAdmission)) {
    throw new Error('host admission state: custody holds a malformed entry')
  }
  for (const [key, entry] of Object.entries(launches)) {
    const launch = object(entry, `launch ${key}`)
    const generation = object(launch.generation, `launch ${key} generation`)
    if (launch.launchId !== key || typeof launch.canonicalHome !== 'string' || !Number.isSafeInteger(generation.pid) || typeof generation.bootNonce !== 'string') {
      throw new Error(`host admission state: launch ${key} is malformed`)
    }
  }
  for (const [key, entry] of Object.entries(reservations)) {
    const reservation = object(entry, `reservation ${key}`)
    const body = object(reservation.reservation, `reservation ${key} body`)
    if (body.reservationId !== key || !isCanonicalId(body.rootId) || !['pending', 'aborted', 'activated'].includes(String(reservation.state))
      || (reservation.controlOrigin !== undefined && !isControlOrigin(reservation.controlOrigin))
      || !Array.isArray(reservation.exceptions) || reservation.exceptions.some(isMalformedException)) {
      throw new Error(`host admission state: reservation ${key} is malformed`)
    }
  }
  for (const [key, entry] of Object.entries(challenges)) {
    const challenge = object(entry, `challenge ${key}`)
    if (key !== challenge.challenge || !Number.isSafeInteger(challenge.expiresAt)) throw new Error(`host admission state: challenge ${key} is malformed`)
  }
  for (const [network, revision] of Object.entries(watermarks)) {
    if (!Number.isSafeInteger(revision) || (revision as number) < 0) throw new Error(`host admission state: watermark of ${network} is malformed`)
  }
  return value as HostState
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`host admission state: ${label} must be an object`)
  return value as Record<string, unknown>
}

function record(value: unknown, label: string): Record<string, unknown> {
  const map = object(value, label)
  if (Object.values(map).some(entry => typeof entry !== 'object' || entry === null)) throw new Error(`host admission state: ${label} holds a malformed entry`)
  return map
}

/** Whether a stored free exception lacks one of its four text fields. */
function isMalformedException(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true
  const exception = value as Record<string, unknown>
  return ['instanceId', 'identityKey', 'canonicalHome', 'launchId'].some(field => typeof exception[field] !== 'string')
}

/** Whether a stored enrollment credential lacks its decision record or the root's signature beside it. */
function isMalformedAdmission(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return true
  const { decision, signature } = value as Record<string, unknown>
  return typeof decision !== 'object' || decision === null || Array.isArray(decision) || typeof signature !== 'string'
}

/**
 * Keep the state in one owner-only file, published by atomic whole-file rewrite.
 * @param path - the state file.
 * @returns a store over that file; an absent file is an empty host, an unreadable or malformed one is corruption.
 */
export function fileHostStore(path: string): HostStore {
  return {
    load(): HostState {
      try {
        return parseHostState(JSON.parse(readFileSync(path, 'utf8')))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyHostState(randomUUID())
        throw error
      }
    },
    async save(state): Promise<void> {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const staging = `${path}.${randomUUID()}.tmp`
      await writeFile(staging, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
      await rename(staging, path)
    },
  }
}
