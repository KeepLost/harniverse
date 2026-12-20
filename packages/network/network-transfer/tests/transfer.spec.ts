/**
 * The transfer between the root (coordinator and source) and one admitted child (destination) over the authority's real
 * link: what the coordinator refuses, what the source's chunk route refuses, what the destination refuses, and how the
 * two ends settle.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { NetworkError, signMessage, type NetworkAdmissionId, type NetworkErrorReason, type NetworkNodeId } from '@deepseek-ai/dsh-network-governance'
import { readIdentityKey, type IdentityKey } from '@deepseek-ai/dsh-peer-protocol'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { admit, boot, cleanup, commit, grantRule, handlesOn, node, NOW, rooted, stored, temporary, ungranted, withdraw, type Identity } from './harness.ts'
import { escape, pair, type Pair } from './support/pair.ts'
import { seamed, SeamedTransfer } from './support/service.ts'
import { settled, through, Transport } from './support/transport.ts'
import { encodeHeader, exportResource, PERMIT_HEADER, prepareResource, PROOF_HEADER, requestProof, reserveResource, TICKET_HEADER, ticketDigest, ticketMessage, transferTargets } from '../src/wire.ts'
import type { TransferObject, TransferReceipt, TransferRecord, TransferRefusal, TransferRequestInput, TransferTicket } from '../src/types.ts'

/** One fresh P-256 identity key, in the shape the shared protocol signs with. */
async function key(): Promise<IdentityKey> {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: async message => signMessage(privateKey.export({ type: 'pkcs8', format: 'pem' }), message),
  }
}

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** One value standing in for every branded id kind a transfer carries. */
type AnyId = NetworkNodeId & TransferRecord['transferId'] & TransferObject['objectId'] & NetworkAdmissionId

const A = '11111111-2222-4333-8444-555555555555' as AnyId
const B = '99999999-8888-4777-8666-555555555555' as AnyId
const UNKNOWN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' as AnyId

interface Refusal {
  readonly reason: string
  readonly detail: string
}

/** One typed refusal, as a service method or a Remote raises it; throws naming anything else. */
async function refusal(body: () => Promise<unknown>): Promise<Refusal> {
  try {
    await body()
  } catch (error) {
    if (error instanceof NetworkError) return { reason: error.reason, detail: error.detail }
    const failure = remoteErrorOf(error)
    if (failure !== undefined) {
      const reason = (failure.details as { reason: NetworkErrorReason }).reason
      return { reason, detail: /^network: [A-Z_]+ \((.*)\)$/u.exec(failure.message)?.[1] ?? failure.message }
    }
    throw error
  }
  throw new Error('expected a refusal')
}

/** A request for `a.bin` from one node to another. */
function requestBetween(
  sourceId: NetworkNodeId, destId: NetworkNodeId, overrides: Partial<TransferRequestInput> = {},
): TransferRequestInput {
  return { sourceId, exportRef: { collection: 'exports', path: 'a.bin' }, destId, importCollection: 'incoming', name: 'a.bin', ...overrides }
}

/** One chunk request crafted against the source's real route. */
interface Craft {
  readonly offset: number
  readonly ticket?: unknown
  readonly proof?: unknown
  readonly permit?: unknown
  readonly timestamp?: number
}

/** Send one chunk request to the root's route with a proof the child's key signs and a permit the child asks the root for. */
interface Crafted {
  readonly status: number
  readonly body: Buffer
  readonly digest: string | null
  readonly refusal: TransferRefusal | undefined
}

async function craft(p: Pair, record: TransferRecord, options: Craft): Promise<Crafted> {
  const ticket = options.ticket === undefined ? record.ticket : options.ticket
  const offset = options.offset
  const key = await readIdentityKey(p.d.home) as IdentityKey
  const stamped = options.timestamp ?? Date.now()
  const fresh = await requestProof(ticketDigest(record.ticket), offset, stamped, message => key.sign(message))
  const proof = options.proof === null ? null : options.proof ?? fresh
  let permit = options.permit ?? null
  if (permit === null && options.permit === undefined) {
    const issued = await p.d.ctx.networkAuthority.authorize({
      actorId: p.who.nodeId, action: 'file.export', targets: transferTargets(p.rig.rootId, p.who.nodeId),
      resource: exportResource(record.transferId, record.object, offset), approvals: [],
    }, { executorId: p.rig.rootId })
    if (issued.kind === 'rejected') throw new Error(issued.rejection.detail)
    permit = issued.permit
  }
  const headers: Record<string, string> = {}
  if (ticket !== null) headers[TICKET_HEADER] = encodeHeader(ticket)
  if (proof !== null) headers[PROOF_HEADER] = encodeHeader(proof)
  if (permit !== null) headers[PERMIT_HEADER] = encodeHeader(permit)
  // A crafted request comes from outside every link, straight at the source's listener.
  const response = await p.wire.direct(`${p.rig.origin}/network/transfer/${record.transferId}/chunk?offset=${String(offset)}`, { headers })
  const body = Buffer.from(await response.arrayBuffer())
  const typed = response.status === 200 ? undefined : JSON.parse(body.toString('utf8')) as TransferRefusal
  return { status: response.status, body, digest: response.headers.get('x-dsh-network-sha256'), refusal: typed }
}

/** Keep every business call to the root from landing, so the child's own copy never reaches the source's route. */
function quiesce(p: Pair): void {
  p.wire.offline.add(p.rig.rootId)
}

