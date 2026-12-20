/**
 * Acceptance row T18 (N7): a link that drops mid-way, a restart, a duplicate chunk, a receipt lost after the final
 * publish, a wrong digest, an out-of-scope target, a direct path that does not work, and two trees without consent.
 * The composition lane runs the row here over loopback with in-process restarts; the process lane the row names is
 * listed in the package README beside what it still needs real machines for.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { identity } from '../../network-governance/tests/harness.ts'
import { HostRig, bear, issueTo, joinIn } from '../../network-authority/tests/support/tree.ts'
import { branch } from './support/family.ts'
import { command, cleanup, originOf, restart, rooted, stored, temporary, type Rig } from './harness.ts'
import { escape, pair, type Pair } from './support/pair.ts'
import { seamed } from './support/service.ts'
import { settled, through, type DataRequest } from './support/transport.ts'
import type { TransferReceipt, TransferRecord, TransferRequestInput } from '../src/types.ts'

/** The frozen clock of every test: the instant this file loaded, so a staging's modification time never predates it. */
const NOW = Date.now()

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** The offset one chunk request asks for. */
function offsetOf(request: DataRequest): number {
  return Number(/offset=(\d+)$/u.exec(request.path)?.[1])
}

/** Digest one file by streaming. */
async function digestOf(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('base64url')
}

/** A transfer request for `a.bin` between the pair's homes. */
function request(p: Pair, overrides: Partial<TransferRequestInput> = {}): Promise<TransferRecord> {
  return p.request('a.bin', 'a.bin', overrides)
}

/** The managed boot of a node home of the network: the host hands the node its admission decision again. */
function managedBoot(rig: Rig, admission: SignedDecision): (ctx: Context) => void {
  return (ctx) => {
    ctx.provide('networkHost', {
      hostAccountId: 'uid:2000',
      launch: 'managed',
      slot: { networkId: rig.networkId, rootId: rig.rootId, rootKey: rig.root.publicKey, controlOrigin: rig.origin, admission },
    })
  }
}

/** Restart the pair's child as a managed boot and name its new address to the transport. */
async function reboot(p: Pair): Promise<Context> {
  const back = await restart(p.d.home, { ...p.d.options, bind: managedBoot(p.rig, p.decision) })
  p.wire.serve(p.who.nodeId, originOf(back))
  return back
}

