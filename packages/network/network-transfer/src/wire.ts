/**
 * Boundary parsers, storage paths, canonical resource descriptions, and the signed messages of the instance network
 * transfer. Every parser rebuilds its value from validated fields only, so nothing a caller, a peer, the chunk route,
 * or the medium adds crosses inward.
 * @module @deepseek-ai/dsh-network-transfer/wire
 */
import { createHash, randomBytes } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  canonicalJson,
  NetworkError,
  parsePermit,
  type CanonicalValue,
  type NetworkAdmissionId,
  type NetworkErrorReason,
  type NetworkNodeId,
  type NetworkPermit,
  type ScopeTarget,
} from '@deepseek-ai/dsh-network-governance'
import type {
  ExportRef,
  PrepareParams,
  PreparedAnswer,
  ReserveParams,
  SettleParams,
  TicketParams,
  TransferId,
  TransferManifest,
  TransferObject,
  TransferObjectId,
  TransferPause,
  TransferPauseReason,
  TransferReceipt,
  TransferRecord,
  TransferRefusal,
  TransferRequestInput,
  TransferRequestProof,
  TransferState,
  TransferStatus,
  TransferTerminal,
  TransferTerminalReason,
  TransferTicket,
} from './types.ts'

/** Largest chunk grid the source serves and the destination asks with, in bytes. */
export const CHUNK_BYTES_MAX = 4_194_304
/** The chunk grid a source serves with when its configuration names none. */
export const CHUNK_BYTES_DEFAULT = CHUNK_BYTES_MAX
/** How long a ticket stays valid when the configuration names no lifetime, in milliseconds. */
export const TICKET_TTL_MS_DEFAULT = 600_000
/** How long an unfinished staging survives when the configuration names no term, in milliseconds. */
export const STAGING_TTL_MS_DEFAULT = 86_400_000
/** How far a chunk request's timestamp may lie from the source's clock, in milliseconds. */
export const REQUEST_SKEW_MS = 90_000
/** How many times the destination asks for one chunk before their disagreement ends the transfer. */
export const CHUNK_ATTEMPTS = 3
/** Suffix of the sidecar published beside every committed object; it carries the transfer that published it. */
export const SIDECAR_SUFFIX = '.dsh-transfer.json'
/** Path prefix every chunk route of this package answers under. */
export const TRANSFER_ROUTE_PREFIX = '/network/transfer'
/** The request header carrying the ticket. */
export const TICKET_HEADER = 'x-dsh-network-ticket'
/** The request header carrying the destination's proof. */
export const PROOF_HEADER = 'x-dsh-network-proof'
/** The request header carrying the root's `file.export` permit for this chunk. */
export const PERMIT_HEADER = 'x-dsh-network-permit'
/** The response header carrying the chunk's SHA-256. */
export const CHUNK_DIGEST_HEADER = 'x-dsh-network-sha256'
/** The content type every chunk response carries. */
export const CHUNK_CONTENT_TYPE = 'application/octet-stream'

const TICKET_LABEL = 'harniverse-network-transfer-ticket/1:'
const REQUEST_LABEL = 'harniverse-network-transfer-request/1:'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const BASE64URL = /^[A-Za-z0-9_-]+$/u
const SHA256 = /^[A-Za-z0-9_-]{43}$/u
const COLLECTION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const CONTROL = /[\u0000-\u001f\u007f]/u
const NAME_SEPARATORS = /[\\/]/u
const STATES: readonly string[] = ['authorized', 'copying', 'committed', 'cancelled', 'failed']
const ENDED: readonly string[] = ['cancelled', 'withdrawn']
const FAILURES: readonly string[] = [
  'digest-mismatch', 'source-changed', 'dest-exists', 'no-space', 'staging-expired', 'permit-refused', 'copy-failed',
]
const PAUSE_REASONS: readonly string[] = ['ticket-expired', 'authority-unavailable', 'source-unavailable']
/** Every reason the chunk route answers a request with. */
const ROUTE_REASONS: readonly string[] = [
  'INVALID_COMMAND', 'INVALID_PROOF', 'EXPIRED', 'NOT_FOUND', 'DENIED', 'AUTHORITY_UNAVAILABLE', 'SOURCE_CHANGED',
  'OUTCOME_UNKNOWN', 'APPROVAL_REQUIRED',
]
/** Longest header value the chunk route reads; a ticket and a permit each stay far below it. */
const HEADER_MAX_CHARS = 16_384