describe('the coordinator', () => {
  it('hands a ticket to both ends and resolves once the child authorized it; the child then commits and every home sees one receipt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('dir/a.bin', randomBytes(10_000))
    const record = await p.request('a.bin', 'dir/a.bin')
    expect(record.state).toBe('authorized')
    // The ticket names the revision the root holds when it signs: the birth, the rule, and the address the child registered.
    expect(record.ticket).toMatchObject({
      coordinatorId: p.rig.rootId, sourceId: p.rig.rootId, destId: p.who.nodeId, chunkBytes: 4096, expiresAt: NOW + 600_000,
      revision: (await p.rig.status()).revision,
    })
    expect(record.object?.size).toBe(10_000)
    expect(p.wire.invocations.map(call => [call.instanceId, call.method])).toEqual([[p.who.nodeId, 'networkTransfer/reserve'], [p.who.nodeId, 'networkTransfer/authorize']])
    const receipt = await p.d.ctx.networkTransfer.run(record.ticket)
    expect(receipt).toMatchObject({ state: 'committed', size: 10_000, sha256: record.object?.sha256, at: NOW })
    expect((await readFile(join(p.dst, 'a.bin'))).length).toBe(10_000)
    expect(await readFile(join(p.dst, 'a.bin.dsh-transfer.json'), 'utf8')).toBe(`${JSON.stringify({ transferId: record.transferId })}\n`)
    for (const ctx of p.peers()) {
      const status = await ctx.networkTransfer.status(record.transferId)
      expect(status.state).toBe('committed')
      expect(status.receivedBytes).toBe(10_000)
      expect(status.terminal).toBeUndefined()
      expect(status.transfer.receipt).toEqual(receipt)
    }
    // The destination enrolled at the root once and the root at the child once: a link stays open for the process.
    expect(p.wire.enrollments.map(enrollment => `${enrollment.enroller}>${enrollment.instanceId}:${String(enrollment.status)}`).sort()).toEqual([
      `${p.rig.rootId}>${p.who.nodeId}:200`,
      `${p.who.nodeId}>${p.rig.rootId}:200`,
    ].sort())
    expect(p.wire.requests.map(request => request.path)).toEqual([
      `/network/transfer/${record.transferId}/chunk?offset=0`,
      `/network/transfer/${record.transferId}/chunk?offset=4096`,
      `/network/transfer/${record.transferId}/chunk?offset=8192`,
    ])
    expect(p.wire.invocations.map(call => [call.instanceId, call.method])).toEqual([
      [p.who.nodeId, 'networkTransfer/reserve'],
      [p.who.nodeId, 'networkTransfer/authorize'],
      [p.rig.rootId, 'networkTransfer/settle'],
      [p.rig.rootId, 'networkTransfer/settle'],
    ])
    expect(p.wire.requests.map(request => request.instanceId)).toEqual([p.rig.rootId, p.rig.rootId, p.rig.rootId])
    const headers = p.wire.requests[0]?.init?.headers ?? {}
    expect(Object.keys(headers).sort()).toEqual(['x-dsh-network-permit', 'x-dsh-network-proof', 'x-dsh-network-ticket'])
  })

  it('refuses a malformed request, one instance as both ends, an end it cannot see, two ends with no common root, and a request made elsewhere than at the nearest common ancestor', async () => {
    const p = await pair()
    await expect(p.request('a/b')).rejects.toMatchObject({ reason: 'INVALID_COMMAND' })
    await expect(p.request('a.bin', 'a.bin', { destId: p.rig.rootId })).rejects.toMatchObject({ reason: 'INVALID_COMMAND', detail: 'the source and the destination are one instance' })
    await expect(p.request('a.bin', 'a.bin', { sourceId: p.who.nodeId, destId: p.rig.rootId })).rejects.toMatchObject({
      reason: 'NOT_FOUND',
      detail: 'collection exports is not configured here',
    })
    await expect(p.request('a.bin', 'a.bin', { destId: B })).rejects.toMatchObject({ reason: 'NOT_FOUND', detail: 'both ends must be nodes this instance can see' })
    const doomed = await admit(p.rig)
    const ended = await p.rig.ctx.networkAuthority.command({ type: 'node.destroy', nodeId: doomed.child.nodeId, reason: 'retired' })
    expect(ended.ok).toBe(true)
    await expect(p.request('a.bin', 'a.bin', { destId: doomed.child.nodeId })).rejects.toMatchObject({ reason: 'NO_COMMON_AUTHORITY', detail: 'the two ends share no root' })
    await expect(p.d.ctx.networkTransfer.request(requestBetween(p.rig.rootId, p.who.nodeId))).rejects.toMatchObject({
      reason: 'DENIED',
      detail: `the nearest common ancestor of the two ends is ${p.rig.rootId}; the transfer is requested there`,
    })
    // The one call that left the root reached the child, whose own refusal came back with its reason.
    expect(p.wire.invocations.map(call => [call.instanceId, call.method])).toEqual([[p.who.nodeId, 'networkTransfer/prepare']])
  })

  it('answers a home with no network registered, and a status for an unknown or malformed id', async () => {
    const idle = await boot(await temporary())
    await expect(idle.networkTransfer.request(requestBetween(A, B))).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'no network is registered here' })
    await expect(idle.networkTransfer.status('not-an-id')).rejects.toMatchObject({ reason: 'INVALID_COMMAND' })
    await expect(idle.networkTransfer.status(UNKNOWN)).rejects.toMatchObject({ reason: 'NOT_FOUND', detail: `transfer ${UNKNOWN} is not recorded here` })
    await idle.networkTransfer.sweep()
  })

  it('refuses the first permit of a root that holds no rule, and a destination no registered address reaches', async () => {
    const src = await temporary()
    await writeFile(join(src, 'a.bin'), 'abc')
    const rig = await ungranted({ transfer: { collections: { exports: src } } })
    const child = await admit(rig)
    const request = (overrides: Partial<TransferRequestInput> = {}): Promise<TransferRecord> =>
      rig.ctx.networkTransfer.request(requestBetween(rig.rootId, child.child.nodeId, overrides))
    await expect(request()).rejects.toMatchObject({ reason: 'DENIED', detail: 'no rule allows this action' })
    await grantRule(rig.ctx, rig.rootId)
    await expect(request()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: `no registered address reaches ${child.child.nodeId}` })
    await expect(rig.ctx.networkTransfer.status(UNKNOWN)).rejects.toMatchObject({ reason: 'NOT_FOUND' })
  })

  it('refuses an export the source cannot pin: a missing file, a directory, a link out of the collection, and a collection it does not serve', async () => {
    const src = await temporary()
    const p = await pair({ root: { collections: { exports: src, other: src } } })
    await mkdir(join(src, 'dir'))
    await writeFile(join(src, 'a.bin'), 'abc')
    const hostname = join(await temporary(), 'hostname')
    await writeFile(hostname, 'host')
    await escape(src, 'escape', hostname)
    const cases: ReadonlyArray<[{ collection: string; path: string }, Refusal]> = [
      [{ collection: 'exports', path: 'missing.bin' }, { reason: 'NOT_FOUND', detail: `the root of collection ${src} holds no missing.bin` }],
      [{ collection: 'exports', path: 'dir' }, { reason: 'INVALID_COMMAND', detail: 'the export is not a regular file' }],
      [{ collection: 'exports', path: 'escape' }, { reason: 'DENIED', detail: 'the export resolves outside its collection' }],
      [{ collection: 'elsewhere', path: 'a.bin' }, { reason: 'NOT_FOUND', detail: 'collection elsewhere is not configured here' }],
    ]
    for (const [exportRef, expected] of cases) {
      expect(await refusal(() => p.request('a.bin', 'a.bin', { exportRef }))).toEqual(expected)
    }
    expect(p.wire.invocations).toEqual([])
  })

  it('re-issues a ticket only as the coordinator of a live transfer, and hands the fresh ticket to both ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair()
    await p.write('a.bin', randomBytes(5000))
    // The source's route cannot be reached, so the copy waits under whichever ticket stands instead of finishing.
    p.wire.respond = async () => {
      throw new Error('connection reset')
    }
    const record = await p.request()
    expect(await refusal(() => p.d.ctx.networkTransfer.reauthorize(record.transferId))).toEqual({ reason: 'DENIED', detail: 'only the coordinator re-issues a ticket' })
    expect(await refusal(() => p.rig.ctx.networkTransfer.reauthorize(UNKNOWN))).toEqual({ reason: 'NOT_FOUND', detail: `transfer ${UNKNOWN} is not recorded here` })
    vi.setSystemTime(NOW + 1000)
    const reissued = await p.rig.ctx.networkTransfer.reauthorize(record.transferId)
    // The copy had begun at the destination before its first chunk failed, so the root mirrors whichever state it reached.
    expect(['authorized', 'copying']).toContain(reissued.state)
    expect(reissued.ticket?.expiresAt).toBe(NOW + 601_000)
    expect(ticketDigest(reissued.ticket)).not.toBe(ticketDigest(record.ticket))
    expect((await p.d.ctx.networkTransfer.status(record.transferId)).transfer.ticket).toEqual(reissued.ticket)
    expect(await p.d.ctx.networkTransfer.run(reissued.ticket)).toMatchObject({ state: 'authorized', paused: { reason: 'source-unavailable' } })
    p.wire.respond = through
    expect(await p.d.ctx.networkTransfer.run(reissued.ticket)).toMatchObject({ state: 'committed', at: NOW + 1000 })
    expect(await p.rig.ctx.networkTransfer.reauthorize(record.transferId)).toMatchObject({ state: 'committed' })
  })
})

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('base64url')

