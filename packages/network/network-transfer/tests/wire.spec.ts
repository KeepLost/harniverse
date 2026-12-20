/**
 * The boundary of the network transfer: every parser rebuilds its value from validated fields, every signed message is
 * domain-labelled over a canonical digest, and every resource and path is spelled the way both ends expect.
 */
import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { NetworkError, resourceDigestOf, type NetworkErrorReason, type NetworkPermit } from '@deepseek-ai/dsh-network-governance'
import { verifyPeerSignature, type IdentityKey } from '@deepseek-ai/dsh-peer-protocol'
import * as Wire from '../src/wire.ts'
import type { NetworkAdmissionId, NetworkId, NetworkNodeId, NetworkPermitId } from '@deepseek-ai/dsh-network-governance'
import type { TransferId, TransferRecord, TransferObjectId, TransferReceipt, TransferState, TransferTicket } from '../src/types.ts'

/** One value standing in for every branded id kind the parsers carry. */
type AnyId = TransferId & NetworkNodeId & TransferObjectId & NetworkAdmissionId & NetworkPermitId & NetworkId

const ID = '11111111-2222-4333-8444-555555555555' as AnyId
const OTHER = '99999999-8888-4777-8666-555555555555' as AnyId
const SHA = 'xHbFJ3_J4cidzeOnWY1JlNMk6PqzsGQvIOAkwnRieQA'
const KEY = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE'
const OBJECT = { objectId: ID, size: 300, sha256: SHA }

interface Refusal {
  readonly reason: NetworkErrorReason
  readonly detail: string
}

/** One typed refusal of a throwing body; throws naming anything else. */
function refuse(body: () => unknown): Refusal {
  try {
    body()
  } catch (error) {
    if (error instanceof NetworkError) return { reason: error.reason, detail: error.detail }
    throw error
  }
  throw new Error('expected a refusal')
}

function key(): IdentityKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: async message => sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  }
}

function ticket(): TransferTicket {
  return {
    transferId: ID,
    coordinatorId: OTHER,
    coordinatorKey: KEY,
    sourceId: OTHER,
    sourceKey: KEY,
    destId: ID,
    destKey: KEY,
    object: { objectId: OTHER, size: 5000, sha256: SHA },
    chunkBytes: 4096,
    exportRef: { collection: 'exports', path: 'dir/file.bin' },
    importCollection: 'incoming',
    name: 'file.bin',
    pathAdmissionIds: { source: [ID], dest: [] },
    revision: 7,
    expiresAt: 10,
    signature: 'c2ln',
  }
}

function receipt(): TransferReceipt {
  return {
    transferId: ID, sourceId: OTHER, destId: ID, state: 'copying',
    object: { objectId: OTHER, size: 5000, sha256: SHA }, size: 5000, sha256: SHA, at: 3,
  }
}

function record(): TransferRecord {
  return {
    transferId: ID, state: 'authorized', coordinatorId: OTHER, sourceId: OTHER, destId: ID,
    exportRef: { collection: 'exports', path: 'dir/file.bin' }, importCollection: 'incoming', name: 'file.bin',
    object: { objectId: OTHER, size: 5000, sha256: SHA }, chunkBytes: 4096, ticket: ticket(), createdAt: 1, updatedAt: 2,
  }
}

function permit(): NetworkPermit {
  return {
    permitId: ID, actorId: OTHER, audience: ID, executorId: ID,
    action: 'file.export', resourceDigest: 'AAAA', pathAdmissionIds: [], revision: 1, expiresAt: 10, signature: 'c2ln',
  }
}