function invalid(label: string, detail: string): never {
  throw new NetworkError('INVALID_COMMAND', `${label} ${detail}`)
}

function members(value: unknown, label: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid(label, 'must be an object')
  const keys = Object.keys(value)
  const allowed: readonly string[] = [...required, ...optional]
  if (required.some(key => !keys.includes(key)) || keys.some(key => !allowed.includes(key))) {
    return invalid(label, `must carry exactly ${allowed.join(', ')}`)
  }
  return value as Record<string, unknown>
}

function count(value: unknown, label: string, least = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < least) return invalid(label, `must be a safe integer of at least ${String(least)}`)
  return value as number
}

function identifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) return invalid(label, 'must be a lowercase UUID')
  return value
}

function keyOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || !BASE64URL.test(value)) {
    return invalid(label, 'must be 1 to 512 base64url characters')
  }
  return value
}

function digestOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256.test(value)) return invalid(label, 'must be an unpadded base64url SHA-256')
  return value
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string') return invalid(label, 'must be a string')
  return value
}

function oneOf(value: unknown, label: string, allowed: readonly string[]): string {
  if (typeof value !== 'string' || !allowed.includes(value)) return invalid(label, `must be one of ${allowed.join(', ')}`)
  return value
}

function list(value: unknown, label: string, max: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > max) return invalid(label, `must be an array of at most ${String(max)} items`)
  return value
}

const transferIdOf = (value: unknown, label: string): TransferId => brandString<TransferId>(identifier(value, label))
const nodeIdOf = (value: unknown, label: string): NetworkNodeId => brandString<NetworkNodeId>(identifier(value, label))

/**
 * Rebuild one transfer id a caller supplies.
 * @param value - the id as presented.
 * @returns the validated id.
 * @throws a `NetworkError` with `INVALID_COMMAND` for anything but a lowercase UUID.
 */
export function parseTransferId(value: unknown): TransferId {
  return brandString<TransferId>(identifier(value, 'transferId'))
}

/** Whether two admission paths list the same admissions in the same order. */
export const samePath = (left: readonly NetworkAdmissionId[], right: readonly NetworkAdmissionId[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

/**
 * Rebuild one collection name a caller supplies.
 * @param value - the name as presented.
 * @param label - the field it belongs to.
 * @returns the validated name.
 * @throws a `NetworkError` with `INVALID_COMMAND` for anything but a short name of letters, digits, dot, underscore, or dash.
 */
export function parseCollection(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || !COLLECTION.test(value)) {
    return invalid(label, 'must be 1 to 128 characters starting with a letter or digit')
  }
  return value
}

/**
 * Rebuild one destination file name.
 * @param value - the name as presented.
 * @param label - the field it belongs to.
 * @returns the validated name.
 * @throws a `NetworkError` with `INVALID_COMMAND` for a separator, a path segment, a control character, a name past
 *   the filesystem bound, or a name that would collide with the sidecar of another object.
 */
export function parseName(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value, 'utf8') > 255) {
    return invalid(label, 'must be 1 to 255 bytes')
  }
  if (CONTROL.test(value) || NAME_SEPARATORS.test(value) || value === '.' || value === '..' || value.endsWith(SIDECAR_SUFFIX)) {
    return invalid(label, 'must be a single file name without separators, path segments, control characters, or the sidecar suffix')
  }
  return value
}

/**
 * Rebuild one path inside a collection.
 * @param value - the path as presented.
 * @param label - the field it belongs to.
 * @returns the validated path.
 * @throws a `NetworkError` with `INVALID_COMMAND` for an absolute path, a backslash, an empty or relative segment, or a
 *   control character.
 */
export function parsePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || CONTROL.test(value) || value.includes('\\')) {
    return invalid(label, 'must be 1 to 4096 characters without control characters or backslashes')
  }
  if (value.startsWith('/') || /^[A-Za-z]:/u.test(value)) return invalid(label, 'must be relative to the collection root')
  if (value.split('/').some(segment => segment.length === 0 || segment === '.' || segment === '..')) {
    return invalid(label, 'must not carry an empty, current, or parent segment')
  }
  return value
}