/** Another admitted child of the pair's root, bound like the destination but party to no transfer. */
async function outsider(p: Pair): Promise<{ ctx: Context; child: Identity }> {
  const admitted = await admit(p.rig)
  await grantRule(p.rig.ctx, admitted.child.nodeId)
  const home = await node(p.rig, admitted.child, admitted.decision)
  await home.ctx.networkAuthority.sync()
  return { ctx: home.ctx, child: admitted.child }
}

describe('the source', () => {
  it('serves a chunk only under the recorded ticket, a fresh proof of the destination, an offset on the grid, and a permit for exactly that chunk', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    const bytes = randomBytes(5000)
    await p.write('a.bin', bytes)
    quiesce(p)
    const record = await p.request()
    const first = bytes.subarray(0, 4096)
    expect(await craft(p, record, { offset: 0 })).toEqual({ status: 200, body: Buffer.from(first), digest: sha(first), refusal: undefined })
    expect((await p.rig.ctx.networkTransfer.status(record.transferId)).state).toBe('copying')
    const last = bytes.subarray(4096)
    expect(await craft(p, record, { offset: 4096 })).toMatchObject({ status: 200, body: Buffer.from(last), digest: sha(last) })
    expect(await craft(p, record, { offset: 100 })).toMatchObject({
      status: 416, refusal: { reason: 'INVALID_COMMAND', detail: 'offset 100 is off the 4096-byte grid or past the end of the object' },
    })
    expect(await craft(p, record, { offset: 5000 })).toMatchObject({ status: 416 })
    const header = 'must be one base64url header of at most 16384 characters'
    expect(await craft(p, record, { offset: 4096, permit: null })).toMatchObject({ status: 403, refusal: { reason: 'INVALID_PROOF', detail: `x-dsh-network-permit ${header}` } })
    expect(await craft(p, record, { offset: 0, ticket: null })).toMatchObject({ status: 403, refusal: { reason: 'INVALID_PROOF', detail: `x-dsh-network-ticket ${header}` } })
    expect(await craft(p, record, { offset: 0, proof: null })).toMatchObject({ status: 403, refusal: { reason: 'INVALID_PROOF', detail: `x-dsh-network-proof ${header}` } })
    const elsewhere = await p.d.ctx.networkAuthority.authorize({
      actorId: p.who.nodeId, action: 'file.export', targets: transferTargets(p.rig.rootId, p.who.nodeId),
      resource: exportResource(record.transferId, record.object, 0), approvals: [],
    }, { executorId: p.rig.rootId })
    if (elsewhere.kind === 'rejected') throw new Error(elsewhere.rejection.detail)
    expect(await craft(p, record, { offset: 4096, permit: elsewhere.permit })).toMatchObject({ status: 403, refusal: { reason: 'DENIED', detail: 'the token does not match this request' } })
    const stranger = await readIdentityKey(p.rig.home) as IdentityKey
    const stale = 'the proof is not a fresh signature of the destination over this request'
    const strangerProof = await requestProof(ticketDigest(record.ticket), 0, NOW, message => stranger.sign(message))
    expect(await craft(p, record, { offset: 0, proof: strangerProof })).toMatchObject({
      status: 403, refusal: { reason: 'INVALID_PROOF', detail: stale },
    })
    expect(await craft(p, record, { offset: 0, timestamp: NOW - 90_001 })).toMatchObject({ status: 403, refusal: { reason: 'INVALID_PROOF', detail: stale } })
    const foreign = 'the ticket is not the one this transfer was authorized with'
    const ticket = record.ticket
    expect(await craft(p, record, { offset: 0, ticket: { ...ticket, expiresAt: ticket.expiresAt + 1 } })).toMatchObject({ status: 403, refusal: { reason: 'INVALID_PROOF', detail: foreign } })
    const other = await p.request('b.bin', 'a.bin')
    expect(await craft(p, record, { offset: 0, ticket: other.ticket })).toMatchObject({ status: 403, refusal: { reason: 'INVALID_PROOF', detail: 'the ticket names another transfer than the path' } })
    vi.setSystemTime(NOW + 600_000)
    expect(await craft(p, record, { offset: 0 })).toMatchObject({ status: 403, refusal: { reason: 'EXPIRED', detail: 'the ticket has expired' } })
    vi.setSystemTime(NOW)
    await p.write('a.bin', Buffer.concat([bytes, Buffer.from('!')]))
    expect(await craft(p, record, { offset: 0 })).toMatchObject({ status: 403, refusal: { reason: 'SOURCE_CHANGED', detail: 'the export is no longer the version that was pinned' } })
    expect(await p.rig.ctx.networkTransfer.cancel(record.transferId)).toMatchObject({ state: 'cancelled' })
    expect(await craft(p, record, { offset: 0 })).toMatchObject({ status: 403, refusal: { reason: 'DENIED', detail: 'the transfer is cancelled' } })
    expect(p.wire.requests).toEqual([])
  })

  it('records no copying state for a chunk it served while a cancel landed at the source', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    quiesce(p)
    const record = await p.request()
    seamed(p.rig.ctx).onRead = async () => {
      await p.rig.ctx.networkTransfer.cancel(record.transferId)
    }
    expect(await craft(p, record, { offset: 0 })).toMatchObject({ status: 200 })
    expect(await p.rig.ctx.networkTransfer.status(record.transferId)).toMatchObject({ state: 'cancelled' })
  })

  it('prepares an export only for itself or one of its ancestors, under a permit for exactly that export', async () => {
    const p = await pair()
    await p.write('a.bin', 'abc')
    const transferId = brandString<TransferRecord['transferId']>(randomUUID())
    const exportRef = { collection: 'exports', path: 'a.bin' }
    const issued = await p.d.ctx.networkAuthority.authorize({
      actorId: p.who.nodeId, action: 'file.export', targets: transferTargets(p.rig.rootId, p.who.nodeId), resource: prepareResource(transferId, exportRef), approvals: [],
    }, { executorId: p.rig.rootId })
    if (issued.kind === 'rejected') throw new Error(issued.rejection.detail)
    expect(await refusal(() => p.rig.ctx.networkTransfer.prepare({ token: issued.permit, transferId, exportRef }))).toEqual({ reason: 'DENIED', detail: 'only this instance or one of its ancestors prepares an export here' })
    expect(await refusal(() => p.rig.ctx.networkTransfer.prepare({ token: { permitId: 'x' } as never, transferId, exportRef }))).toEqual({ reason: 'INVALID_PROOF', detail: 'prepare token is not a permit' })
    expect(await refusal(() => p.rig.ctx.networkTransfer.prepare({ token: issued.permit, transferId, exportRef: { collection: 'exports', path: '/abs' } }))).toMatchObject({ reason: 'INVALID_COMMAND' })
    expect(await refusal(() => p.rig.ctx.networkTransfer.prepare({ token: issued.permit } as never))).toMatchObject({ reason: 'INVALID_COMMAND' })
    const unsolvable = { collection: 'exports', path: `${'a'.repeat(300)}.bin` }
    const own = await p.rig.ctx.networkAuthority.authorize({ actorId: p.rig.rootId, action: 'file.export', targets: transferTargets(p.rig.rootId, p.rig.rootId), resource: prepareResource(transferId, unsolvable), approvals: [] }, { executorId: p.rig.rootId })
    if (own.kind === 'rejected') throw new Error(own.rejection.detail)
    // Windows answers a name Linux refuses for its length as a file that is simply not there.
    if (process.platform === 'win32') {
      expect(await refusal(() => p.rig.ctx.networkTransfer.prepare({ token: own.permit, transferId, exportRef: unsolvable }))).toMatchObject({ reason: 'NOT_FOUND' })
    } else {
      await expect(p.rig.ctx.networkTransfer.prepare({ token: own.permit, transferId, exportRef: unsolvable })).rejects.toMatchObject({ code: 'ENAMETOOLONG' })
    }
    expect(await refusal(() => p.rig.ctx.networkTransfer.authorizeOverLink({} as never))).toMatchObject({ reason: 'INVALID_COMMAND' })
    expect(await refusal(() => p.rig.ctx.networkTransfer.settle({ ticket: 1 } as never))).toMatchObject({ reason: 'INVALID_COMMAND' })
  })
})

