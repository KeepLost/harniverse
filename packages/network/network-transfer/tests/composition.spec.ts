/**
 * Transfers through real Loader compositions where the coordinator is not the root: siblings whose copy the authority's
 * link cannot yet carry between them, a coordinator that is an endpoint, a home that restarts between two chunks, a
 * withdrawal of an admission halfway, and a route that leaves with its plugin.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { signMessage, type NetworkAdmissionId, type SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { cleanup, commit, handlesOn, originOf, restart, withdraw, type Rig } from './harness.ts'
import { branch, family } from './support/family.ts'
import { pair } from './support/pair.ts'
import { pinReleases, seamed } from './support/service.ts'
import { settled, through, type DataRequest } from './support/transport.ts'
import { STREAM_CHUNK_BYTES, STREAM_TIMEOUT_MS, streamBytes } from './support/size.ts'
import { ticketMessage } from '../src/wire.ts'
import type { TransferReceipt, TransferRecord, TransferTicket } from '../src/types.ts'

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

/** The managed boot of a node home of the network: the host hands the node its admission decision again. */
function managedBoot(rig: Rig, admission: SignedDecision, origin?: string): (ctx: Context) => void {
  return (ctx) => {
    ctx.provide('networkHost', {
      hostAccountId: 'uid:2000',
      launch: 'managed',
      slot: { networkId: rig.networkId, rootId: rig.rootId, rootKey: rig.root.publicKey, controlOrigin: origin ?? rig.origin, admission },
    })
  }
}

describe('two siblings under a coordinator', () => {
  it('refuse a request from a coordinator whose own admission path closed, and let a sibling that is not the nearest common ancestor ask elsewhere', async () => {
    const f = await family()
    await f.write('a.bin', randomBytes(5000))
    // The destination is an ancestor of nobody here: a request it makes for the source to a node under the root names the root.
    await expect(f.destination.ctx.networkTransfer.request({ sourceId: f.source.nodeId, exportRef: { collection: 'exports', path: 'a.bin' }, destId: f.coordinator.nodeId, importCollection: 'incoming', name: 'a.bin' })).rejects.toMatchObject({
      reason: 'DENIED',
      detail: `the nearest common ancestor of the two ends is ${f.coordinator.nodeId}; the transfer is requested there`,
    })
    const edge = f.rig.ctx.networkAuthority.snapshot()?.edges.find(candidate => candidate.childId === f.coordinator.nodeId)
    const snapshot = f.rig.ctx.networkAuthority.snapshot()
    const admission = snapshot?.admissions.find(candidate => candidate.edgeId === edge?.edgeId && candidate.closedRevision === undefined)
    if (admission === undefined) throw new Error('the coordinator has no open admission')
    await commit(f.rig, withdraw(admission.admissionId))
    await f.a.ctx.networkAuthority.sync()
    await expect(f.request()).rejects.toMatchObject({ reason: 'DENIED', detail: 'the admission path of this instance is not open' })
    expect(f.wire.invocations).toEqual([])
  })

  it('refuse the destination its first chunk once the source\'s admission is withdrawn, drop the staging, and settle one receipt at all three homes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const f = await family({ chunkBytes: 4096 })
    await f.write('a.bin', randomBytes(10_000))
    const told = settled(f.wire, f.source.nodeId, 'failed')
    // The source's admission is withdrawn while the destination reports that its copy began, before it asks for any chunk.
    const answer = f.wire.answer
    let withdrawn: Promise<void> | undefined
    // The script chains to the one installed before it: `next` alone would answer from the peer and skip it.
    f.wire.answer = async (call, next) => {
      const reported = call.params.receipt as TransferReceipt
      if (withdrawn === undefined && call.instanceId === f.coordinator.nodeId && call.method === 'networkTransfer/settle' && reported.state === 'copying') {
        const delta = f.sourceDecision.decision.delta
        if (delta.kind !== 'admission.opened') throw new Error('the source was not admitted')
        // The coordinator is the decider of the admission it signed for the source.
        withdrawn = commit(f.rig, withdraw(delta.admission.admissionId), f.coordinator).then(async () => {
          await f.s.ctx.networkAuthority.sync()
        })
      }
      if (withdrawn !== undefined) await withdrawn
      return await answer(call, next)
    }
    const record = await f.request()
    const receipt = await f.destination.ctx.networkTransfer.run(record.ticket)
    expect(receipt).toMatchObject({ state: 'failed', terminal: { reason: 'permit-refused', at: NOW, detail: 'the execution node is not live on an open path' } })
    expect(await told).toEqual(receipt)
    for (const ctx of [f.a.ctx, f.s.ctx, f.destination.ctx]) {
      const status = await ctx.networkTransfer.status(record.transferId)
      expect(status.state).toBe('failed')
      expect(status.transfer.receipt).toEqual(receipt)
    }
    expect(f.wire.requests).toEqual([])
    expect(await readdir(join(f.destination.home, 'network-transfer'))).toEqual([])
    expect(await readdir(f.dst)).toEqual([])
    // The coordinator told the source itself: the root's permit refusal is the only byte that left the destination.
    expect(f.wire.invocations.map(call => [call.instanceId, call.method])).toEqual([
      [f.source.nodeId, 'networkTransfer/prepare'],
      [f.dest.nodeId, 'networkTransfer/reserve'],
      [f.source.nodeId, 'networkTransfer/authorize'],
      [f.dest.nodeId, 'networkTransfer/authorize'],
      [f.coordinator.nodeId, 'networkTransfer/settle'],
      [f.coordinator.nodeId, 'networkTransfer/settle'],
      [f.source.nodeId, 'networkTransfer/settle'],
    ])
  })

  it('let a withdrawn ticket start nothing when it is presented again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const f = await family({ chunkBytes: 4096 })
    await f.write('a.bin', randomBytes(5000))
    const record = await f.request()
    // The source's chunk route cannot be reached, so the destination's copy waits under the first ticket.
    f.wire.respond = async () => { throw new Error('connection refused') }
    expect(await f.destination.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'authorized', paused: { reason: 'source-unavailable' } })
    await f.a.ctx.networkTransfer.withdraw(record.ticket)
    const calls = f.wire.invocations.length
    expect(await f.destination.ctx.networkTransfer.authorizeOverLink({ ticket: record.ticket })).toMatchObject({ state: 'cancelled' })
    expect(await f.s.ctx.networkTransfer.authorizeOverLink({ ticket: record.ticket })).toMatchObject({ state: 'cancelled' })
    expect(f.wire.invocations).toHaveLength(calls)
    expect(await readdir(f.dst)).toEqual([])
  })
})