/**
 * Rebuild one export reference.
 * @param value - the reference as presented.
 * @param label - the field it belongs to.
 * @returns the validated reference.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseExportRef(value: unknown, label: string): ExportRef {
  const ref = members(value, label, ['collection', 'path'])
  return { collection: parseCollection(ref.collection, `${label}.collection`), path: parsePath(ref.path, `${label}.path`) }
}

/**
 * Rebuild one object version.
 * @param value - the object as presented.
 * @param label - the field it belongs to.
 * @returns the validated object.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseObject(value: unknown, label: string): TransferObject {
  const object = members(value, label, ['objectId', 'size', 'sha256'])
  return {
    objectId: brandString<TransferObjectId>(identifier(object.objectId, `${label}.objectId`)),
    size: count(object.size, `${label}.size`),
    sha256: digestOf(object.sha256, `${label}.sha256`),
  }
}

/**
 * Rebuild what `request` sends.
 * @param value - the request as presented.
 * @returns the validated request.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseRequest(value: unknown): TransferRequestInput {
  const request = members(value, 'request', ['sourceId', 'exportRef', 'destId', 'importCollection', 'name'])
  return {
    sourceId: nodeIdOf(request.sourceId, 'request.sourceId'),
    exportRef: parseExportRef(request.exportRef, 'request.exportRef'),
    destId: nodeIdOf(request.destId, 'request.destId'),
    importCollection: parseCollection(request.importCollection, 'request.importCollection'),
    name: parseName(request.name, 'request.name'),
  }
}

type TicketPaths = { readonly source: readonly NetworkAdmissionId[]; readonly dest: readonly NetworkAdmissionId[] }

function pathsOf(value: unknown, label: string): TicketPaths {
  const paths = members(value, label, ['source', 'dest'])
  const admissions = (ids: unknown, part: string): readonly NetworkAdmissionId[] =>
    list(ids, `${label}.${part}`, 1024).map((id, index) => brandString<NetworkAdmissionId>(identifier(id, `${label}.${part}[${String(index)}]`)))
  return { source: admissions(paths.source, 'source'), dest: admissions(paths.dest, 'dest') }
}

/**
 * Rebuild one capability ticket.
 * @param value - the ticket as presented.
 * @returns the validated ticket.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseTicket(value: unknown): TransferTicket {
  const ticket = members(value, 'ticket', [
    'transferId', 'coordinatorId', 'coordinatorKey', 'sourceId', 'sourceKey', 'destId', 'destKey', 'object', 'chunkBytes',
    'exportRef', 'importCollection', 'name', 'pathAdmissionIds', 'revision', 'expiresAt', 'signature',
  ])
  return {
    transferId: transferIdOf(ticket.transferId, 'ticket.transferId'),
    coordinatorId: nodeIdOf(ticket.coordinatorId, 'ticket.coordinatorId'),
    coordinatorKey: keyOf(ticket.coordinatorKey, 'ticket.coordinatorKey'),
    sourceId: nodeIdOf(ticket.sourceId, 'ticket.sourceId'),
    sourceKey: keyOf(ticket.sourceKey, 'ticket.sourceKey'),
    destId: nodeIdOf(ticket.destId, 'ticket.destId'),
    destKey: keyOf(ticket.destKey, 'ticket.destKey'),
    object: parseObject(ticket.object, 'ticket.object'),
    chunkBytes: chunkBytesOf(ticket.chunkBytes, 'ticket.chunkBytes'),
    exportRef: parseExportRef(ticket.exportRef, 'ticket.exportRef'),
    importCollection: parseCollection(ticket.importCollection, 'ticket.importCollection'),
    name: parseName(ticket.name, 'ticket.name'),
    pathAdmissionIds: pathsOf(ticket.pathAdmissionIds, 'ticket.pathAdmissionIds'),
    revision: count(ticket.revision, 'ticket.revision'),
    expiresAt: count(ticket.expiresAt, 'ticket.expiresAt', 1),
    signature: keyOf(ticket.signature, 'ticket.signature'),
  }
}

/**
 * The chunk grid one ticket or one configuration names.
 * @param value - the grid in bytes as presented.
 * @param label - the field it belongs to.
 * @returns the validated grid.
 * @throws a `NetworkError` with `INVALID_COMMAND` outside `1` to {@link CHUNK_BYTES_MAX}.
 */