describe('the destination end', () => {
  it('reserves a destination name early: another object there is DEST_EXISTS, a short free space is NO_SPACE, and an unserved collection is NOT_FOUND', async () => {
    const p = await pair()
    await p.write('a.bin', Buffer.from('the object'))
    await writeFile(join(p.dst, 'a.bin'), 'another object')
    expect(await refusal(() => p.request())).toEqual({ reason: 'DEST_EXISTS', detail: 'a.bin already holds another object' })
    expect(Object.keys((await stored(p.rig.home)).tables.transfers ?? {})).toEqual([])
    expect(Object.keys((await stored(p.d.home)).tables.transfers ?? {})).toEqual([])
    await rm(join(p.dst, 'a.bin'))
    seamed(p.d.ctx).free.set(p.dst, 9n)
    expect(await refusal(() => p.request())).toEqual({ reason: 'NO_SPACE', detail: `the filesystem holding ${p.dst} has fewer than 10 bytes free` })
    seamed(p.d.ctx).free.set(p.dst, 10n)
    const staging = join(p.d.home, 'network-transfer')
    seamed(p.d.ctx).free.set(staging, 0n)
    expect(await refusal(() => p.request())).toEqual({ reason: 'NO_SPACE', detail: `the filesystem holding ${staging} has fewer than 10 bytes free` })
    seamed(p.d.ctx).free.set(staging, undefined)
    expect(await refusal(() => p.request('a.bin', 'a.bin', { importCollection: 'elsewhere' }))).toEqual({ reason: 'NOT_FOUND', detail: 'collection elsewhere is not configured here' })
    const object = { objectId: A, size: 1, sha256: sha(Buffer.from('x')) }
    expect(await refusal(() => p.rig.ctx.networkTransfer.reserve({ token: 'x' as never, transferId: UNKNOWN, object, importCollection: 'incoming', name: 'a' }))).toEqual({ reason: 'INVALID_PROOF', detail: 'reserve token is not a permit' })
    expect(await refusal(() => p.rig.ctx.networkTransfer.reserve({ token: 'x' as never, transferId: UNKNOWN, object: { ...object, size: -1 }, importCollection: 'incoming', name: 'a' }))).toMatchObject({ reason: 'INVALID_COMMAND' })
    // A descendant of the destination is no ancestor: the authority binds its permit, the destination refuses it.
    const rule = await grantRule(p.rig.ctx, p.who.nodeId, ['child.create'])
    const grandchild = await admit(p.rig, p.who, { basis: rule })
    await grantRule(p.rig.ctx, grandchild.child.nodeId)
    const below = await node(p.rig, grandchild.child, grandchild.decision)
    await below.ctx.networkAuthority.sync()
    await p.d.ctx.networkAuthority.sync()
    const permit = await below.ctx.networkAuthority.authorize({
      actorId: grandchild.child.nodeId, action: 'file.import', targets: transferTargets(p.who.nodeId, grandchild.child.nodeId), resource: reserveResource(UNKNOWN, object, 'incoming', 'a'), approvals: [],
    }, { executorId: p.who.nodeId })
    if (permit.kind === 'rejected') throw new Error(permit.rejection.detail)
    expect(await refusal(() => p.d.ctx.networkTransfer.reserve({ token: permit.permit, transferId: UNKNOWN, object, importCollection: 'incoming', name: 'a' }))).toEqual({
      reason: 'DENIED', detail: 'only this instance or one of its ancestors reserves an import here',
    })
  })

  it('keeps an identical object that already stands at the destination name, and publishes the sidecar beside it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair()
    const bytes = randomBytes(5000)
    await p.write('a.bin', bytes)
    await writeFile(join(p.dst, 'a.bin'), bytes)
    const before = await stat(join(p.dst, 'a.bin'))
    const record = await p.request()
    expect((await p.d.ctx.networkTransfer.run(record.ticket)).state).toBe('committed')
    expect((await stat(join(p.dst, 'a.bin'))).ino).toBe(before.ino)
    expect(await readFile(join(p.dst, 'a.bin.dsh-transfer.json'), 'utf8')).toBe(`{"transferId":"${record.transferId}"}\n`)
    expect(await readdir(p.dst)).toEqual(['a.bin', 'a.bin.dsh-transfer.json'])
  })

  it('authorizes a transfer at an end only under its coordinator\'s unexpired ticket, on the admission path the ticket names', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair()
    await p.write('a.bin', 'abc')
    quiesce(p)
    const record = await p.request()
    const ticket = record.ticket
    const tampered = { ...ticket, expiresAt: ticket.expiresAt + 1 }
    expect(await refusal(() => p.d.ctx.networkTransfer.authorizeOverLink({ ticket: tampered }))).toEqual({
      reason: 'INVALID_PROOF', detail: 'the ticket is not the coordinator\'s signature',
    })
    const forgedKey = await key()
    const forged = { ...ticket, coordinatorId: B, coordinatorKey: forgedKey.publicKey }
    const signature = await forgedKey.sign(ticketMessage(forged))
    expect(await refusal(() => p.d.ctx.networkTransfer.authorizeOverLink({ ticket: { ...forged, signature } }))).toEqual({
      reason: 'DENIED', detail: 'the coordinator is not this instance or one of its ancestors',
    })
    const { ctx } = await outsider(p)
    expect(await refusal(() => ctx.networkTransfer.authorizeOverLink({ ticket }))).toEqual({ reason: 'DENIED', detail: 'this instance is not an end of the transfer' })
    expect(await refusal(() => ctx.networkTransfer.settle({ ticket, receipt: {} as never }))).toMatchObject({ reason: 'INVALID_COMMAND' })
    vi.setSystemTime(ticket.expiresAt)
    expect(await refusal(() => p.d.ctx.networkTransfer.authorizeOverLink({ ticket }))).toEqual({ reason: 'EXPIRED', detail: 'the ticket has expired' })
    vi.setSystemTime(NOW + 1000)
    const reissued = await p.rig.ctx.networkTransfer.reauthorize(record.transferId)
    // The copy the fresh ticket started pauses at once: no business call reaches the source for this test.
    expect(await p.d.ctx.networkTransfer.run(reissued.ticket)).toMatchObject({ state: 'authorized', paused: { reason: 'source-unavailable' } })
    expect(await refusal(() => p.d.ctx.networkTransfer.authorizeOverLink({ ticket }))).toEqual({ reason: 'EXPIRED', detail: 'the ticket is older than the one this transfer holds' })
    expect(await p.d.ctx.networkTransfer.authorizeOverLink({ ticket: reissued.ticket })).toMatchObject({ state: 'authorized' })
    expect(await p.d.ctx.networkTransfer.run(reissued.ticket)).toMatchObject({ state: 'authorized', paused: { reason: 'source-unavailable' } })
    const signed = async (body: Omit<TransferTicket, 'signature'>): Promise<TransferTicket> => ({
      ...body, signature: signMessage(p.rig.root.privateKeyPem, ticketMessage(body)),
    })
    const fresh = reissued.ticket
    expect(await refusal(async () => p.d.ctx.networkTransfer.authorizeOverLink({ ticket: await signed({ ...fresh, importCollection: 'elsewhere' }) }))).toEqual({ reason: 'NOT_FOUND', detail: 'collection elsewhere is not configured here' })
    expect(await refusal(async () => p.rig.ctx.networkTransfer.authorizeOverLink({ ticket: await signed({ ...fresh, exportRef: { collection: 'elsewhere', path: 'a.bin' } }) }))).toEqual({
      reason: 'NOT_FOUND', detail: 'collection elsewhere is not configured here',
    })
    await commit(p.rig, withdraw(fresh.pathAdmissionIds.dest[0] as NetworkAdmissionId))
    await p.d.ctx.networkAuthority.sync()
    expect(await refusal(() => p.d.ctx.networkTransfer.authorizeOverLink({ ticket: fresh }))).toEqual({ reason: 'DENIED', detail: 'the admission path of this instance is no longer the one the ticket names' })
    await p.rig.ctx.networkTransfer.cancel(record.transferId)
    expect(await p.d.ctx.networkTransfer.authorizeOverLink({ ticket: fresh })).toMatchObject({ state: 'cancelled' })
  })
})