describe('a coordinator that is an endpoint', () => {
  it('copies directly between its endpoint and the child\'s with two chunk buffers at most, lets no data byte through the root, and tells the source its receipt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const bytes = streamBytes(STREAM_CHUNK_BYTES)
    const b = await branch({ chunkBytes: STREAM_CHUNK_BYTES })
    await b.writeStream('a.bin', bytes)
    const told = settled(b.wire, b.source.nodeId, 'committed')
    const record = await b.request()
    expect(record.coordinatorId).toBe(b.coordinator.nodeId)
    expect(record.ticket).toMatchObject({
      coordinatorId: b.coordinator.nodeId, sourceId: b.source.nodeId, destId: b.coordinator.nodeId, chunkBytes: STREAM_CHUNK_BYTES,
    })
    expect(record.object?.size).toBe(bytes)
    // The root is no party: it holds no record and its transfer service took no call.
    await expect(b.rig.ctx.networkTransfer.status(record.transferId)).rejects.toMatchObject({ reason: 'NOT_FOUND' })
    expect(b.wire.invocations.filter(call => call.instanceId === b.rig.rootId)).toEqual([])
    const receipt = await b.a.ctx.networkTransfer.run(record.ticket)
    const source = await digestOf(join(b.src, 'a.bin'))
    expect(receipt).toMatchObject({ state: 'committed', size: bytes, sha256: source, at: NOW })
    expect(await told).toEqual(receipt)
    expect(await digestOf(join(b.dst, 'a.bin'))).toBe(source)
    expect((await stat(join(b.dst, 'a.bin'))).size).toBe(bytes)
    const status = await b.s.ctx.networkTransfer.status(record.transferId)
    expect(status.state).toBe('committed')
    expect(status.transfer.receipt).toEqual(receipt)
    expect(status.receivedBytes).toBe(bytes)
    expect((await b.a.ctx.networkTransfer.status(record.transferId)).receivedBytes).toBe(bytes)
    // Every chunk travelled from the source's listener to the coordinator's; the root's listener served none.
    expect(b.wire.requests).toHaveLength(Math.ceil(bytes / STREAM_CHUNK_BYTES))
    expect(new Set(b.wire.requests.map(request => request.instanceId))).toEqual(new Set([b.source.nodeId]))
    expect(b.wire.invocations.map(call => [call.instanceId, call.method])).toEqual([
      [b.source.nodeId, 'networkTransfer/prepare'],
      [b.source.nodeId, 'networkTransfer/authorize'],
      [b.source.nodeId, 'networkTransfer/settle'],
    ])
    expect(await readdir(join(b.rig.home, 'network-transfer'))).toEqual([])
    expect(seamed(b.rig.ctx).high(record.transferId)).toBe(0)
    expect(seamed(b.s.ctx).high(record.transferId)).toBe(1)
    expect(seamed(b.a.ctx).high(record.transferId)).toBe(1)
    expect(seamed(b.s.ctx).live(record.transferId)).toBe(0)
    expect(seamed(b.a.ctx).live(record.transferId)).toBe(0)
  }, STREAM_TIMEOUT_MS ?? 30_000)
})