export function chunkBytesOf(value: unknown, label: string): number {
  const grid = count(value, label, 1)
  if (grid > CHUNK_BYTES_MAX) return invalid(label, `must be at most ${String(CHUNK_BYTES_MAX)}`)
  return grid
}

/** Unpadded base64url SHA-256 of one UTF-8 text. */
function digestOfText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('base64url')
}

/**
 * Digest every field of one ticket but its signature.
 * @param ticket - the ticket without regard to its signature.
 * @returns unpadded base64url SHA-256 of the canonical JSON of the bound fields.
 */
export function ticketDigest(ticket: Omit<TransferTicket, 'signature'>): string {
  return digestOfText(canonicalJson(Object.fromEntries(Object.entries(ticket).filter(([key]) => key !== 'signature'))))
}

/**
 * Build the message a ticket's coordinator signs.
 * @param ticket - the ticket without regard to its signature.
 * @returns the ticket domain label followed by {@link ticketDigest}.
 */
export function ticketMessage(ticket: Omit<TransferTicket, 'signature'>): string {
  return `${TICKET_LABEL}${ticketDigest(ticket)}`
}

/**
 * Build the message a destination signs for one chunk request.
 * @param ticketDigest - the digest of the ticket the request carries.
 * @param offset - the offset the request asks for.
 * @param timestamp - the request's time in Unix milliseconds.
 * @param nonce - the request's random nonce.
 * @returns the request domain label, the ticket digest, the offset, the timestamp, and the nonce.
 */
export function requestMessage(ticketDigest: string, offset: number, timestamp: number, nonce: string): string {
  return `${REQUEST_LABEL}${ticketDigest}:${String(offset)}:${String(timestamp)}:${nonce}`
}

/**
 * Mint the proof of possession for one chunk request.
 * @param digest - the digest of the ticket the request carries.
 * @param offset - the offset the request asks for.
 * @param now - the requester's clock in Unix milliseconds.
 * @param sign - the destination's identity key.
 * @returns the proof the request carries in its header.
 */
export async function requestProof(
  digest: string, offset: number, now: number, sign: (message: string) => Promise<string>,
): Promise<TransferRequestProof> {
  const nonce = randomBytes(16).toString('base64url')
  return { timestamp: now, nonce, signature: await sign(requestMessage(digest, offset, now, nonce)) }
}

/**
 * Rebuild one chunk request's proof.
 * @param value - the proof as presented.
 * @returns the validated proof.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseProof(value: unknown): TransferRequestProof {
  const proof = members(value, 'proof', ['timestamp', 'nonce', 'signature'])
  const nonce = text(proof.nonce, 'proof.nonce')
  if (nonce.length === 0 || nonce.length > 128 || !BASE64URL.test(nonce)) return invalid('proof.nonce', 'must be 1 to 128 base64url characters')
  return { timestamp: count(proof.timestamp, 'proof.timestamp'), nonce, signature: keyOf(proof.signature, 'proof.signature') }
}

/**
 * Encode one header value as base64url JSON.
 * @param value - the plain value the header carries.
 * @returns the header text.
 */
export function encodeHeader(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

/**
 * Decode one header value of a chunk request.
 * @param value - the header text as received; a repeated header is refused.
 * @param label - the header's name in a refusal.
 * @returns the decoded plain value.
 * @throws a `NetworkError` with `INVALID_PROOF` for a missing, malformed, or oversized header.
 */
export function decodeHeader(value: string | string[] | undefined, label: string): unknown {
  if (typeof value !== 'string' || value.length === 0 || value.length > HEADER_MAX_CHARS || !BASE64URL.test(value)) {
    throw new NetworkError('INVALID_PROOF', `${label} must be one base64url header of at most ${String(HEADER_MAX_CHARS)} characters`)
  }
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown
  } catch {
    // Swallows the JSON parser's own error only: a header that is not JSON is no credential.
    throw new NetworkError('INVALID_PROOF', `${label} is not JSON`)
  }
}

/**
 * Rebuild a typed refusal as the chunk route wrote it.
 * @param value - the refusal body as received.
 * @returns the reason and the context the source gave.
 * @throws a `NetworkError` with `DIRECT_PATH_UNAVAILABLE` for a body that is not a refusal.
 */