describe('names and paths', () => {
  it('rebuild a collection name and refuse every other shape', () => {
    expect(Wire.parseCollection('exports-2026.v2', 'c')).toBe('exports-2026.v2')
    for (const bad of ['', 'a'.repeat(129), '_x', 'x y', 7, null]) {
      expect(refuse(() => Wire.parseCollection(bad, 'collection'))).toEqual({ reason: 'INVALID_COMMAND', detail: 'collection must be 1 to 128 characters starting with a letter or digit' })
    }
  })

  it('rebuild one destination file name and refuse a separator, a path segment, a control character, the sidecar suffix, and a name past the filesystem bound', () => {
    expect(Wire.parseName('report.tar.gz', 'name')).toBe('report.tar.gz')
    expect(Wire.parseName('.hidden', 'name')).toBe('.hidden')
    expect(Wire.parseName('é'.repeat(127), 'name')).toHaveLength(127)
    for (const bad of [7, null, '', 'é'.repeat(128)]) {
      expect(refuse(() => Wire.parseName(bad, 'name')).detail).toBe('name must be 1 to 255 bytes')
    }
    for (const bad of ['a/b', 'a\\b', '.', '..', 'a\u0000b', 'x.dsh-transfer.json', 'a.dsh-transfer.json']) {
      expect(refuse(() => Wire.parseName(bad, 'name')).reason).toBe('INVALID_COMMAND')
    }
  })

  it('rebuild one path inside a collection and refuse an absolute path, a backslash, and a relative or empty segment', () => {
    expect(Wire.parsePath('a/b/c.bin', 'path')).toBe('a/b/c.bin')
    for (const bad of [3, '', 'x'.repeat(4097), 'a\u001fb', 'a\\b']) {
      expect(refuse(() => Wire.parsePath(bad, 'path')).detail).toBe('path must be 1 to 4096 characters without control characters or backslashes')
    }
    for (const bad of ['/abs', 'C:abs']) expect(refuse(() => Wire.parsePath(bad, 'path')).detail).toBe('path must be relative to the collection root')
    for (const bad of ['a//b', 'a/./b', 'a/../b']) {
      expect(refuse(() => Wire.parsePath(bad, 'path')).detail).toBe('path must not carry an empty, current, or parent segment')
    }
  })

  it('rebuild an export reference, an object version, and a request from validated fields only', () => {
    const ref = { collection: 'exports', path: 'a.bin' }
    expect(Wire.parseExportRef(ref, 'exportRef')).toEqual(ref)
    expect(refuse(() => Wire.parseExportRef({ ...ref, extra: 1 }, 'exportRef')).detail).toBe('exportRef must carry exactly collection, path')
    expect(refuse(() => Wire.parseExportRef({ collection: 'exports', path: 5 }, 'exportRef')).detail).toBe('exportRef.path must be 1 to 4096 characters without control characters or backslashes')
    expect(refuse(() => Wire.parseExportRef([], 'exportRef')).detail).toBe('exportRef must be an object')
    const object = { objectId: ID, size: 0, sha256: SHA }
    expect(Wire.parseObject(object, 'object')).toEqual(object)
    expect(refuse(() => Wire.parseObject({ ...object, size: -1 }, 'object')).detail).toBe('object.size must be a safe integer of at least 0')
    expect(refuse(() => Wire.parseObject({ ...object, objectId: 'nope' }, 'object')).detail).toBe('object.objectId must be a lowercase UUID')
    expect(refuse(() => Wire.parseObject({ ...object, sha256: 'short' }, 'object')).detail).toBe('object.sha256 must be an unpadded base64url SHA-256')
    const request = { sourceId: OTHER, exportRef: ref, destId: ID, importCollection: 'incoming', name: 'a.bin' }
    expect(Wire.parseRequest(request)).toEqual(request)
    expect(refuse(() => Wire.parseRequest({ ...request, sourceId: 'x' })).detail).toBe('request.sourceId must be a lowercase UUID')
    expect(refuse(() => Wire.parseRequest({ ...request, name: 'a/b' })).reason).toBe('INVALID_COMMAND')
    expect(refuse(() => Wire.parseRequest({ ...request, extra: true })).detail).toBe('request must carry exactly sourceId, exportRef, destId, importCollection, name')
    expect(refuse(() => Wire.parseRequest('x')).detail).toBe('request must be an object')
  })
})