describe('a home that restarts between two chunks', () => {
  it('resumes the destination from its manifest after a managed boot, asking again only for the chunk that was under way', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await p.request('a.bin', 'a.bin')
    let arrived: () => void = () => undefined
    const reached = new Promise<void>((resolve) => { arrived = resolve })
    // The chunk under way never lands: the home dies while it is out.
    p.wire.respond = async (chunk, next) => {
      if (offsetOf(chunk) !== 4096) return await next()
      arrived()
      return await new Promise<Response>((_, reject) => {
        chunk.init?.signal?.addEventListener('abort', () => {
          reject(new Error('the home died'))
        })
      })
    }
    await reached
    expect(await p.d.ctx.networkTransfer.status(record.transferId)).toMatchObject({ state: 'copying', receivedBytes: 4096 })
    const told = settled(p.wire, p.rig.rootId, 'committed')
    // The disposed service stops waiting for the chunk that is out at once, whether or not the link honours its signal.
    let overdue: NodeJS.Timeout | undefined
    const disposed = await Promise.race([
      p.d.ctx.fiber.dispose().then(() => true),
      new Promise<false>((resolve) => { overdue = setTimeout(() => { resolve(false) }, 5000) }),
    ])
    clearTimeout(overdue)
    expect(disposed).toBe(true)
    p.wire.respond = through
    // The node comes back on another port, as a managed boot that enrols with the root again and registers its new address.
    const back = await restart(p.d.home, { ...p.d.options, bind: managedBoot(p.rig, p.decision) })
    p.wire.serve(p.who.nodeId, originOf(back))
    await back.networkTransfer.sweep()
    expect(await back.networkTransfer.run(record.ticket)).toMatchObject({ state: 'committed', at: NOW })
    // The copy the boot pass resumed reports its receipt to the root once it committed.
    expect(await told).toMatchObject({ state: 'committed', at: NOW })
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 4096, 4096, 8192])
    expect(await readFile(join(p.dst, 'a.bin'))).toEqual(await readFile(join(p.src, 'a.bin')))
    const receipt = (await p.rig.ctx.networkTransfer.status(record.transferId)).transfer.receipt
    expect((await back.networkTransfer.status(record.transferId)).transfer.receipt).toEqual(receipt)
  }, 30_000)

  it('pins the export again at a restarted source, and refuses it when it is another version there', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const b = await branch({ chunkBytes: 4096 })
    await b.write('a.bin', randomBytes(10_000))
    const refused = async (): Promise<Response> => {
      throw new Error('connection refused')
    }
    b.wire.respond = refused
    const first = await b.request()
    expect(await b.a.ctx.networkTransfer.run(first.ticket)).toMatchObject({ state: 'authorized', paused: { reason: 'source-unavailable' } })
    await b.restartSource()
    b.wire.respond = through
    await b.a.ctx.networkTransfer.sweep()
    expect(await b.a.ctx.networkTransfer.run(first.ticket)).toMatchObject({ state: 'committed' })
    // The refused attempt, then the whole object from the restarted source, dialed on the address it registered anew.
    expect(b.wire.requests.map(offsetOf)).toEqual([0, 0, 4096, 8192])
    expect(new Set(b.wire.requests.map(request => request.instanceId))).toEqual(new Set([b.source.nodeId]))
    b.wire.respond = refused
    const second = await b.request('b.bin', 'a.bin')
    expect(await b.a.ctx.networkTransfer.run(second.ticket)).toMatchObject({ state: 'authorized' })
    const told = settled(b.wire, b.source.nodeId, 'failed')
    await b.restartSource()
    await b.write('a.bin', randomBytes(10_000))
    b.wire.respond = through
    await b.a.ctx.networkTransfer.sweep()
    expect(await b.a.ctx.networkTransfer.run(second.ticket)).toMatchObject({
      state: 'failed',
      terminal: { reason: 'source-changed', at: NOW, detail: 'the export is no longer the object the ticket names' },
    })
    expect((await told).state).toBe('failed')
    expect((await b.s.ctx.networkTransfer.status(second.transferId)).state).toBe('failed')
    expect(await readdir(b.dst)).toEqual(['a.bin', 'a.bin.dsh-transfer.json'])
  }, 30_000)

  it('serves its chunk route again after a restart, and not while the plugin is disposed', async () => {
    const b = await branch()
    const route = `${b.origins()[0]?.[1] as string}/network/transfer/11111111-2222-4333-8444-555555555555/chunk?offset=0`
    expect((await b.wire.direct(route)).status).toBe(403)
    const row = [...b.s.ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-network-transfer')
    if (row?.fiber === undefined) throw new Error('the transfer row has no fiber')
    await row.fiber.dispose()
    expect((await b.wire.direct(route)).status).toBe(404)
    const back = await b.restartSource()
    const originAfter = originOf(back)
    expect((await b.wire.direct(`${originAfter}/network/transfer/11111111-2222-4333-8444-555555555555/chunk?offset=0`)).status).toBe(403)
    // The address it no longer serves is released; the root holds exactly one live address of the source.
    const addresses = b.rig.ctx.networkAuthority.snapshot()?.endpoints.filter(endpoint => endpoint.instanceId === b.source.nodeId) ?? []
    const live = addresses.filter(endpoint => endpoint.releasedRevision === undefined).map(endpoint => endpoint.endpointId)
    expect(live).toEqual([originAfter])
  })
})