export function parseRefusal(value: unknown): TransferRefusal {
  try {
    const refusal = members(value, 'refusal', ['reason', 'detail'])
    return {
      reason: oneOf(refusal.reason, 'refusal.reason', ROUTE_REASONS) as NetworkErrorReason,
      detail: text(refusal.detail, 'refusal.detail'),
    }
  } catch {
    // Swallows the parser's own refusal only: a body that is not a typed refusal is a route that could not be reached.
    throw new NetworkError('DIRECT_PATH_UNAVAILABLE', 'the source did not answer a typed refusal')
  }
}

function terminalOf(value: unknown, label: string, state: TransferState): TransferTerminal {
  const terminal = members(value, label, ['reason', 'at'], ['detail'])
  const reason = oneOf(terminal.reason, `${label}.reason`, [...ENDED, ...FAILURES]) as TransferTerminalReason
  const ended = ENDED.includes(reason)
  if (state === 'cancelled' ? !ended : ended) return invalid(label, 'must name who ended a cancelled transfer, or what failed a failed one')
  return {
    reason,
    at: count(terminal.at, `${label}.at`),
    ...(terminal.detail === undefined ? {} : { detail: text(terminal.detail, `${label}.detail`) }),
  }
}

function pauseOf(value: unknown, label: string): TransferPause {
  const pause = members(value, label, ['reason', 'at'], ['detail'])
  return {
    reason: oneOf(pause.reason, `${label}.reason`, PAUSE_REASONS) as TransferPauseReason,
    at: count(pause.at, `${label}.at`),
    ...(pause.detail === undefined ? {} : { detail: text(pause.detail, `${label}.detail`) }),
  }
}

/**
 * Rebuild one receipt as a peer gave it.
 * @param value - the receipt as received.
 * @returns the validated receipt.
 * @throws a `NetworkError` with `INVALID_COMMAND` for a malformed field or a terminal fact that does not match the state.
 */
export function parseReceipt(value: unknown): TransferReceipt {
  const receipt = members(value, 'receipt', ['transferId', 'sourceId', 'destId', 'state', 'object', 'size', 'sha256', 'at'], ['terminal', 'paused'])
  const object = parseObject(receipt.object, 'receipt.object')
  const state = oneOf(receipt.state, 'receipt.state', STATES) as TransferState
  if (receipt.size !== object.size || receipt.sha256 !== object.sha256) return invalid('receipt', 'must repeat the size and the digest of its object')
  const terminal = receipt.terminal === undefined ? undefined : terminalOf(receipt.terminal, 'receipt.terminal', state)
  const paused = receipt.paused === undefined ? undefined : pauseOf(receipt.paused, 'receipt.paused')
  if ((state === 'cancelled' || state === 'failed') !== (terminal !== undefined)) return invalid('receipt', 'carries a terminal fact exactly in a cancelled or failed state')
  if (state !== 'authorized' && paused !== undefined) return invalid('receipt', 'carries a pause only in the authorized state')
  return {
    transferId: transferIdOf(receipt.transferId, 'receipt.transferId'),
    sourceId: nodeIdOf(receipt.sourceId, 'receipt.sourceId'),
    destId: nodeIdOf(receipt.destId, 'receipt.destId'),
    state,
    object,
    size: object.size,
    sha256: object.sha256,
    at: count(receipt.at, 'receipt.at'),
    ...(terminal === undefined ? {} : { terminal }),
    ...(paused === undefined ? {} : { paused }),
  }
}

/**
 * Rebuild one transfer record from the medium.
 * @param value - the stored record.
 * @returns the validated record.
 * @throws a `NetworkError` with `INVALID_COMMAND` naming the first malformed field or the first fields that disagree.
 */
