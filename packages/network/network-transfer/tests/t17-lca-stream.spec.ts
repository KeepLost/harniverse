/**
 * Acceptance row T17 (N7): a stream larger than the large-file threshold moves between two endpoints whose nearest
 * common ancestor is not the root, without either side holding the other's credentials. The composition lane runs the
 * row here over loopback, over the real authority's link and real Grants, with the package's size seam
 * `DSH_TRANSFER_LARGE_BYTES` deciding how large the stream is; what the row still needs real machines for is listed
 * in the package README.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { listAuthenticationGrants } from '@deepseek-ai/dsh-authentication-local'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { cleanup, NOW } from './harness.ts'
import { branch, family } from './support/family.ts'
import { seamed } from './support/service.ts'
import { settled } from './support/transport.ts'
import { STREAM_CHUNK_BYTES, STREAM_TIMEOUT_MS, streamBytes } from './support/size.ts'
import { CHUNK_BYTES_MAX, ticketMessage } from '../src/wire.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** Digest one file by streaming; no file is ever loaded whole. */
async function digestOf(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('base64url')
}

/** The business Grants one home minted, by the node that enrolled there. */
/** The business Grants one home minted, by the node that enrolled there. */
async function enrolledAt(home: string): Promise<string[]> {
  const grants = await listAuthenticationGrants({ dshHome: home })
  return grants.map(grant => grant.name).filter(name => name.startsWith('network-business-')).sort()
}