describe('the ticket', () => {
  it('rebuilds from validated fields and refuses a missing, an unknown, or a malformed field', () => {
    expect(Wire.parseTicket(ticket())).toEqual(ticket())
    const { revision: _revision, ...missing } = ticket()
    expect(refuse(() => Wire.parseTicket(missing)).detail).toBe('ticket must carry exactly transferId, coordinatorId, coordinatorKey, sourceId, sourceKey, destId, destKey, object, chunkBytes, exportRef, importCollection, name, pathAdmissionIds, revision, expiresAt, signature')
    expect(refuse(() => Wire.parseTicket({ ...ticket(), extra: 1 })).reason).toBe('INVALID_COMMAND')
    expect(refuse(() => Wire.parseTicket({ ...ticket(), coordinatorKey: 'not base64!' })).detail).toBe('ticket.coordinatorKey must be 1 to 512 base64url characters')
    expect(refuse(() => Wire.parseTicket({ ...ticket(), revision: -1 })).detail).toBe('ticket.revision must be a safe integer of at least 0')
    expect(refuse(() => Wire.parseTicket({ ...ticket(), expiresAt: 0 })).detail).toBe('ticket.expiresAt must be a safe integer of at least 1')
    expect(refuse(() => Wire.parseTicket({ ...ticket(), pathAdmissionIds: { source: 'x', dest: [] } })).detail).toBe('ticket.pathAdmissionIds.source must be an array of at most 1024 items')
    expect(refuse(() => Wire.parseTicket({ ...ticket(), pathAdmissionIds: { source: ['x'], dest: [] } })).detail).toBe('ticket.pathAdmissionIds.source[0] must be a lowercase UUID')
    expect(refuse(() => Wire.parseTicket({ ...ticket(), pathAdmissionIds: { source: [] } })).detail).toBe('ticket.pathAdmissionIds must carry exactly source, dest')
  })

  it('bounds the chunk grid', () => {
    expect(Wire.chunkBytesOf(1, 'grid')).toBe(1)
    expect(Wire.chunkBytesOf(Wire.CHUNK_BYTES_MAX, 'grid')).toBe(Wire.CHUNK_BYTES_MAX)
    expect(refuse(() => Wire.chunkBytesOf(0, 'grid')).detail).toBe('grid must be a safe integer of at least 1')
    expect(refuse(() => Wire.chunkBytesOf(Wire.CHUNK_BYTES_MAX + 1, 'grid')).detail).toBe('grid must be at most 4194304')
  })

  it('digests every field but the signature under a domain label, so a verified ticket changes with any bound field', async () => {
    const identity = key()
    const { signature: _signature, ...body } = ticket()
    const signed = { ...body, signature: await identity.sign(Wire.ticketMessage(body)) }
    expect(verifyPeerSignature(identity.publicKey, Wire.ticketMessage(signed), signed.signature)).toBe(true)
    expect(Wire.ticketMessage(signed)).toBe(`harniverse-network-transfer-ticket/1:${Wire.ticketDigest(signed)}`)
    expect(Wire.ticketDigest({ ...signed, revision: 8 })).not.toBe(Wire.ticketDigest(signed))
    expect(Wire.ticketDigest(signed)).toBe(Wire.ticketDigest(body))
  })

  it('carries the ticket digest, the offset, the timestamp, and the nonce under a request domain label', async () => {
    const identity = key()
    const digest = Wire.ticketDigest(ticket())
    const proof = await Wire.requestProof(digest, 4096, 5, message => identity.sign(message))
    expect(proof.timestamp).toBe(5)
    expect(verifyPeerSignature(identity.publicKey, Wire.requestMessage(digest, 4096, 5, proof.nonce), proof.signature)).toBe(true)
    expect(Wire.requestMessage('abc', 0, 1, 'n')).toBe('harniverse-network-transfer-request/1:abc:0:1:n')
    expect(Wire.parseProof(proof)).toEqual(proof)
    expect(refuse(() => Wire.parseProof({ ...proof, extra: 1 })).reason).toBe('INVALID_COMMAND')
    expect(refuse(() => Wire.parseProof({ ...proof, nonce: '' })).detail).toBe('proof.nonce must be 1 to 128 base64url characters')
    expect(refuse(() => Wire.parseProof({ ...proof, nonce: 'x'.repeat(129) })).detail).toBe('proof.nonce must be 1 to 128 base64url characters')
    expect(refuse(() => Wire.parseProof({ ...proof, nonce: 'not allowed' })).detail).toBe('proof.nonce must be 1 to 128 base64url characters')
    expect(refuse(() => Wire.parseProof({ ...proof, timestamp: -1 })).detail).toBe('proof.timestamp must be a safe integer of at least 0')
    expect(refuse(() => Wire.parseProof({ ...proof, signature: '' })).detail).toBe('proof.signature must be 1 to 512 base64url characters')
  })

  it('round-trips one header value and refuses a missing, repeated, oversized, or non-JSON header', () => {
    expect(Wire.decodeHeader(Wire.encodeHeader({ a: 1 }), 'x-test')).toEqual({ a: 1 })
    for (const bad of [undefined, '', 'x'.repeat(16_385), 'not base64!']) {
      expect(refuse(() => Wire.decodeHeader(bad, 'x-test')).detail).toBe('x-test must be one base64url header of at most 16384 characters')
    }
    expect(refuse(() => Wire.decodeHeader(['a', 'b'], 'x-test')).detail).toBe('x-test must be one base64url header of at most 16384 characters')
    expect(refuse(() => Wire.decodeHeader('aGVsbG8', 'x-test')).detail).toBe('x-test is not JSON')
  })
})