export function parseRecord(value: unknown): TransferRecord {
  const record = members(value, 'transfer record', [
    'transferId', 'state', 'coordinatorId', 'sourceId', 'destId', 'exportRef', 'importCollection', 'name', 'object', 'chunkBytes', 'ticket', 'createdAt', 'updatedAt',
  ], ['receipt', 'paused'])
  const transferId = transferIdOf(record.transferId, 'transfer record transferId')
  const coordinatorId = nodeIdOf(record.coordinatorId, 'transfer record coordinatorId')
  const sourceId = nodeIdOf(record.sourceId, 'transfer record sourceId')
  const destId = nodeIdOf(record.destId, 'transfer record destId')
  const exportRef = parseExportRef(record.exportRef, 'transfer record exportRef')
  const importCollection = parseCollection(record.importCollection, 'transfer record importCollection')
  const name = parseName(record.name, 'transfer record name')
  const state = oneOf(record.state, 'transfer record state', STATES) as TransferState
  const object = parseObject(record.object, 'transfer record object')
  const ticket = parseTicket(record.ticket)
  if (ticket.transferId !== transferId || ticket.coordinatorId !== coordinatorId || ticket.sourceId !== sourceId
    || ticket.destId !== destId || canonicalJson(ticket.exportRef) !== canonicalJson(exportRef)
    || ticket.importCollection !== importCollection || ticket.name !== name || ticket.object.sha256 !== object.sha256
    || ticket.object.size !== object.size || record.chunkBytes !== ticket.chunkBytes) {
    return invalid('transfer record', 'does not match its ticket')
  }
  const receipt = record.receipt === undefined ? undefined : parseReceipt(record.receipt)
  const paused = record.paused === undefined ? undefined : pauseOf(record.paused, 'transfer record paused')
  if (isTerminal(state) !== (receipt !== undefined)) return invalid('transfer record', 'carries a receipt exactly in a terminal state')
  if (receipt !== undefined && (receipt.state !== state || receipt.transferId !== transferId || receipt.sourceId !== sourceId
    || receipt.destId !== destId || receipt.sha256 !== object.sha256)) {
    return invalid('transfer record', 'does not match its receipt')
  }
  if (state === 'copying' && paused !== undefined) return invalid('transfer record', 'is not paused while copying')
  return {
    transferId,
    state,
    coordinatorId,
    sourceId,
    destId,
    exportRef,
    importCollection,
    name,
    object,
    chunkBytes: ticket.chunkBytes,
    ticket,
    ...(receipt === undefined ? {} : { receipt }),
    ...(paused === undefined ? {} : { paused }),
    createdAt: count(record.createdAt, 'transfer record createdAt'),
    updatedAt: count(record.updatedAt, 'transfer record updatedAt'),
  }
}

/**
 * Rebuild the status one end answered.
 * @param value - the status as received.
 * @returns the validated status.
 * @throws a `NetworkError` with `INVALID_COMMAND` for a malformed field or a terminal fact that disagrees with the record.
 */
export function parseStatus(value: unknown): TransferStatus {
  const status = members(value, 'status', ['state', 'receivedBytes', 'transfer'], ['terminal'])
  const transfer = parseRecord(status.transfer)
  if (status.state !== transfer.state) return invalid('status', 'does not match its transfer')
  const terminal = status.terminal === undefined ? undefined : terminalOf(status.terminal, 'status.terminal', transfer.state)
  if (canonicalJson(terminal ?? null) !== canonicalJson(transfer.receipt?.terminal ?? null)) return invalid('status', 'carries a terminal fact its record does not')
  return { state: transfer.state, receivedBytes: count(status.receivedBytes, 'status.receivedBytes'), transfer, ...(terminal === undefined ? {} : { terminal }) }
}

/**
 * Rebuild one staging manifest from the medium.
 * @param value - the stored manifest.
 * @returns the validated manifest.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseManifest(value: unknown): TransferManifest {
  const manifest = members(value, 'manifest', ['transferId', 'nextOffset', 'chunkDigests', 'receivedBytes'])
  return {
    transferId: transferIdOf(manifest.transferId, 'manifest transferId'),
    nextOffset: count(manifest.nextOffset, 'manifest nextOffset'),
    chunkDigests: list(manifest.chunkDigests, 'manifest chunkDigests', 1_048_576).map((digest, index) => digestOf(digest, `manifest chunkDigests[${String(index)}]`)),
    receivedBytes: count(manifest.receivedBytes, 'manifest receivedBytes'),
  }
}

/**
 * Whether one manifest continues one object on one chunk grid.
 * @param manifest - the manifest as read.
 * @param chunkBytes - the ticket's chunk grid.
 * @param size - the object's size.
 * @returns whether every chunk before `nextOffset` is accounted for and the offset lies on the grid, at or before the end.
 */