describe('settlement', () => {
  it('settles a receipt only for the ticket\'s transfer and only at a party; the coordinator mirrors a live report and records a terminal one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair()
    await p.write('a.bin', 'abc')
    quiesce(p)
    const record = await p.request()
    const ticket = record.ticket
    const failed: TransferReceipt = { transferId: record.transferId, sourceId: ticket.sourceId, destId: ticket.destId, state: 'failed', object: ticket.object, size: 3, sha256: ticket.object.sha256, at: NOW, terminal: { reason: 'copy-failed', at: NOW } }
    expect(await refusal(() => p.rig.ctx.networkTransfer.settle({ ticket, receipt: { ...failed, transferId: UNKNOWN } }))).toEqual({ reason: 'INVALID_COMMAND', detail: 'the receipt does not describe the transfer of the ticket' })
    const { ctx } = await outsider(p)
    expect(await refusal(() => ctx.networkTransfer.settle({ ticket, receipt: failed }))).toEqual({ reason: 'DENIED', detail: 'this instance is not a party of the transfer' })
    const waiting: TransferReceipt = { transferId: record.transferId, sourceId: ticket.sourceId, destId: ticket.destId, state: 'authorized', object: ticket.object, size: 3, sha256: ticket.object.sha256, at: NOW, paused: { reason: 'ticket-expired', at: NOW } }
    expect(await p.rig.ctx.networkTransfer.settle({ ticket, receipt: waiting })).toEqual(waiting)
    expect(await p.rig.ctx.networkTransfer.status(record.transferId)).toMatchObject({ state: 'authorized', transfer: { paused: { reason: 'ticket-expired' } } })
    expect(await p.rig.ctx.networkTransfer.settle({ ticket, receipt: waiting })).toEqual(waiting)
    const { paused: _waiting, ...live } = waiting
    const copying: TransferReceipt = { ...live, state: 'copying' }
    expect(await p.rig.ctx.networkTransfer.settle({ ticket, receipt: copying })).toEqual(copying)
    const copyingStatus = await p.rig.ctx.networkTransfer.status(record.transferId)
    expect(copyingStatus.state).toBe('copying')
    expect(copyingStatus.transfer.paused).toBeUndefined()
    // A report of the destination's is recorded here and told to the source alone: the destination already stands on it.
    expect(await p.rig.ctx.networkTransfer.settle({ ticket, receipt: failed })).toEqual(failed)
    expect(await p.rig.ctx.networkTransfer.status(record.transferId)).toMatchObject({ state: 'failed', terminal: { reason: 'copy-failed' } })
    expect(await p.d.ctx.networkTransfer.status(record.transferId)).toMatchObject({ state: 'authorized' })
    expect(await p.rig.ctx.networkTransfer.settle({ ticket, receipt: failed })).toEqual(failed)
    const ghost = { ...ticket, transferId: UNKNOWN }
    const signedGhost = { ...ghost, signature: signMessage(p.rig.root.privateKeyPem, ticketMessage(ghost)) }
    const ghostReceipt = { ...failed, transferId: UNKNOWN }
    expect(await refusal(() => p.rig.ctx.networkTransfer.settle({ ticket: signedGhost, receipt: ghostReceipt }))).toEqual({
      reason: 'NOT_FOUND', detail: `transfer ${UNKNOWN} is not recorded here`,
    })
    const alien = { ...ticket, object: { ...ticket.object, sha256: sha(Buffer.from('another object')) } }
    const forged = { ...alien, signature: signMessage(p.rig.root.privateKeyPem, ticketMessage(alien)) }
    const alienReceipt = { ...failed, object: alien.object, sha256: alien.object.sha256 }
    expect(await refusal(() => p.rig.ctx.networkTransfer.settle({ ticket: forged, receipt: alienReceipt }))).toEqual({
      reason: 'INVALID_PROOF', detail: 'the ticket does not describe this transfer',
    })
  })

  it('applies at the destination only a cancel or a failure the coordinator sends, while the source adopts every terminal receipt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair()
    await p.write('a.bin', randomBytes(5000))
    quiesce(p)
    const record = await p.request()
    const ticket = record.ticket
    const committed: TransferReceipt = { transferId: record.transferId, sourceId: ticket.sourceId, destId: ticket.destId, state: 'committed', object: ticket.object, size: 5000, sha256: ticket.object.sha256, at: NOW }
    expect(await p.d.ctx.networkTransfer.settle({ ticket, receipt: committed })).toMatchObject({ state: 'authorized' })
    expect(await p.d.ctx.networkTransfer.status(record.transferId)).toMatchObject({ state: 'authorized' })
    const copying: TransferReceipt = { ...committed, state: 'copying' }
    expect(await p.d.ctx.networkTransfer.settle({ ticket, receipt: copying })).toMatchObject({ state: 'authorized' })
    expect(await p.d.ctx.networkTransfer.status(record.transferId)).toMatchObject({ state: 'authorized' })
    const cancelled: TransferReceipt = { ...committed, state: 'cancelled', terminal: { reason: 'withdrawn', at: NOW } }
    expect(await p.d.ctx.networkTransfer.settle({ ticket, receipt: cancelled })).toEqual(cancelled)
    expect(await p.d.ctx.networkTransfer.status(record.transferId)).toMatchObject({ state: 'cancelled', terminal: { reason: 'withdrawn', at: NOW } })
    expect(await p.d.ctx.networkTransfer.settle({ ticket, receipt: { ...cancelled, terminal: { reason: 'cancelled', at: NOW + 1 } } })).toEqual(cancelled)
    await p.rig.ctx.networkTransfer.reauthorize(record.transferId)
    const converged = await p.rig.ctx.networkTransfer.status(record.transferId)
    expect(converged.state).toBe('cancelled')
    expect(converged.terminal).toEqual({ reason: 'withdrawn', at: NOW })
    await writeFile(join(p.src, 'c.bin'), 'abc')
    const second = await p.request('c.bin', 'c.bin')
    const ticket2 = second.ticket
    const done: TransferReceipt = { transferId: second.transferId, sourceId: ticket2.sourceId, destId: ticket2.destId, state: 'committed', object: ticket2.object, size: 3, sha256: ticket2.object.sha256, at: NOW }
    expect(await p.rig.ctx.networkTransfer.settle({ ticket: ticket2, receipt: done })).toEqual(done)
    expect(await p.rig.ctx.networkTransfer.status(second.transferId)).toMatchObject({ state: 'committed', transfer: { receipt: done } })
  })

  it('answers a receipt for a destination that never recorded the transfer with the receipt as it came', async () => {
    const p = await pair()
    await p.write('a.bin', 'abc')
    let drop = true
    p.wire.answer = async (call, next) => {
      if (drop && call.method === 'networkTransfer/authorize') {
        drop = false
        throw new Error('link down')
      }
      return await next()
    }
    // The link reports a call that never landed as an instance it could not reach.
    await expect(p.request()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: `the instance at ${p.d.origin} could not be reached` })
    const id = brandString<TransferRecord['transferId']>(Object.keys((await stored(p.rig.home)).tables.transfers ?? {})[0] as string)
    const ticket = (await p.rig.ctx.networkTransfer.status(id)).transfer.ticket
    const failed: TransferReceipt = { transferId: id, sourceId: ticket.sourceId, destId: ticket.destId, state: 'failed', object: ticket.object, size: 3, sha256: ticket.object.sha256, at: NOW, terminal: { reason: 'copy-failed', at: NOW } }
    expect(await p.d.ctx.networkTransfer.settle({ ticket, receipt: failed })).toEqual(failed)
    await expect(p.d.ctx.networkTransfer.status(id)).rejects.toMatchObject({ reason: 'NOT_FOUND' })
    expect(await p.rig.ctx.networkTransfer.status(id)).toMatchObject({ state: 'authorized', transfer: { paused: { reason: 'authority-unavailable', detail: `the instance at ${p.d.origin} could not be reached` } } })
  })
})