describe('receipts, records, and manifests', () => {
  it('rebuilds a receipt and keeps its terminal fact and its pause consistent with its state', () => {
    expect(Wire.parseReceipt(receipt())).toEqual(receipt())
    const paused: TransferReceipt = { ...receipt(), state: 'authorized', paused: { reason: 'ticket-expired', at: 4, detail: 'expired' } }
    expect(Wire.parseReceipt(paused)).toEqual(paused)
    const cancelled: TransferReceipt = { ...receipt(), state: 'cancelled', terminal: { reason: 'withdrawn', at: 4 } }
    expect(Wire.parseReceipt(cancelled)).toEqual(cancelled)
    for (const reason of ['digest-mismatch', 'source-changed', 'dest-exists', 'no-space', 'staging-expired', 'permit-refused', 'copy-failed']) {
      expect(Wire.parseReceipt({ ...receipt(), state: 'failed', terminal: { reason, at: 4 } })).toMatchObject({ terminal: { reason } })
    }
    const mismatch = 'receipt.terminal must name who ended a cancelled transfer, or what failed a failed one'
    expect(refuse(() => Wire.parseReceipt({ ...receipt(), state: 'cancelled', terminal: { reason: 'copy-failed', at: 4 } })).detail).toBe(mismatch)
    expect(refuse(() => Wire.parseReceipt({ ...receipt(), state: 'failed', terminal: { reason: 'withdrawn', at: 4 } })).reason).toBe('INVALID_COMMAND')
    expect(refuse(() => Wire.parseReceipt({ ...receipt(), terminal: { reason: 'cancelled', at: 4 } })).detail).toBe(mismatch)
    expect(refuse(() => Wire.parseReceipt({ ...receipt(), state: 'failed' })).detail).toBe('receipt carries a terminal fact exactly in a cancelled or failed state')
    expect(refuse(() => Wire.parseReceipt({ ...receipt(), state: 'copying', paused: { reason: 'ticket-expired', at: 4 } })).detail).toBe('receipt carries a pause only in the authorized state')
    expect(refuse(() => Wire.parseReceipt({ ...receipt(), size: 4 })).detail).toBe('receipt must repeat the size and the digest of its object')
    expect(refuse(() => Wire.parseReceipt({ ...receipt(), state: 'paused' })).detail).toBe('receipt.state must be one of authorized, copying, committed, cancelled, failed')
    expect(refuse(() => Wire.parseReceipt({ ...receipt(), state: 'cancelled', terminal: { reason: 'cancelled', at: 4, detail: 7 } })).detail).toBe('receipt.terminal.detail must be a string')
    expect(refuse(() => Wire.parseReceipt({ ...receipt(), state: 'cancelled', terminal: { reason: 'cancelled' } })).detail).toBe('receipt.terminal must carry exactly reason, at, detail')
    expect(refuse(() => Wire.parseReceipt({ ...receipt(), paused: { reason: 'later', at: 4 } })).detail).toBe('receipt.paused.reason must be one of ticket-expired, authority-unavailable, source-unavailable')
    expect(refuse(() => Wire.parseReceipt({ ...receipt(), state: 'authorized', at: -1 })).detail).toBe('receipt.at must be a safe integer of at least 0')
  })

  it('rebuilds a record with its ticket and its receipt agreeing with it', () => {
    expect(Wire.parseRecord(record())).toEqual(record())
    const { ticket: _ticket, ...unsold } = record()
    expect(refuse(() => Wire.parseRecord(unsold)).detail).toBe('transfer record must carry exactly transferId, state, coordinatorId, sourceId, destId, exportRef, importCollection, name, object, chunkBytes, ticket, createdAt, updatedAt, receipt, paused')
    expect(refuse(() => Wire.parseRecord({ ...record(), sourceId: ID })).detail).toBe('transfer record does not match its ticket')
    expect(refuse(() => Wire.parseRecord({ ...record(), state: 'committed' })).detail).toBe('transfer record carries a receipt exactly in a terminal state')
    const done: TransferRecord = { ...record(), state: 'failed', receipt: { ...receipt(), state: 'failed', terminal: { reason: 'no-space', at: 3 } } }
    expect(Wire.parseRecord(done)).toEqual(done)
    expect(refuse(() => Wire.parseRecord({ ...done, state: 'cancelled' })).detail).toBe('transfer record does not match its receipt')
    expect(refuse(() => Wire.parseRecord({ ...record(), state: 'copying', paused: { reason: 'ticket-expired', at: 4 } })).detail).toBe('transfer record is not paused while copying')
    expect(refuse(() => Wire.parseRecord({ ...record(), updatedAt: 'x' })).detail).toBe('transfer record updatedAt must be a safe integer of at least 0')
    expect(refuse(() => Wire.parseRecord([])).detail).toBe('transfer record must be an object')
  })

  it('rebuilds the status one end answered and keeps its terminal fact with its record', () => {
    const live = { state: 'authorized', receivedBytes: 0, transfer: record() }
    expect(Wire.parseStatus(live)).toEqual(live)
    const done: TransferRecord = { ...record(), state: 'cancelled', receipt: { ...receipt(), state: 'cancelled', terminal: { reason: 'cancelled', at: 3 } } }
    const ended = { state: 'cancelled', receivedBytes: 0, transfer: done, terminal: { reason: 'cancelled', at: 3 } }
    expect(Wire.parseStatus(ended)).toEqual(ended)
    expect(refuse(() => Wire.parseStatus({ ...live, state: 'copying' })).detail).toBe('status does not match its transfer')
    expect(refuse(() => Wire.parseStatus({ ...ended, transfer: record() })).detail).toBe('status does not match its transfer')
    expect(refuse(() => Wire.parseStatus({ ...ended, terminal: { reason: 'withdrawn', at: 3 } })).detail).toBe('status carries a terminal fact its record does not')
    expect(refuse(() => Wire.parseStatus({ ...live, receivedBytes: -1 })).detail).toBe('status.receivedBytes must be a safe integer of at least 0')
  })

  it('rebuilds a manifest and tells whether it continues one object on one grid', () => {
    const manifest = { transferId: ID, nextOffset: 8192, chunkDigests: [SHA, SHA], receivedBytes: 8192 }
    expect(Wire.parseManifest(manifest)).toEqual(manifest)
    expect(refuse(() => Wire.parseManifest({ ...manifest, chunkDigests: 'x' })).detail).toBe('manifest chunkDigests must be an array of at most 1048576 items')
    expect(refuse(() => Wire.parseManifest({ ...manifest, chunkDigests: ['x'] })).detail).toBe('manifest chunkDigests[0] must be an unpadded base64url SHA-256')
    expect(refuse(() => Wire.parseManifest({ ...manifest, receivedBytes: 1.5 })).detail).toBe('manifest receivedBytes must be a safe integer of at least 0')
    const parsed = Wire.parseManifest(manifest)
    expect(Wire.manifestContinues(parsed, 4096, 10_000)).toBe(true)
    expect(Wire.manifestContinues({ ...parsed, nextOffset: 4100 }, 4096, 10_000)).toBe(false)
    expect(Wire.manifestContinues({ ...parsed, nextOffset: 12_288, chunkDigests: [SHA, SHA] }, 4096, 10_000)).toBe(false)
    expect(Wire.manifestContinues({ ...parsed, receivedBytes: 4096 }, 4096, 10_000)).toBe(false)
    expect(Wire.manifestContinues({ ...parsed, chunkDigests: [SHA] }, 4096, 10_000)).toBe(false)
    const last = { ...parsed, nextOffset: 10_000, chunkDigests: [SHA, SHA, SHA], receivedBytes: 10_000 }
    expect(Wire.manifestContinues(last, 4096, 10_000)).toBe(true)
    expect(Wire.manifestContinues({ ...last, nextOffset: 9000, receivedBytes: 9000 }, 4096, 10_000)).toBe(false)
    const empty = { transferId: ID, nextOffset: 0, chunkDigests: [], receivedBytes: 0 }
    expect(Wire.parseManifest(empty)).toEqual(empty)
  })
})