export function manifestContinues(manifest: TransferManifest, chunkBytes: number, size: number): boolean {
  const full = Math.floor(manifest.nextOffset / chunkBytes)
  const partial = manifest.nextOffset % chunkBytes
  return manifest.receivedBytes === manifest.nextOffset && manifest.nextOffset <= size
    && manifest.chunkDigests.length === full + (partial === 0 ? 0 : 1)
    && (partial === 0 || manifest.nextOffset === size)
}

/**
 * Rebuild the answer of `networkTransfer/prepare` as a source gave it.
 * @param value - the answer as received.
 * @returns the validated answer.
 * @throws a `NetworkError` with `INVALID_COMMAND` for a malformed answer.
 */
export function parsePrepared(value: unknown): PreparedAnswer {
  const answer = members(value, 'prepare answer', ['object', 'chunkBytes'])
  return { object: parseObject(answer.object, 'prepare answer object'), chunkBytes: chunkBytesOf(answer.chunkBytes, 'prepare answer chunkBytes') }
}

/**
 * Rebuild the parameters of `networkTransfer/prepare` or `networkTransfer/reserve` together with the actor its permit claims.
 * @param token - the permit as presented.
 * @param label - the Remote's name in a refusal.
 * @returns the claimed actor; the authority's consumption is what verifies the claim.
 * @throws a `NetworkError` with `INVALID_PROOF` for a token that is not a permit.
 */
export function claimedActor(token: unknown, label: string): NetworkNodeId {
  if (token === undefined) return invalid(label, 'must carry a token')
  try {
    return parsePermit(token).actorId
  } catch {
    // Swallows the governance parser's own refusal only: a token that does not parse as a permit is no proof.
    throw new NetworkError('INVALID_PROOF', `${label} token is not a permit`)
  }
}

/**
 * One value a Remote carries to the operation that verifies it, passed on as the type it claims to be. The parameter
 * parsers judge the fields they own; {@link claimedActor} and the authority's consumption verify a permit, and
 * {@link parseTicket} and {@link parseReceipt} a ticket or a receipt, where the operation runs, with their own refusal.
 */
const carriedPermit = (value: unknown): NetworkPermit => value as NetworkPermit
const carriedTicket = (value: unknown): TransferTicket => value as TransferTicket
const carriedReceipt = (value: unknown): TransferReceipt => value as TransferReceipt

/**
 * Rebuild the parameters of `networkTransfer/prepare`.
 * @param value - the parameters as presented.
 * @returns the validated parameters.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parsePrepareParams(value: unknown): PrepareParams {
  const params = members(value, 'prepare', ['token', 'transferId', 'exportRef'])
  return { token: carriedPermit(params.token), transferId: transferIdOf(params.transferId, 'prepare.transferId'), exportRef: parseExportRef(params.exportRef, 'prepare.exportRef') }
}

/**
 * Rebuild the parameters of `networkTransfer/reserve`.
 * @param value - the parameters as presented.
 * @returns the validated parameters.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseReserveParams(value: unknown): ReserveParams {
  const params = members(value, 'reserve', ['token', 'transferId', 'object', 'importCollection', 'name'])
  return {
    token: carriedPermit(params.token),
    transferId: transferIdOf(params.transferId, 'reserve.transferId'),
    object: parseObject(params.object, 'reserve.object'),
    importCollection: parseCollection(params.importCollection, 'reserve.importCollection'),
    name: parseName(params.name, 'reserve.name'),
  }
}

/**
 * Rebuild the parameters of `networkTransfer/authorize`.
 * @param value - the parameters as presented.
 * @returns the validated ticket.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseAuthorizeParams(value: unknown): TicketParams {
  const params = members(value, 'authorize', ['ticket'])
  return { ticket: carriedTicket(params.ticket) }
}

/**
 * Rebuild the parameters of `networkTransfer/settle`.
 * @param value - the parameters as presented.
 * @returns the validated parameters.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseSettleParams(value: unknown): SettleParams {
  const params = members(value, 'settle', ['ticket', 'receipt'])
  return { ticket: carriedTicket(params.ticket), receipt: carriedReceipt(params.receipt) }
}

/** Whether one state ends a transfer. */
export const isTerminal = (state: TransferState): boolean => state === 'committed' || state === 'cancelled' || state === 'failed'

