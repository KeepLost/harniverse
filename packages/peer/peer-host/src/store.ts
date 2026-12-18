/** Durable paired-peer store: `peers.json` under the accepting instance's home. */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PeerError, closePeerLink, parsePeerLink } from '@deepseek-ai/dsh-peer-protocol'
import type { PeerInstanceId, PeerLink, PeerRecord, PeerStoreFile, PeerSurface } from '@deepseek-ai/dsh-peer-protocol'
import { writeFileAtomic, writeFailureName } from './atomic-file.ts'

/**
 * Resolve the store path inside one home.
 * @param home - absolute Harness home directory.
 * @returns the `peers.json` path.
 */
export function peerStorePath(home: string): string {
  return join(home, 'peers.json')
}

/**
 * Read and validate the complete store; an absent file is an empty store.
 * @param home - absolute Harness home directory.
 * @returns the stored records in insertion order.
 * @throws a {@link PeerError} with `CORRUPT_INSTANCE` for malformed documents.
 */
export async function readPeerStore(home: string): Promise<PeerRecord[]> {
  let text: string
  try {
    text = await readFile(peerStorePath(home), 'utf8')
  } catch {
    return []
  }
  if (typeof text !== 'string' || text.trim() === '') return []
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new PeerError('CORRUPT_INSTANCE', 'peers.json is not JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PeerError('CORRUPT_INSTANCE', 'peers.json is not an object')
  }
  const record = value as Record<string, unknown>
  if (record.version !== 1 || !Array.isArray(record.peers)) {
    throw new PeerError('CORRUPT_INSTANCE', 'peers.json has an unsupported shape')
  }
  return record.peers.map(peer => parsePeerRecord(peer))
}

/** Validate one surface object; a three-field pre-artifact surface reads back with `artifacts` defaulted off.
 * @param value - untrusted surface object.
 * @param detail - corruption detail label naming the containing field.
 * @returns the validated surface.
 * @throws a {@link PeerError} with `CORRUPT_INSTANCE` for malformed surfaces.
 */
function parsePeerSurface(value: Record<string, unknown>, detail: string): PeerSurface {
  const keys = Object.keys(value)
  if (typeof value.delegate !== 'boolean' || typeof value.message !== 'boolean' || typeof value.list !== 'boolean'
    || (keys.length === 4 && typeof value.artifacts !== 'boolean') || (keys.length !== 3 && keys.length !== 4)) {
    throw new PeerError('CORRUPT_INSTANCE', detail)
  }
  return keys.length === 3
    ? { delegate: value.delegate, message: value.message, list: value.list, artifacts: false }
    : value as unknown as PeerSurface
}

/**
 * Parse and validate one stored paired-peer record.
 * @param value - candidate record value.
 * @returns the validated record.
 * @throws a {@link PeerError} with `CORRUPT_INSTANCE` for malformed records.
 */
export function parsePeerRecord(value: unknown): PeerRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PeerError('CORRUPT_INSTANCE', 'peer record is not an object')
  }
  const record = value as unknown as Record<string, unknown>
  const keys = ['instanceId', 'displayName', 'platform', 'arch', 'version', 'surface', 'pairedVia', 'status', 'firstSeenAt', 'lastSeenAt']
  const optional = ['identityPublicKey', 'pendingSurface', 'link']
  const present = Object.keys(record)
  const extras = present.filter(key => !keys.includes(key))
  if (keys.some(key => !(key in record)) || extras.some(key => !optional.includes(key))) {
    throw new PeerError('CORRUPT_INSTANCE', 'peer record fields mismatch')
  }
  if ('identityPublicKey' in record && (typeof record.identityPublicKey !== 'string' || record.identityPublicKey.length === 0
    || record.identityPublicKey.length > 512)) {
    throw new PeerError('CORRUPT_INSTANCE', 'peer record identity key')
  }
  if (typeof record.instanceId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(record.instanceId)) {
    throw new PeerError('CORRUPT_INSTANCE', 'peer record instance id')
  }
  if (typeof record.displayName !== 'string' || record.displayName.length < 1 || record.displayName.length > 64
    || typeof record.platform !== 'string' || record.platform.length === 0 || record.platform.length > 32
    || typeof record.arch !== 'string' || record.arch.length === 0 || record.arch.length > 16
    || typeof record.version !== 'string' || record.version.length === 0 || record.version.length > 32) {
    throw new PeerError('CORRUPT_INSTANCE', 'peer record identity fields')
  }
  if (typeof record.surface !== 'object' || record.surface === null || Array.isArray(record.surface)) {
    throw new PeerError('CORRUPT_INSTANCE', 'peer record surface')
  }
  record.surface = parsePeerSurface(record.surface as Record<string, unknown>, 'peer record surface fields')
  if ('pendingSurface' in record) {
    const pending = record.pendingSurface
    if (typeof pending !== 'object' || pending === null || Array.isArray(pending)) {
      throw new PeerError('CORRUPT_INSTANCE', 'peer record pending surface')
    }
    record.pendingSurface = parsePeerSurface(pending as Record<string, unknown>, 'peer record pending surface fields')
  }
  if ('link' in record) record.link = parsePeerLink(record.link)
  if ((record.pairedVia !== 'invitation' && record.pairedVia !== 'coordinator') || (record.status !== 'active' && record.status !== 'revoked')) {
    throw new PeerError('CORRUPT_INSTANCE', 'peer record admission fields')
  }
  if (typeof record.firstSeenAt !== 'string' || Number.isNaN(Date.parse(record.firstSeenAt))
    || typeof record.lastSeenAt !== 'string' || Number.isNaN(Date.parse(record.lastSeenAt))) {
    throw new PeerError('CORRUPT_INSTANCE', 'peer record timestamps')
  }
  return record as unknown as PeerRecord
}


