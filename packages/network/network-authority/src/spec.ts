/** Storage domain of the network authority: the committed decisions, viewer acknowledgements, the token ledger, and the entry log. */
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  normalizeOrigin,
  parseDecision,
  parseHostKeys,
  parseLease,
  parsePermit,
  type HostAccountId,
  type NetworkId,
  type NetworkLease,
  type NetworkNodeId,
  type NetworkPermit,
  type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { AckRecord, AuthorityRecord, LeaseRecord, NodeControl, PermitRecord, PermitSettlement, SubtreeAdoption } from './types.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const BASE64URL = /^[A-Za-z0-9_-]+$/u
/** The record of a home that belongs to no network yet. */
const UNBOUND: AuthorityRecord = { kind: 'none' }

function exact(value: unknown, label: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`)
  const record = value as Record<string, unknown>
  if (required.some(key => !(key in record)) || Object.keys(record).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error(`${label} must carry exactly ${[...required, ...optional].join(', ')}`)
  }
  return record
}

function integer(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${label} must be a non-negative safe integer`)
  return value as number
}

function text(value: unknown, label: string, max: number, pattern = /^[\x21-\x7e]+$/u): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !pattern.test(value)) {
    throw new Error(`${label} must be a string of 1 to ${String(max)} allowed characters`)
  }
  return value
}

const networkId = (value: unknown, label: string): NetworkId => brandString<NetworkId>(text(value, label, 36, UUID))
const nodeId = (value: unknown, label: string): NetworkNodeId => brandString<NetworkNodeId>(text(value, label, 36, UUID))

/**
 * Rebuild one committed record from the medium.
 * @param value - the stored record.
 * @returns the validated decision and the root's signature.
 * @throws an `Error` naming the first malformed field.
 */
export function parseSignedDecision(value: unknown): SignedDecision {
  const record = exact(value, 'signed decision', ['decision', 'signature'])
  return { decision: parseDecision(record.decision), signature: text(record.signature, 'signature', 512, BASE64URL) }
}

/**
 * Rebuild the home's network record from the medium.
 * @param value - the stored global.
 * @returns the validated record.
 * @throws an `Error` naming the first malformed field.
 */
export function parseAuthorityRecord(value: unknown): AuthorityRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('authority record must be an object')
  if ((value as { kind?: unknown }).kind === 'none') return exact(value, 'authority record', ['kind']) as unknown as AuthorityRecord
  const node = (value as { kind?: unknown }).kind === 'node'
  const record = exact(value, 'authority record', [
    'kind', 'networkId', 'rootId', 'rootKey', 'hostAccountId', node ? 'nodeId' : 'createdAt',
  ], node ? ['joinedAt', 'control'] : ['hosts', 'adoption'])
  const identity = {
    networkId: networkId(record.networkId, 'networkId'),
    rootId: nodeId(record.rootId, 'rootId'),
    rootKey: text(record.rootKey, 'rootKey', 128, BASE64URL),
    hostAccountId: brandString<HostAccountId>(text(record.hostAccountId, 'hostAccountId', 128)),
  }
  if (node) {
    return {
      kind: 'node', ...identity, nodeId: nodeId(record.nodeId, 'nodeId'), joinedAt: integer(record.joinedAt, 'joinedAt'),
      ...(record.control === undefined ? {} : { control: control(record.control) }),
    }
  }
  return {
    kind: 'root', ...identity, createdAt: integer(record.createdAt, 'createdAt'), hosts: parseHostKeys(record.hosts ?? []),
    ...(record.adoption === undefined ? {} : { adoption: adoption(record.adoption) }),
  }
}

/** Rebuild the pending adoption of a split root; the record must parse and the predecessor must be named whole. */
function adoption(value: unknown): SubtreeAdoption {
  const record = exact(value, 'adoption', ['record', 'predecessor'])
  const predecessor = exact(record.predecessor, 'adoption.predecessor', ['networkId', 'rootId', 'rootKey'])
  return {
    record: parseSignedDecision(record.record),
    predecessor: {
      networkId: networkId(predecessor.networkId, 'adoption.predecessor.networkId'),
      rootId: nodeId(predecessor.rootId, 'adoption.predecessor.rootId'),
      rootKey: text(predecessor.rootKey, 'adoption.predecessor.rootKey', 128, BASE64URL),
    },
  }
}