describe('Remote parameters, answers, and refusals', () => {
  it('rebuilds the parameters of every Remote and the answer of a preparation', () => {
    const prepare = { token: permit(), transferId: ID, exportRef: { collection: 'exports', path: 'a.bin' } }
    expect(Wire.parsePrepareParams(prepare)).toEqual(prepare)
    expect(refuse(() => Wire.parsePrepareParams({ ...prepare, exportRef: { collection: 'exports', path: '/abs' } })).reason).toBe('INVALID_COMMAND')
    expect(Wire.parseReserveParams({ token: 1, transferId: ID, object: OBJECT, importCollection: 'incoming', name: 'a.bin' })).toEqual({ token: 1, transferId: ID, object: OBJECT, importCollection: 'incoming', name: 'a.bin' })
    expect(refuse(() => Wire.parseReserveParams({ token: 1, transferId: ID, object: { ...OBJECT, size: -2 }, importCollection: 'incoming', name: 'a.bin' })).reason).toBe('INVALID_COMMAND')
    expect(Wire.parseAuthorizeParams({ ticket: 1 })).toEqual({ ticket: 1 })
    expect(refuse(() => Wire.parseAuthorizeParams({})).detail).toBe('authorize must carry exactly ticket')
    expect(Wire.parseSettleParams({ ticket: 1, receipt: 2 })).toEqual({ ticket: 1, receipt: 2 })
    expect(refuse(() => Wire.parseSettleParams({ ticket: 1 })).detail).toBe('settle must carry exactly ticket, receipt')
    const prepared = { object: OBJECT, chunkBytes: 4096 }
    expect(Wire.parsePrepared(prepared)).toEqual(prepared)
    expect(refuse(() => Wire.parsePrepared({ ...prepared, chunkBytes: Wire.CHUNK_BYTES_MAX + 1 })).detail).toBe('prepare answer chunkBytes must be at most 4194304')
    expect(refuse(() => Wire.parsePrepared({ object: OBJECT })).detail).toBe('prepare answer must carry exactly object, chunkBytes')
  })

  it('names the actor a permit claims, and refuses a missing token and a token that is no permit', () => {
    expect(Wire.claimedActor(permit(), 'prepare')).toBe(OTHER)
    expect(refuse(() => Wire.claimedActor(undefined, 'prepare')).detail).toBe('prepare must carry a token')
    expect(refuse(() => Wire.claimedActor({ permitId: ID }, 'reserve')).detail).toBe('reserve token is not a permit')
  })

  it('rebuilds a typed refusal of the chunk route and treats any other body as a route that could not be reached', () => {
    expect(Wire.parseRefusal({ reason: 'SOURCE_CHANGED', detail: 'moved' })).toEqual({ reason: 'SOURCE_CHANGED', detail: 'moved' })
    for (const bad of [{ reason: 'SOMETHING_ELSE', detail: 'x' }, { reason: 'DENIED' }, 'nope', null]) {
      expect(refuse(() => Wire.parseRefusal(bad)).reason).toBe('DIRECT_PATH_UNAVAILABLE')
    }
  })
})