describe('the coordinator as an endpoint', () => {
  it('imports into itself from a child that exports, reserving its own name and pulling the chunks from the child\'s registered address', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const wire = new Transport()
    const incoming = await temporary()
    const src = await temporary()
    const rig = await rooted({ transfer: { collections: { exports: src, incoming }, chunkBytes: 4096 } })
    wire.serve(rig.rootId, rig.origin)
    const child = await admit(rig)
    await grantRule(rig.ctx, child.child.nodeId)
    const d = await node(rig, child.child, child.decision, { transfer: { collections: { exports: src }, chunkBytes: 4096 } })
    wire.serve(child.child.nodeId, d.origin)
    await d.ctx.networkAuthority.sync()
    const bytes = randomBytes(5000)
    await writeFile(join(src, 'a.bin'), bytes)
    const told = settled(wire, child.child.nodeId, 'committed')
    const record = await rig.ctx.networkTransfer.request({ sourceId: child.child.nodeId, exportRef: { collection: 'exports', path: 'a.bin' }, destId: rig.rootId, importCollection: 'incoming', name: 'a.bin' })
    expect(wire.invocations.map(call => [call.instanceId, call.method])).toEqual([[child.child.nodeId, 'networkTransfer/prepare'], [child.child.nodeId, 'networkTransfer/authorize']])
    expect(await rig.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'committed', at: NOW })
    expect(await readFile(join(incoming, 'a.bin'))).toEqual(bytes)
    expect(await readFile(join(incoming, 'a.bin.dsh-transfer.json'), 'utf8')).toBe(`{"transferId":"${record.transferId}"}\n`)
    expect(wire.requests.map(request => [request.instanceId, request.path])).toEqual([
      [child.child.nodeId, `/network/transfer/${record.transferId}/chunk?offset=0`],
      [child.child.nodeId, `/network/transfer/${record.transferId}/chunk?offset=4096`],
    ])
    // The root enrolled at the child once, before the two authorizations, the two chunks, and the receipt it told the
    // child: a link stays open for the process.
    expect(wire.enrollments.map(enrollment => `${enrollment.enroller}>${enrollment.instanceId}:${String(enrollment.status)}`)).toEqual([
      `${rig.rootId}>${child.child.nodeId}:200`,
    ])
    // Being the destination itself, the root told the child itself how the copy ended; the child stands on the same receipt.
    expect(await told).toMatchObject({ state: 'committed', at: NOW })
    expect(wire.invocations.map(call => [call.instanceId, call.method])).toEqual([
      [child.child.nodeId, 'networkTransfer/prepare'],
      [child.child.nodeId, 'networkTransfer/authorize'],
      [child.child.nodeId, 'networkTransfer/settle'],
    ])
    expect((await d.ctx.networkTransfer.status(record.transferId)).transfer.receipt).toMatchObject({ state: 'committed', at: NOW })
    // The child's route serves only transfers it is the source of.
    const back = await rig.ctx.networkTransfer.request({ sourceId: rig.rootId, exportRef: { collection: 'exports', path: 'a.bin' }, destId: child.child.nodeId, importCollection: 'exports', name: 'b.bin' })
    expect(await d.ctx.networkTransfer.run(back.ticket)).toMatchObject({ state: 'committed' })
    expect(await readFile(join(src, 'b.bin'))).toEqual(bytes)
    const answered = await wire.direct(`${d.origin}/network/transfer/${back.transferId}/chunk?offset=0`, {
      headers: { [TICKET_HEADER]: encodeHeader(back.ticket), [PROOF_HEADER]: encodeHeader({}), [PERMIT_HEADER]: encodeHeader({}) },
    })
    expect(answered.status).toBe(403)
    expect(await answered.json()).toEqual({ reason: 'DENIED', detail: 'this instance is not the source of the transfer' })
    // The root pulled two chunks from the child, then the child two from the root; each report went to its coordinator.
    expect(wire.requests.map(request => request.instanceId)).toEqual([child.child.nodeId, child.child.nodeId, rig.rootId, rig.rootId])
    expect(wire.invocations.map(call => [call.instanceId, call.method])).toEqual([
      [child.child.nodeId, 'networkTransfer/prepare'],
      [child.child.nodeId, 'networkTransfer/authorize'],
      [child.child.nodeId, 'networkTransfer/settle'],
      [child.child.nodeId, 'networkTransfer/reserve'],
      [child.child.nodeId, 'networkTransfer/authorize'],
      [rig.rootId, 'networkTransfer/settle'],
      [rig.rootId, 'networkTransfer/settle'],
    ])
  })
})