/** Rebuild a node's control channel; the origin is stored as {@link normalizeOrigin} wrote it. */
function control(value: unknown): NodeControl {
  const record = exact(value, 'control', ['origin'], ['grantId', 'throughRevision'])
  let origin: string
  try {
    origin = normalizeOrigin(text(record.origin, 'control.origin', 2048))
  } catch {
    // The normalizer reports a malformed origin as NetworkError; the medium reports every malformed field as an Error.
    throw new Error('control.origin must be a bare http or https origin')
  }
  return {
    origin,
    ...(record.grantId === undefined ? {} : { grantId: text(record.grantId, 'control.grantId', 256) }),
    ...(record.throughRevision === undefined ? {} : { throughRevision: integer(record.throughRevision, 'control.throughRevision') }),
  }
}

/**
 * Rebuild one acknowledgement from the medium.
 * @param value - the stored record.
 * @returns the validated acknowledgement.
 * @throws an `Error` naming the first malformed field.
 */
export function parseAckRecord(value: unknown): AckRecord {
  const record = exact(value, 'acknowledgement', ['nodeId', 'throughRevision', 'at'])
  return { nodeId: nodeId(record.nodeId, 'nodeId'), throughRevision: integer(record.throughRevision, 'throughRevision'), at: integer(record.at, 'at') }
}

function settlement(value: unknown): PermitSettlement {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('settlement must be an object')
  const kind = (value as { kind?: unknown }).kind
  if (kind !== 'pending' && kind !== 'consumed' && kind !== 'failed') throw new Error('settlement kind must be pending, consumed, or failed')
  const record = exact(value, 'settlement', ['kind', 'at'], kind === 'pending' ? [] : [kind === 'consumed' ? 'value' : 'error'])
  if (kind === 'pending') return { kind, at: integer(record.at, 'at') }
  return kind === 'consumed'
    ? { kind, at: integer(record.at, 'at'), value: text(record.value, 'value', 1_048_576, /^.*$/su) }
    : { kind, at: integer(record.at, 'at'), error: text(record.error, 'error', 2048, /^.*$/su) }
}

/**
 * Rebuild one permit ledger entry from the medium.
 * @param value - the stored record.
 * @returns the validated entry.
 * @throws an `Error` naming the first malformed field.
 */
export function parsePermitRecord(value: unknown): PermitRecord {
  const record = exact(value, 'permit record', ['permit', 'issuedAt'], ['settlement'])
  return {
    permit: permit(record.permit),
    issuedAt: integer(record.issuedAt, 'issuedAt'),
    ...(record.settlement === undefined ? {} : { settlement: settlement(record.settlement) }),
  }
}

function permit(value: unknown): NetworkPermit {
  try {
    return parsePermit(value)
  } catch (error) {
    throw new Error(`permit: ${(error as Error).message}`, { cause: error })
  }
}

/**
 * Rebuild one lease record from the medium.
 * @param value - the stored record.
 * @returns the validated record.
 * @throws an `Error` naming the first malformed field.
 */
export function parseLeaseRecord(value: unknown): LeaseRecord {
  const record = exact(value, 'lease record', ['lease', 'issuedAt'])
  let lease: NetworkLease
  try {
    lease = parseLease(record.lease)
  } catch (error) {
    throw new Error(`lease: ${(error as Error).message}`, { cause: error })
  }
  return { lease, issuedAt: integer(record.issuedAt, 'issuedAt') }
}

/** Turn a throwing parser into the predicate a zod custom check needs: `safeParse` must answer, never throw. */
function accepts<T>(parse: (value: unknown) => T): (value: unknown) => value is T {
  return (value): value is T => {
    try {
      parse(value)
      return true
    } catch {
      // Swallows the parser's own validation error only: the check reports the value as invalid.
      return false
    }
  }
}

/**
 * Durable layout of one authority: version 1 is the initial layout and no earlier version exists.
 * Every record is rebuilt through the governance parsers, so the medium never yields a shape the reducer did not produce.
 * The entry log alone loads as the medium holds it: a damaged record there is reported as a gap by {@link foldEntryLog}
 * and must neither refuse the rest of the authority nor pass as an entry.
 */
export const networkAuthorityDomainSpec = defineDomain({
  name: 'network_authority',
  version: 1,
  global: { schema: z.custom<AuthorityRecord>(accepts(parseAuthorityRecord)), initial: UNBOUND },
  tables: {
    decisions: domainTable<string, SignedDecision>(z.custom<SignedDecision>(accepts(parseSignedDecision))),
    acks: domainTable<string, AckRecord>(z.custom<AckRecord>(accepts(parseAckRecord))),
    permits: domainTable<string, PermitRecord>(z.custom<PermitRecord>(accepts(parsePermitRecord))),
    leases: domainTable<string, LeaseRecord>(z.custom<LeaseRecord>(accepts(parseLeaseRecord))),
    entries: domainTable<string, unknown>(z.unknown()),
  },
})