describe('T18 · recovery', () => {
  it('resumes from the acknowledged offset after the link drops mid-way, asking for the dropped chunk again and for nothing before it, so that no chunk lands twice', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    let dropped = false
    p.wire.respond = async (chunk, next) => {
      if (!dropped && offsetOf(chunk) === 4096) {
        dropped = true
        throw new Error('connection reset')
      }
      return await next()
    }
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({
      state: 'authorized', paused: { reason: 'source-unavailable', at: NOW, detail: `the instance at ${p.rig.origin} could not be reached` },
    })
    // The acknowledged offset is the manifest's: one chunk stands, durably, and the copy waits on it.
    expect(await p.d.ctx.networkTransfer.status(record.transferId)).toMatchObject({ receivedBytes: 4096 })
    expect(await readdir(join(p.d.home, 'network-transfer', record.transferId))).toEqual(['data', 'manifest.json'])
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 4096])
    // The link returns; the next pass takes the copy up from the manifest.
    p.wire.respond = through
    await p.d.ctx.networkTransfer.sweep()
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'committed', at: NOW })
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 4096, 4096, 8192])
    expect(await digestOf(join(p.dst, 'a.bin'))).toBe(await digestOf(join(p.src, 'a.bin')))
    expect((await p.rig.ctx.networkTransfer.status(record.transferId)).transfer.receipt).toMatchObject({ state: 'committed' })
  })

  it('ends the transfer when a chunk repeats another offset\'s bytes, and publishes nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    // Every chunk digests as its header claims, yet the second carries the first one's bytes: the destination finds out before publishing.
    let chunkZero: Response | undefined
    let replayed = false
    p.wire.respond = async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 0) {
        chunkZero = response.clone()
      } else if (!replayed && offsetOf(chunk) === 4096 && chunkZero !== undefined) {
        replayed = true
        const replay = chunkZero
        return new Response(await replay.arrayBuffer(), { status: 200, headers: replay.headers })
      }
      return response
    }
    const receipt = await p.d.ctx.networkTransfer.run(record.ticket)
    expect(replayed).toBe(true)
    expect(receipt).toMatchObject({ state: 'failed', terminal: { reason: 'digest-mismatch', at: NOW } })
    expect(await readdir(p.dst)).toEqual([])
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
    expect((await p.rig.ctx.networkTransfer.status(record.transferId)).transfer.receipt).toEqual(receipt)
  })

  it('completes a publication a restart cut short between the object landing in place and its receipt, publishing the target exactly once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    // The root refuses every import permit, so the copy stops with a complete staging and nothing published.
    const real = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/api/network/') && JSON.stringify(init?.body ?? '').includes('file.import')) throw new Error('root down')
      return await real(input, init)
    }
    const record = await request(p)
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'authorized', paused: { reason: 'authority-unavailable' } })
    globalThis.fetch = real
    // The crash the record shows: the sidecar naming the transfer stands and the object sits at the target, while the
    // receipt was never written and the staging still stands.
    const files = seamed(p.d.ctx).provider
    const target = join(p.dst, 'a.bin')
    expect((await files.stagingManifest(record.transferId))?.receivedBytes).toBe(5000)
    await files.markCommitted(target, record.transferId)
    await files.place(files.stagedData(record.transferId), target)
    const landed = await stat(target)
    const told = settled(p.wire, p.rig.rootId, 'committed')
    const back = await reboot(p)
    // The boot pass found the commit point, completed the publication, and recorded the receipt; the object was not placed again.
    await back.networkTransfer.sweep()
    expect(await back.networkTransfer.status(record.transferId)).toMatchObject({ state: 'committed', receivedBytes: 5000 })
    expect(await told).toMatchObject({ state: 'committed', at: NOW })
    expect((await stat(target)).ino).toBe(landed.ino)
    expect(await readFile(join(p.dst, 'a.bin.dsh-transfer.json'), 'utf8')).toBe(`{"transferId":"${record.transferId}"}\n`)
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
    expect((await p.rig.ctx.networkTransfer.status(record.transferId)).transfer.receipt).toMatchObject({ state: 'committed' })
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 4096])
  })

  it('makes good a receipt that never reached the coordinator after the final publish once the coordinator hands the ticket out again, publishing once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const answer = p.wire.answer
    let lost = true
    p.wire.answer = async (call, next) => {
      const receipt = call.params.receipt as TransferReceipt
      if (lost && call.method === 'networkTransfer/settle' && receipt.state === 'committed') {
        lost = false
        throw new Error('the receipt was lost')
      }
      return await answer(call, next)
    }
    const record = await request(p)
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'committed', at: NOW })
    const landed = await stat(join(p.dst, 'a.bin'))
    // The destination committed and published; the coordinator still holds the last state it heard.
    expect((await p.rig.ctx.networkTransfer.status(record.transferId)).state).toBe('copying')
    expect((await p.d.ctx.networkTransfer.status(record.transferId)).state).toBe('committed')
    // Nothing republishes: the destination is terminal, so handing the ticket out again only tells the coordinator how the copy ended.
    expect(await p.rig.ctx.networkTransfer.reauthorize(record.transferId)).toMatchObject({ state: 'committed' })
    expect((await stat(join(p.dst, 'a.bin'))).ino).toBe(landed.ino)
    expect((await p.rig.ctx.networkTransfer.status(record.transferId)).transfer.receipt).toMatchObject({ state: 'committed', at: NOW })
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 4096])
  })

  it('leaves no visible new file behind a wrong digest, an out-of-scope target, or a direct path that does not work, and never relays the bytes elsewhere', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    const bytes = randomBytes(5000)
    await p.write('a.bin', bytes)
    // A wrong digest: every chunk is internally consistent, but the stream is another object's.
    const wrong = await request(p, { name: 'wrong.bin' })
    p.wire.respond = async (chunk, next) => {
      await next()
      const other = Buffer.alloc(Math.min(4096, bytes.length - offsetOf(chunk)), 1)
      return new Response(other, { status: 200, headers: { 'x-dsh-network-sha256': createHash('sha256').update(other).digest('base64url') } })
    }
    expect(await p.d.ctx.networkTransfer.run(wrong.ticket)).toMatchObject({ state: 'failed', terminal: { reason: 'digest-mismatch', at: NOW } })
    expect(await readdir(p.dst)).toEqual([])
    // An out-of-scope target: a collection the destination does not serve, a name that climbs out of it, and an export
    // that leaves its collection.
    await expect(request(p, { name: 'elsewhere.bin', importCollection: 'elsewhere' })).rejects.toMatchObject({ reason: 'NOT_FOUND', detail: 'collection elsewhere is not configured here' })
    await expect(request(p, { name: '../escape.bin' })).rejects.toMatchObject({ reason: 'INVALID_COMMAND' })
    const outside = await temporary('network-transfer-outside-')
    await writeFile(join(outside, 'secret.txt'), 'outside every collection')
    await escape(p.src, 'out', join(outside, 'secret.txt'))
    await expect(request(p, { name: 'escape.bin', exportRef: { collection: 'exports', path: 'out' } })).rejects.toMatchObject({ reason: 'DENIED', detail: 'the export resolves outside its collection' })
    expect(await readdir(p.dst)).toEqual([])
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 4096])
  })

  it('waits on a direct path that does not work instead of relaying the bytes, and takes the copy up once the source\'s address is registered again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const b = await branch({ chunkBytes: 4096 })
    await b.write('a.bin', randomBytes(10_000))
    const record = await b.request()
    // The source releases the address it served on while the copy is under way.
    b.wire.respond = async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 0) {
        await command(b.s.ctx, { type: 'endpoint.release', endpointId: b.s.origin, reason: 'the listener moved' })
        await b.a.ctx.networkAuthority.sync()
      }
      return response
    }
    expect(await b.a.ctx.networkTransfer.run(record.ticket)).toMatchObject({
      state: 'authorized', paused: { reason: 'source-unavailable', at: NOW, detail: `no registered address reaches ${b.source.nodeId}` },
    })
    expect(await readdir(b.dst)).toEqual([])
    // The bytes went nowhere else: no other listener served the route, and no home that is not an endpoint held a buffer.
    expect(b.wire.requests.map(request => request.instanceId)).toEqual([b.source.nodeId])
    expect(seamed(b.rig.ctx).high(record.transferId)).toBe(0)
    expect(await readdir(join(b.rig.home, 'network-transfer'))).toEqual([])
    // The package declares no carrier to fall back on: no SSH, remote runtime, or peer host is among its dependencies.
    const manifest = JSON.parse(await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
    expect(Object.keys(manifest.dependencies).filter(name => /ssh|remote-(runtime|hosts|peers)|peer-host/u.test(name))).toEqual([])
    // The source registers its address again; the next pass resumes the copy from the acknowledged offset.
    await command(b.s.ctx, { type: 'endpoint.register', endpointId: b.s.origin })
    await b.a.ctx.networkAuthority.sync()
    b.wire.respond = through
    await b.a.ctx.networkTransfer.sweep()
    expect(await b.a.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'committed' })
    expect(b.wire.requests.map(request => request.instanceId)).toEqual([b.source.nodeId, b.source.nodeId, b.source.nodeId])
    expect(await digestOf(join(b.dst, 'a.bin'))).toBe(await digestOf(join(b.src, 'a.bin')))
  })

  it('answers NO_COMMON_AUTHORITY for an end that left for another tree without consent, and prepares nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const host = new HostRig()
    const exports = await temporary('network-transfer-exports-')
    await writeFile(join(exports, 'a.bin'), 'abc')
    const rig = await rooted({ transfer: { collections: { exports } } })
    // A joined the root, and bore C under a rule the root issued it; a born edge is immutable, a joined one may be left.
    const a = await joinIn(rig, host, rig.root, identity())
    const rule = await issueTo(rig, rig.root, a.who, { actions: ['child.create'], targets: [{ kind: 'node', id: a.who.nodeId }] })
    const c = await bear(rig, host, a.who, rule, identity())
    // A leaves with its subtree: the split makes A the root of another tree and C a member of it.
    const left = await rig.ctx.networkAuthority.command({ type: 'edge.detach', edgeId: a.edge, reason: 'leaving' })
    expect(left.ok).toBe(true)
    expect(rig.ctx.networkAuthority.snapshot()?.nodes.map(node => node.nodeId)).toContain(c.who.nodeId)
    // From the root's tree C now stands in another tree: no consent joins the two, so no common authority coordinates.
    await expect(rig.ctx.networkTransfer.request({ sourceId: rig.rootId, exportRef: { collection: 'exports', path: 'a.bin' }, destId: c.who.nodeId, importCollection: 'incoming', name: 'a.bin' }))
      .rejects.toMatchObject({ reason: 'NO_COMMON_AUTHORITY', detail: 'the two ends share no root' })
    expect(Object.keys((await stored(rig.home)).tables.transfers ?? {})).toEqual([])
  })
})