describe('outcomes, keys, resources, and targets', () => {
  it('classifies every closed reason into a pause or a terminal fact', () => {
    const pause = (reason: NetworkErrorReason, stale: 'ticket-expired' | 'authority-unavailable' = 'ticket-expired'): string => {
      const outcome = Wire.outcomeOf(reason, 'detail', 5, stale)
      return outcome.kind === 'pause' ? outcome.pause.reason : 'failed'
    }
    const fail = (reason: NetworkErrorReason): string => {
      const outcome = Wire.outcomeOf(reason, 'detail', 5, 'ticket-expired')
      return outcome.kind === 'fail' ? outcome.terminal.reason : 'paused'
    }
    expect(pause('AUTHORITY_UNAVAILABLE')).toBe('authority-unavailable')
    expect(pause('OUTCOME_UNKNOWN')).toBe('authority-unavailable')
    expect(pause('DIRECT_PATH_UNAVAILABLE')).toBe('source-unavailable')
    expect(pause('EXPIRED')).toBe('ticket-expired')
    expect(pause('EXPIRED', 'authority-unavailable')).toBe('authority-unavailable')
    expect(fail('SOURCE_CHANGED')).toBe('source-changed')
    expect(fail('DEST_EXISTS')).toBe('dest-exists')
    expect(fail('NO_SPACE')).toBe('no-space')
    expect(fail('DENIED')).toBe('permit-refused')
    expect(fail('INVALID_PROOF')).toBe('permit-refused')
    expect(fail('APPROVAL_REQUIRED')).toBe('permit-refused')
    expect(fail('NOT_FOUND')).toBe('copy-failed')
    expect(Wire.outcomeOf('DENIED', 'why', 9, 'ticket-expired')).toEqual({ kind: 'fail', terminal: { reason: 'permit-refused', at: 9, detail: 'why' } })
    expect(Wire.outcomeOf('EXPIRED', 'why', 9, 'ticket-expired')).toEqual({ kind: 'pause', pause: { reason: 'ticket-expired', at: 9, detail: 'why' } })
  })

  it('tells a terminal state and spells the paths, the resources, and the targets both ends expect', () => {
    expect(['authorized', 'copying', 'committed', 'cancelled', 'failed'].map(state => Wire.isTerminal(state as TransferState))).toEqual([false, false, true, true, true])
    expect(Wire.samePath([ID], [ID])).toBe(true)
    expect(Wire.samePath([ID], [])).toBe(false)
    expect(Wire.samePath([ID], [OTHER])).toBe(false)
    const id = ID
    const object = { objectId: OTHER, size: 5, sha256: SHA }
    expect(Wire.chunkPath(id, 4096)).toBe('/network/transfer/11111111-2222-4333-8444-555555555555/chunk?offset=4096')
    expect(Wire.stagingDir('/home', id)).toBe('/home/11111111-2222-4333-8444-555555555555')
    expect(Wire.sidecarPath('/c/a.bin')).toBe('/c/a.bin.dsh-transfer.json')
    const resources = [
      Wire.prepareResource(id, { collection: 'exports', path: 'a.bin' }),
      Wire.reserveResource(id, object, 'incoming', 'a.bin'),
      Wire.exportResource(id, object, 4096),
      Wire.commitResource(id, object, 'incoming', 'a.bin'),
    ]
    expect(resources.map(resource => (resource as { step: string }).step)).toEqual(['prepare', 'reserve', 'chunk', 'commit'])
    expect(resources.map(resourceDigestOf)).toHaveLength(4)
    expect(new Set(resources.map(resourceDigestOf)).size).toBe(4)
    expect(Wire.transferTargets(OTHER, ID)).toEqual([{ kind: 'node', id: OTHER }, { kind: 'node', id: ID }])
    expect(Wire.transferTargets(ID, ID)).toEqual([{ kind: 'node', id: ID }])
  })
})