describe('a source that holds nothing recorded', () => {
  it('releases the pin of a preparation the coordinator ended before anyone recorded the transfer', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const f = await family()
    const released = pinReleases()
    await f.write('a.bin', randomBytes(5000))
    await writeFile(join(f.dst, 'a.bin'), 'another object')
    await expect(f.request()).rejects.toMatchObject({ reason: 'DEST_EXISTS' })
    const prepared = f.wire.invocations.find(call => call.method === 'networkTransfer/prepare')?.params as { transferId: TransferRecord['transferId'] }
    if (prepared === undefined) throw new Error('the source was never asked to prepare')
    // Only a descriptor table shows the handle itself; every platform shows the release.
    const held = await handlesOn(join(f.src, 'a.bin'))
    if (held > 0) expect(held).toBe(1)
    await f.write('b.bin', randomBytes(5000))
    await rm(join(f.dst, 'a.bin'))
    const record = await f.request('b.bin', 'b.bin')
    const body = { ...record.ticket, transferId: prepared.transferId } as Omit<TransferTicket, 'signature'>
    const ticket = { ...body, signature: signMessage(f.coordinator.privateKeyPem, ticketMessage(body)) }
    const receipt: TransferReceipt = {
      transferId: prepared.transferId, sourceId: f.source.nodeId, destId: f.dest.nodeId, state: 'failed', object: record.object,
      size: 5000, sha256: record.object.sha256, at: NOW, terminal: { reason: 'dest-exists', at: NOW },
    }
    const releases = released.mock.calls.length
    expect(await f.s.ctx.networkTransfer.settle({ ticket, receipt })).toEqual(receipt)
    expect(released.mock.calls).toHaveLength(releases + 1)
    released.mockRestore()
    await expect(f.s.ctx.networkTransfer.status(prepared.transferId)).rejects.toMatchObject({ reason: 'NOT_FOUND' })
    if (held > 0) expect(await handlesOn(join(f.src, 'a.bin'))).toBe(0)
  })

  it('refuses a chunk at a source whose admission path was re-issued since the ticket, although the root issues the permit again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const b = await branch({ chunkBytes: 4096 })
    await b.write('a.bin', randomBytes(10_000))
    const record = await b.request()
    const delta = b.sourceDecision.decision.delta
    if (delta.kind !== 'admission.opened') throw new Error('the source was not admitted')
    const { admissionId, edgeId } = delta.admission
    const told = settled(b.wire, b.source.nodeId, 'failed')
    b.wire.respond = async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 0) {
        await commit(b.rig, withdraw(admissionId), b.coordinator)
        const readmitted = await b.a.ctx.networkAuthority.command({ type: 'admission.readmit', admissionId: brandString<NetworkAdmissionId>(randomUUID()), edgeId, basis: b.coordinatorRule, approvals: [] })
        if (!readmitted.ok) throw new Error(readmitted.rejection.detail)
        await b.s.ctx.networkAuthority.sync()
      }
      return response
    }
    expect(await b.a.ctx.networkTransfer.run(record.ticket)).toMatchObject({
      state: 'failed',
      terminal: { reason: 'permit-refused', at: NOW, detail: 'the admission path of this instance is no longer the one the ticket names' },
    })
    await told
    expect((await b.s.ctx.networkTransfer.status(record.transferId)).state).toBe('failed')
    expect(b.wire.requests.map(offsetOf)).toEqual([0, 4096])
  })
})