describe('a coordinator that cannot sign, and a source that cannot resolve', () => {
  it('refuses to mint a ticket without an identity key, and never mints one', async () => {
    const p = await pair()
    await p.write('a.bin', 'abc')
    await rm(join(p.rig.home, 'peers', 'identity.pem'))
    await expect(p.request()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'this home carries no identity key to sign with' })
    await expect(stat(join(p.rig.home, 'peers', 'identity.pem'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('lets a filesystem failure of the export reach the caller as it is', async () => {
    const p = await pair()
    // Windows answers a name Linux refuses for its length as a file that is simply not there.
    if (process.platform === 'win32') await expect(p.request('a.bin', `${'a'.repeat(300)}.bin`)).rejects.toMatchObject({ reason: 'NOT_FOUND' })
    else await expect(p.request('a.bin', `${'a'.repeat(300)}.bin`)).rejects.toMatchObject({ code: 'ENAMETOOLONG' })
  })

  it('releases the pin of an export whose ticket expired while nothing completed the transfer', async (ctx) => {
    if (process.platform !== 'linux') ctx.skip()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    p.wire.offline.add(p.rig.rootId)
    const record = await p.request()
    // The copy waits once its first chunk could not be fetched, so no request of its own is under way across the clock's jump.
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'authorized', paused: { reason: 'source-unavailable' } })
    const open = async (): Promise<number> => handlesOn(join(p.src, 'a.bin'))
    const before = await open()
    vi.setSystemTime(NOW + 599_999)
    await p.rig.ctx.networkTransfer.sweep()
    expect(await open()).toBe(before)
    vi.setSystemTime(NOW + 600_000)
    await p.rig.ctx.networkTransfer.sweep()
    expect(await open()).toBe(before - 1)
  })

  it('cancels locally once the authority is gone, notifying nobody', async () => {
    const p = await pair()
    await p.write('a.bin', randomBytes(5000))
    p.wire.offline.add(p.rig.rootId)
    const record = await p.request()
    const row = [...p.rig.ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-network-authority')
    if (row?.fiber === undefined) throw new Error('the authority row has no fiber')
    await row.fiber.dispose()
    expect(await p.rig.ctx.networkTransfer.cancel(record.transferId)).toMatchObject({ state: 'cancelled' })
    expect(['authorized', 'copying']).toContain((await p.d.ctx.networkTransfer.status(record.transferId)).state)
  })

  it('logs a boot pass that fails on a defect instead of leaving it unhandled', async () => {
    vi.spyOn(SeamedTransfer.prototype as unknown as { pass(): Promise<void> }, 'pass').mockRejectedValueOnce(new Error('defect in the pass'))
    const ctx = await boot(await temporary())
    // The next pass queues behind the boot pass, so it has settled once this resolves.
    await ctx.networkTransfer.sweep()
    expect(ctx.logger.buffer.map(message => String(message.args[0])).filter(line => line.includes('the boot pass failed'))).toEqual([
      'network-transfer: the boot pass failed (defect in the pass)',
    ])
  })
})