/**
 * Atomically persist the complete store with owner-only permissions.
 * @param home - absolute Harness home directory.
 * @param peers - complete record list replacing the store.
 */
export async function writePeerStore(home: string, peers: readonly PeerRecord[]): Promise<void> {
  const document: PeerStoreFile = { version: 1, peers: [...peers] }
  try {
    await writeFileAtomic(peerStorePath(home), `${JSON.stringify(document)}\n`)
  } catch (error) {
    throw new PeerError('STORE_FAILED', writeFailureName(error))
  }
}

/**
 * Look up one record by instance id.
 * @param peers - current records.
 * @param instanceId - exact instance id.
 * @returns the record, or `undefined` when absent.
 */
export function findPeer(peers: readonly PeerRecord[], instanceId: PeerInstanceId): PeerRecord | undefined {
  return peers.find(peer => peer.instanceId === instanceId)
}

/** A paired-peer record that holds a link; every revoked record does. */
type LinkedRecord = PeerRecord & { readonly link: PeerLink }

/**
 * Close one paired peer's link from the accepting endpoint and mark the peer `revoked` in one durable write.
 * The closed record stays in the store as the tombstone that keeps the closed link id refused.
 * @param home - absolute Harness home directory.
 * @param instanceId - the peer whose link closes.
 * @param now - the closing moment.
 * @returns the closed record.
 * @throws a {@link PeerError} with `RECORD_NOT_FOUND` when no such peer is stored.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` when the record holds no link, or `PEER_LINK_CLOSED` when its link
 *   is already closed.
 */
export async function revokeStoredPeer(home: string, instanceId: PeerInstanceId, now: Date): Promise<LinkedRecord> {
  const peers = await readPeerStore(home)
  const record = findPeer(peers, instanceId)
  if (record === undefined) throw new PeerError('RECORD_NOT_FOUND')
  const link = record.link
  // This home accepted every link it stores, so it is the accepting endpoint; a closed link never closes twice.
  if (link === undefined) throw new PeerError('PEER_LINK_REQUIRED')
  return await commitRevocation(home, peers, record, closePeerLink(link, link.right, now))
}

/**
 * Close the stored link a root decision closed and mark its peer `revoked` in one durable write.
 * This home only learned of the closure, so the stored link names no closing endpoint; a link already closed is answered as stored.
 * @param home - absolute Harness home directory.
 * @param linkId - the relation id of the closed link.
 * @param now - the closing moment.
 * @returns the closed record and whether this call closed it, or `undefined` when no stored link has that id.
 */
export async function closeStoredPeerLink(
  home: string,
  linkId: string,
  now: Date,
): Promise<{ readonly record: LinkedRecord; readonly closed: boolean } | undefined> {
  const peers = await readPeerStore(home)
  const record = peers.find((peer): peer is LinkedRecord => peer.link?.linkId === linkId)
  if (record === undefined) return undefined
  if (record.link.state === 'closed') return { record, closed: false }
  const link: PeerLink = { ...record.link, state: 'closed', closedAt: now.toISOString() }
  return { record: await commitRevocation(home, peers, record, link), closed: true }
}

/**
 * Commit one closed link and the `revoked` status together, replacing the record among the records read before the close.
 * @param home - absolute Harness home directory.
 * @param peers - the records read before the close; the write keeps every other record as read.
 * @param record - the record being closed.
 * @param link - its closed link.
 * @returns the committed record.
 */
async function commitRevocation(home: string, peers: readonly PeerRecord[], record: PeerRecord, link: PeerLink): Promise<LinkedRecord> {
  const revoked: LinkedRecord = { ...record, link, status: 'revoked' }
  await writePeerStore(home, peers.map(peer => peer.instanceId === record.instanceId ? revoked : peer))
  return revoked
}