/** How the copy answers one refusal of the authority, a peer, or the transport. */
export type TransferOutcome =
  | { readonly kind: 'pause'; readonly pause: TransferPause }
  | { readonly kind: 'fail'; readonly terminal: TransferTerminal }

/**
 * Classify one typed refusal into the pause or the terminal fact the copy answers it with.
 * An unreachable authority, an outcome the authority could not record, an expired ticket, and a missing direct path
 * pause the copy; a changed source, an occupied name, a full medium, a refused permit, and every other refusal end it.
 * @param reason - the refusal's closed reason.
 * @param detail - the refusal's context.
 * @param now - the clock in Unix milliseconds.
 * @param stale - what `EXPIRED` names in this call: the ticket at a peer or the route, a permit at the authority.
 * @returns the pause or the terminal fact.
 */
export function outcomeOf(reason: NetworkErrorReason, detail: string, now: number, stale: 'ticket-expired' | 'authority-unavailable'): TransferOutcome {
  const paused = (pauseReason: TransferPauseReason): TransferOutcome =>
    ({ kind: 'pause', pause: { reason: pauseReason, at: now, detail } })
  const failed = (terminalReason: TransferTerminalReason): TransferOutcome =>
    ({ kind: 'fail', terminal: { reason: terminalReason, at: now, detail } })
  switch (reason) {
    case 'AUTHORITY_UNAVAILABLE':
    case 'OUTCOME_UNKNOWN':
      return paused('authority-unavailable')
    case 'EXPIRED':
      return paused(stale)
    case 'DIRECT_PATH_UNAVAILABLE':
      return paused('source-unavailable')
    case 'SOURCE_CHANGED':
      return failed('source-changed')
    case 'DEST_EXISTS':
      return failed('dest-exists')
    case 'NO_SPACE':
      return failed('no-space')
    case 'DENIED':
    case 'INVALID_PROOF':
    case 'APPROVAL_REQUIRED':
      return failed('permit-refused')
    default:
      return failed('copy-failed')
  }
}

/** The path of one chunk request. */
export const chunkPath = (transferId: TransferId, offset: number): string => `${TRANSFER_ROUTE_PREFIX}/${transferId}/chunk?offset=${String(offset)}`
/** The directory one transfer stages its copy in. */
export const stagingDir = (stagingRoot: string, transferId: TransferId): string => `${stagingRoot}/${transferId}`
/** The sidecar published beside one object. */
export const sidecarPath = (target: string): string => `${target}${SIDECAR_SUFFIX}`

/** The resource of one export preparation: the transfer and the exact file the source pins. */
export const prepareResource = (transferId: TransferId, exportRef: ExportRef): CanonicalValue => ({
  via: 'network-transfer', step: 'prepare', transferId, collection: exportRef.collection, path: exportRef.path,
})
/** The resource of one destination reservation: the transfer, the object version, the collection, and the name. */
export const reserveResource = (
  transferId: TransferId, object: TransferObject, importCollection: string, name: string,
): CanonicalValue => ({
  via: 'network-transfer', step: 'reserve', transferId, object: object.objectId, sha256: object.sha256, size: object.size, collection: importCollection, name,
})

/** The resource of one chunk export: the transfer, the object version, and the exact offset. */
export const exportResource = (transferId: TransferId, object: TransferObject, offset: number): CanonicalValue => ({
  via: 'network-transfer', step: 'chunk', transferId, object: object.objectId, sha256: object.sha256, offset,
})
/** The resource of one commit: the transfer, the object version, the collection, and the name. */
export const commitResource = (transferId: TransferId, object: TransferObject, importCollection: string, name: string): CanonicalValue => ({
  via: 'network-transfer', step: 'commit', transferId, object: object.objectId, sha256: object.sha256, collection: importCollection, name,
})

/**
 * The objects a data operation of one transfer touches: the instance that executes it and the instance that acts,
 * named once when they coincide.
 * @param executorId - the node that runs the operation.
 * @param actorId - the instance that acts.
 * @returns both as node targets.
 */
export function transferTargets(executorId: NetworkNodeId, actorId: NetworkNodeId): readonly ScopeTarget[] {
  const executor: ScopeTarget = { kind: 'node', id: executorId }
  return executorId === actorId ? [executor] : [executor, { kind: 'node', id: actorId }]
}