describe('T17 · a stream between two endpoints under a nearest common ancestor that is not the root', () => {
  it('lets A sign the coordination of its two children while R impersonates nobody, copies the stream between the siblings directly, and hands neither end a credential of the other', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const bytes = streamBytes(STREAM_CHUNK_BYTES)
    const f = await family({ serving: 'authenticated', chunkBytes: STREAM_CHUNK_BYTES })
    await f.writeStream('a.bin', bytes)
    const record = await f.request()
    const { ticket } = record
    // A is the nearest common ancestor of the two ends, so A signs: with its own key, which the root's key cannot stand in for.
    expect(ticket.coordinatorId).toBe(f.coordinator.nodeId)
    expect(ticket.coordinatorKey).toBe(f.coordinator.publicKey)
    expect(ticket).toMatchObject({
      sourceId: f.source.nodeId, sourceKey: f.source.publicKey, destId: f.dest.nodeId, destKey: f.dest.publicKey, object: { size: bytes },
    })
    expect(verifyPeerSignature(f.coordinator.publicKey, ticketMessage(ticket), ticket.signature)).toBe(true)
    expect(verifyPeerSignature(f.rig.root.publicKey, ticketMessage(ticket), ticket.signature)).toBe(false)
    // The coordination travelled over the authority's link to both ends; the root's transfer service took no call.
    expect(f.wire.invocations.slice(0, 4).map(call => [call.instanceId, call.method])).toEqual([
      [f.source.nodeId, 'networkTransfer/prepare'],
      [f.dest.nodeId, 'networkTransfer/reserve'],
      [f.source.nodeId, 'networkTransfer/authorize'],
      [f.dest.nodeId, 'networkTransfer/authorize'],
    ])
    await expect(f.rig.ctx.networkTransfer.status(record.transferId)).rejects.toMatchObject({ reason: 'NOT_FOUND' })
    expect(f.wire.invocations.filter(call => call.instanceId === f.rig.rootId)).toEqual([])
    // An address is a routing clue the whole network reads, and a sibling may enroll at a sibling: the destination
    // copies straight from the source's own listener.
    expect(f.a.ctx.networkAuthority.snapshot()?.endpoints.map(endpoint => endpoint.instanceId)).toContain(f.source.nodeId)
    expect(f.destination.ctx.networkAuthority.snapshot()?.endpoints.map(endpoint => endpoint.instanceId)).toContain(f.source.nodeId)
    const told = settled(f.wire, f.coordinator.nodeId, 'committed')
    const receipt = await f.destination.ctx.networkTransfer.run(record.ticket)
    expect(await told).toMatchObject({ state: 'committed', at: NOW })
    // The destination's digest and length equal the source's, and both ends stand on one receipt.
    const source = await digestOf(join(f.src, 'a.bin'))
    expect(receipt).toMatchObject({ state: 'committed', sourceId: f.source.nodeId, destId: f.dest.nodeId, size: bytes, sha256: source, at: NOW })
    expect(await digestOf(join(f.dst, 'a.bin'))).toBe(source)
    for (const home of [f.destination, f.s]) {
      const status = await home.ctx.networkTransfer.status(record.transferId)
      expect(status.state).toBe('committed')
      expect(status.transfer.receipt).toEqual(receipt)
      expect(status.receivedBytes).toBe(bytes)
    }
    // Every chunk travelled from the source's listener to the destination; the coordinator and the root served none.
    const chunks = Math.ceil(bytes / STREAM_CHUNK_BYTES)
    expect(f.wire.requests).toHaveLength(chunks)
    expect(f.wire.requests.map(request => request.instanceId)).toEqual(f.wire.requests.map(() => f.source.nodeId))
    expect(f.wire.requests.map(request => request.path)).toEqual(
      Array.from({ length: chunks }, (_, index) => `/network/transfer/${record.transferId}/chunk?offset=${String(index * STREAM_CHUNK_BYTES)}`),
    )
    // Section 8: one buffer held at each endpoint, none at the coordinator or the root, and no staging file left there.
    expect(STREAM_CHUNK_BYTES).toBeLessThanOrEqual(CHUNK_BYTES_MAX)
    expect(seamed(f.s.ctx).high(record.transferId)).toBe(1)
    expect(seamed(f.destination.ctx).high(record.transferId)).toBe(1)
    expect(seamed(f.a.ctx).high(record.transferId)).toBe(0)
    expect(seamed(f.rig.ctx).high(record.transferId)).toBe(0)
    expect(seamed(f.s.ctx).live(record.transferId)).toBe(0)
    expect(seamed(f.destination.ctx).live(record.transferId)).toBe(0)
    expect(await readdir(join(f.a.home, 'network-transfer'))).toEqual([])
    expect(await readdir(join(f.rig.home, 'network-transfer'))).toEqual([])
    // The destination enrolled at the source for the data path, on a Grant the source minted; neither end holds the
    // other's credential, only its own identity key.
    expect(await enrolledAt(f.s.home)).toEqual([`network-business-${f.coordinator.nodeId}`, `network-business-${f.dest.nodeId}`].sort())
    expect(await enrolledAt(f.destination.home)).toEqual([`network-business-${f.coordinator.nodeId}`])
    for (const home of [f.s.home, f.destination.home]) expect(await readdir(join(home, 'peers'))).toEqual(['identity.pem'])
  }, STREAM_TIMEOUT_MS ?? 60_000)

  it('copies the stream directly between the endpoints with the high-water of section 8, lets no byte through the root, and stands both ends on one receipt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const bytes = streamBytes(STREAM_CHUNK_BYTES)
    const b = await branch({ serving: 'authenticated', chunkBytes: STREAM_CHUNK_BYTES })
    await b.writeStream('a.bin', bytes)
    const told = settled(b.wire, b.source.nodeId, 'committed')
    const record = await b.request()
    // The coordinator is A, the nearest common ancestor of the two ends, and the root is no party of the transfer.
    expect(record.coordinatorId).toBe(b.coordinator.nodeId)
    expect(record.ticket.coordinatorKey).toBe(b.coordinator.publicKey)
    expect(record.object?.size).toBe(bytes)
    await expect(b.rig.ctx.networkTransfer.status(record.transferId)).rejects.toMatchObject({ reason: 'NOT_FOUND' })
    expect(b.wire.invocations.filter(call => call.instanceId === b.rig.rootId)).toEqual([])
    const receipt = await b.a.ctx.networkTransfer.run(record.ticket)
    // The coordinator, being the destination itself, told the source the same receipt.
    expect(await told).toMatchObject({ state: 'committed', at: NOW })
    // The destination's digest and length equal the source's.
    const source = await digestOf(join(b.src, 'a.bin'))
    expect(receipt).toMatchObject({ state: 'committed', sourceId: b.source.nodeId, destId: b.coordinator.nodeId, size: bytes, sha256: source, at: NOW })
    expect(await digestOf(join(b.dst, 'a.bin'))).toBe(source)
    expect((await stat(join(b.dst, 'a.bin'))).size).toBe(bytes)
    expect(await readFile(join(b.dst, 'a.bin.dsh-transfer.json'), 'utf8')).toBe(`{"transferId":"${record.transferId}"}\n`)
    // Both ends see the same receipt.
    for (const home of [b.a, b.s]) {
      const status = await home.ctx.networkTransfer.status(record.transferId)
      expect(status.state).toBe('committed')
      expect(status.transfer.receipt).toEqual(receipt)
      expect(status.receivedBytes).toBe(bytes)
    }
    // The endpoints transferred directly: every chunk travelled from the source's own listener, and no other listener served the route.
    expect(b.wire.requests).toHaveLength(Math.ceil(bytes / STREAM_CHUNK_BYTES))
    expect(b.wire.requests.map(request => request.instanceId)).toEqual(b.wire.requests.map(() => b.source.nodeId))
    expect(b.wire.requests.map(request => request.path)).toEqual(
      Array.from({ length: Math.ceil(bytes / STREAM_CHUNK_BYTES) }, (_, index) => `/network/transfer/${record.transferId}/chunk?offset=${String(index * STREAM_CHUNK_BYTES)}`),
    )
    // Section 8: at most two chunk buffers per transfer, one held by each endpoint at a time, none past the 4 MiB grid; the root held none.
    expect(STREAM_CHUNK_BYTES).toBeLessThanOrEqual(CHUNK_BYTES_MAX)
    expect(seamed(b.s.ctx).high(record.transferId)).toBe(1)
    expect(seamed(b.a.ctx).high(record.transferId)).toBe(1)
    expect(seamed(b.rig.ctx).high(record.transferId)).toBe(0)
    expect(seamed(b.s.ctx).live(record.transferId)).toBe(0)
    expect(seamed(b.a.ctx).live(record.transferId)).toBe(0)
    expect(await readdir(join(b.rig.home, 'network-transfer'))).toEqual([])
    expect(await readdir(join(b.s.home, 'network-transfer'))).toEqual([])
  }, STREAM_TIMEOUT_MS ?? 60_000)
})
