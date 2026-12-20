/**
 * The destination's copy: how it pauses and resumes, how it fails, how cancel and withdraw settle at every home, and
 * what one sweep recovers. Every call between the two homes travels over the authority's link.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { cleanup, commit, grantRule, handlesOn, originOf, restart, stored, withdraw } from './harness.ts'
import { pair, type Pair } from './support/pair.ts'
import { eexist, enospc, pinReleases, seamed } from './support/service.ts'
import { through, type DataRequest, type Script } from './support/transport.ts'
import type { NetworkAdmissionId } from '@deepseek-ai/dsh-network-governance'
import type { TransferReceipt, TransferRecord, TransferRequestInput, TransferState } from '../src/types.ts'

const UNKNOWN = brandString<TransferRecord['transferId']>('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')

/** The frozen clock of every test: the instant this file loaded, so a staging's modification time never predates it. */
const NOW = Date.now()

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** A transfer request for `a.bin` between the pair's homes. */
function request(p: Pair, overrides: Partial<TransferRequestInput> = {}): Promise<TransferRecord> {
  return p.request('a.bin', 'a.bin', overrides)
}

/** Wrap the chunk transport: `hook` runs around every chunk request the destination makes; the script it replaces is answered. */
function tap(p: Pair, hook: Script<DataRequest>): Script<DataRequest> {
  const respond = p.wire.respond
  p.wire.respond = hook
  return respond
}

/** The offset one chunk request asks for. */
function offsetOf(request: DataRequest): number {
  return Number(/offset=(\d+)$/u.exec(request.path)?.[1])
}

/** Resolve when the destination next reports a receipt in one of `states` to the coordinator. */
function reported(p: Pair, ...states: TransferState[]): Promise<TransferReceipt> {
  return new Promise((resolve) => {
    const answer = p.wire.answer
    p.wire.answer = async (call, next) => {
      const out = await next()
      const receipt = call.params.receipt as TransferReceipt
      if (call.method === 'networkTransfer/settle' && states.includes(receipt.state)) {
        p.wire.answer = answer
        resolve(receipt)
      }
      return out
    }
  })
}

/** The records of one transfer at both homes: the root (coordinator and source) and the child (destination). */
async function records(p: Pair, id: string): Promise<{ rig: TransferRecord; d: TransferRecord }> {
  return { rig: (await p.rig.ctx.networkTransfer.status(id)).transfer, d: (await p.d.ctx.networkTransfer.status(id)).transfer }
}

/** The destination's record of one transfer. */
async function atDestination(p: Pair, id: string): Promise<TransferRecord> {
  return (await p.d.ctx.networkTransfer.status(id)).transfer
}

describe('pauses', () => {
  it('pauses on an expired ticket, keeps its staging, and resumes from the manifest once the coordinator re-issued the ticket', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    const paused = reported(p, 'authorized')
    tap(p, async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 0) vi.setSystemTime(NOW + 600_000)
      return response
    })
    expect(await paused).toMatchObject({ state: 'authorized', paused: { reason: 'ticket-expired', at: NOW + 600_000 } })
    expect(await records(p, record.transferId)).toMatchObject({
      rig: { state: 'authorized', paused: { reason: 'ticket-expired' } },
      d: { state: 'authorized', paused: { reason: 'ticket-expired' } },
    })
    expect(await p.d.ctx.networkTransfer.status(record.transferId)).toMatchObject({ receivedBytes: 4096 })
    expect(await p.rig.ctx.networkTransfer.status(record.transferId)).toMatchObject({ receivedBytes: 0 })
    expect(await readdir(join(p.d.home, 'network-transfer', record.transferId))).toEqual(['data', 'manifest.json'])
    await expect(p.d.ctx.networkTransfer.run(record.ticket)).rejects.toMatchObject({ reason: 'EXPIRED', detail: 'the ticket has expired' })
    const resumed = await p.rig.ctx.networkTransfer.reauthorize(record.transferId)
    expect(resumed.state).toBe('authorized')
    expect(await p.d.ctx.networkTransfer.run(resumed.ticket)).toMatchObject({ state: 'committed', at: NOW + 600_000 })
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 4096, 8192])
    expect((await stat(join(p.dst, 'a.bin'))).size).toBe(10_000)
  })

  it('pauses while the root cannot be asked, while the source cannot be reached, and on a route that answers anything but a chunk or a typed refusal, then resumes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    const id = record.transferId
    // The root cannot be asked: every control call to the governance API fails.
    const real = globalThis.fetch
    const down = reported(p, 'authorized')
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/api/network/')) throw new Error('root down')
      return await real(input, init)
    }
    await down
    globalThis.fetch = real
    const unreachable = (await atDestination(p, id)).paused
    expect(unreachable).toMatchObject({ reason: 'authority-unavailable' })
    expect(unreachable?.detail).toContain('could not be reached')
    // No route reaches the source: the link cannot even enroll there, while the control calls still reach the coordinator.
    p.wire.offline.add(p.rig.rootId)
    await p.d.ctx.networkTransfer.sweep()
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'authorized' })
    expect((await atDestination(p, id)).paused).toEqual({
      reason: 'source-unavailable', at: NOW, detail: `the instance at ${p.rig.origin} could not be reached`,
    })
    // The enrollment lands, but the chunk request itself does not.
    p.wire.offline.clear()
    const refused = reported(p, 'authorized')
    p.wire.respond = async () => {
      throw new Error('connection refused')
    }
    await p.d.ctx.networkTransfer.sweep()
    await refused
    expect((await atDestination(p, id)).paused).toEqual({ reason: 'source-unavailable', at: NOW, detail: `the instance at ${p.rig.origin} could not be reached` })
    // A route that answers something else.
    const misrouted = reported(p, 'authorized')
    p.wire.respond = async () => new Response('upstream', { status: 502 })
    await p.d.ctx.networkTransfer.sweep()
    await misrouted
    expect((await atDestination(p, id)).paused).toEqual({ reason: 'source-unavailable', at: NOW, detail: 'the source answered HTTP 502' })
    const untitled = reported(p, 'authorized')
    p.wire.respond = async () => new Response('<html>', { status: 403 })
    await p.d.ctx.networkTransfer.sweep()
    await untitled
    expect((await atDestination(p, id)).paused).toEqual({ reason: 'source-unavailable', at: NOW, detail: 'the source did not answer a typed refusal' })
    const expired = reported(p, 'authorized')
    p.wire.respond = async () => new Response(JSON.stringify({ reason: 'EXPIRED', detail: 'the ticket has expired' }), { status: 403 })
    await p.d.ctx.networkTransfer.sweep()
    await expired
    expect((await atDestination(p, id)).paused).toEqual({ reason: 'ticket-expired', at: NOW, detail: 'the ticket has expired' })
    vi.setSystemTime(NOW)
    // A body that breaks off halfway is a source that cannot be reached.
    const reset = reported(p, 'authorized')
    p.wire.respond = async () => new Response(new ReadableStream({ pull(stream) { stream.error(new Error('reset')) } }), { status: 200 })
    await p.d.ctx.networkTransfer.sweep()
    await reset
    expect((await atDestination(p, id)).paused).toEqual({ reason: 'source-unavailable', at: NOW, detail: 'reset' })
    p.wire.respond = through
    await p.d.ctx.networkTransfer.sweep()
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'committed' })
    expect((await stat(join(p.dst, 'a.bin'))).size).toBe(10_000)
  })

  it('keeps waiting while the link port reaches nobody at all, and resumes once it does', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const broken = reported(p, 'authorized')
    p.wire.respond = async () => {
      throw new Error('connection refused')
    }
    const record = await request(p)
    await broken
    expect((await atDestination(p, record.transferId)).paused).toEqual({ reason: 'source-unavailable', at: NOW, detail: `the instance at ${p.rig.origin} could not be reached` })
    // With the port down for everybody the enrollment is the first call that fails, and the report of the pause reaches
    // nobody: the coordinator still holds the first pause.
    p.wire.unreachable = new Error('every route is down')
    await p.d.ctx.networkTransfer.sweep()
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'authorized' })
    expect((await atDestination(p, record.transferId)).paused).toEqual({
      reason: 'source-unavailable', at: NOW, detail: `the instance at ${p.rig.origin} could not be reached`,
    })
    expect((await p.rig.ctx.networkTransfer.status(record.transferId)).transfer.paused).toEqual({
      reason: 'source-unavailable', at: NOW, detail: `the instance at ${p.rig.origin} could not be reached`,
    })
    p.wire.unreachable = undefined
    p.wire.respond = through
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'committed' })
  })
})

describe('failures', () => {
  it('ends with SOURCE_CHANGED when the export changes under the pin, and every home records the same receipt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    tap(p, async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 0) await p.write('a.bin', randomBytes(10_001))
      return response
    })
    const receipt = await p.d.ctx.networkTransfer.run(record.ticket)
    expect(receipt).toMatchObject({ state: 'failed', terminal: { reason: 'source-changed', at: NOW, detail: 'the export is no longer the version that was pinned' } })
    const { rig, d } = await records(p, record.transferId)
    expect(rig.receipt).toEqual(receipt)
    expect(d.receipt).toEqual(receipt)
    await expect(stat(join(p.dst, 'a.bin'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 4096])
  })

  it('asks again for a chunk that does not match the digest the source claimed, and ends the transfer when every attempt disagrees', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    const corrupt = async (response: Response): Promise<Response> => {
      const bytes = new Uint8Array(await response.arrayBuffer())
      bytes[0] = (bytes[0] ?? 0) ^ 0xff
      return new Response(bytes, { status: 200, headers: response.headers })
    }
    const claimed = reported(p, 'failed')
    const first = tap(p, async (_chunk, next) => await corrupt(await next()))
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({
      state: 'failed',
      terminal: { reason: 'digest-mismatch', at: NOW, detail: 'the chunk at offset 0 did not match the digest the source claimed' },
    })
    expect((await claimed).state).toBe('failed')
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 0, 0])
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
    // A chunk that arrives wrong once is asked for again, and the copy goes on.
    p.wire.respond = first
    const second = await p.request('b.bin', 'a.bin')
    let once = true
    tap(p, async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 4096 && once) {
        once = false
        return await corrupt(response)
      }
      return response
    })
    expect(await p.d.ctx.networkTransfer.run(second.ticket)).toMatchObject({ state: 'committed' })
    expect(p.wire.requests.slice(3).map(offsetOf)).toEqual([0, 4096, 4096, 8192])
  })

  it('asks again for a chunk that arrives short, and ends the transfer when the whole object does not digest to the ticket', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const record = await request(p)
    let once = true
    tap(p, async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 0 && once) {
        once = false
        return new Response((await response.arrayBuffer()).slice(0, 10), { status: 200, headers: response.headers })
      }
      return response
    })
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'committed' })
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 0, 4096])
    const second = await p.request('b.bin', 'a.bin')
    const staged = 'the staged copy digests to '
    // Every chunk arrives consistent with the digest the source claims for it, yet the object is another one.
    tap(p, async (_chunk, next) => {
      const bytes = new Uint8Array(await (await next()).arrayBuffer())
      const other = bytes.map(() => 1)
      const digest = createHash('sha256').update(other).digest('base64url')
      return new Response(other, { status: 200, headers: { 'x-dsh-network-sha256': digest } })
    })
    const receipt = await p.d.ctx.networkTransfer.run(second.ticket)
    expect(receipt.state).toBe('failed')
    expect(receipt.terminal?.reason).toBe('digest-mismatch')
    expect(receipt.terminal?.detail?.startsWith(staged)).toBe(true)
    await expect(stat(join(p.dst, 'b.bin'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(join(p.dst))).toEqual(['a.bin', 'a.bin.dsh-transfer.json'])
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
  })

  it('ends with DEST_EXISTS when another object takes the destination name before the publication, and leaves that object alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const record = await request(p)
    const foreign = reported(p, 'failed')
    tap(p, async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 4096) await writeFile(join(p.dst, 'a.bin'), 'another object')
      return response
    })
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({
      state: 'failed',
      terminal: { reason: 'dest-exists', at: NOW, detail: 'a.bin already holds another object' },
    })
    await foreign
    expect(await readFile(join(p.dst, 'a.bin'), 'utf8')).toBe('another object')
    expect(await readdir(join(p.dst))).toEqual(['a.bin'])
    expect((await records(p, record.transferId)).rig.receipt?.terminal?.reason).toBe('dest-exists')
  })

  it('ends with NO_SPACE when the staging or the publication runs out of space, and with a failure when the name is taken under the publication', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    seamed(p.d.ctx).appendFailure = enospc()
    const first = await request(p)
    expect(await p.d.ctx.networkTransfer.run(first.ticket)).toMatchObject({ state: 'failed', terminal: { reason: 'no-space', at: NOW, detail: 'disk full' } })
    seamed(p.d.ctx).placeFailure = enospc('no room to place')
    const second = await p.request('b.bin', 'a.bin')
    expect(await p.d.ctx.networkTransfer.run(second.ticket)).toMatchObject({ state: 'failed', terminal: { reason: 'no-space', at: NOW, detail: 'the destination ran out of space while the object was published' } })
    seamed(p.d.ctx).placeFailure = eexist()
    const third = await p.request('c.bin', 'a.bin')
    expect(await p.d.ctx.networkTransfer.run(third.ticket)).toMatchObject({ state: 'failed', terminal: { reason: 'copy-failed', at: NOW, detail: 'file already exists' } })
    seamed(p.d.ctx).appendFailure = Object.assign(new Error('input/output error'), { code: 'EIO' })
    const fourth = await p.request('d.bin', 'a.bin')
    expect(await p.d.ctx.networkTransfer.run(fourth.ticket)).toMatchObject({ state: 'failed', terminal: { reason: 'copy-failed', at: NOW, detail: 'input/output error' } })
    expect(await readdir(p.dst)).toEqual([])
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
  })

  it('ends with a refused permit when the destination loses its rule or its admission path halfway', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    const revoked = reported(p, 'failed')
    tap(p, async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 0) await p.rig.ctx.networkAuthority.command({ type: 'rule.revoke', ruleId: p.childRule, reason: 'audit' })
      return response
    })
    const receipt = await p.d.ctx.networkTransfer.run(record.ticket)
    expect(receipt).toMatchObject({ state: 'failed', terminal: { reason: 'permit-refused', at: NOW, detail: 'no rule allows this action' } })
    await revoked
    await grantRule(p.rig.ctx, p.who.nodeId)
    const second = await p.request('b.bin', 'a.bin')
    tap(p, async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 0) {
        await commit(p.rig, withdraw((second.ticket).pathAdmissionIds.dest[0] as NetworkAdmissionId))
        await p.d.ctx.networkAuthority.sync()
      }
      return response
    })
    const receipt2 = await p.d.ctx.networkTransfer.run(second.ticket)
    expect(receipt2).toMatchObject({
      state: 'failed',
      terminal: { reason: 'permit-refused', at: NOW, detail: 'the admission path of this instance is no longer the one the ticket names' },
    })
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
    // A withdrawn destination keeps the link it enrolled with, so its report of the failure lands: the coordinator
    // holds the failure without handing the ticket out again.
    expect(p.wire.enrollments.filter(enrollment => enrollment.status !== 200)).toEqual([])
    expect(p.wire.invocations.some(call => call.instanceId === p.rig.rootId && call.method === 'networkTransfer/settle')).toBe(true)
    expect(await p.rig.ctx.networkTransfer.status(second.transferId)).toMatchObject({ state: 'failed', transfer: { receipt: receipt2 } })
    expect(await readdir(join(p.dst))).toEqual([])
  })

  it('presents a ticket re-issued while a chunk was under way from the next chunk on', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const record = await request(p)
    let reissued = false
    tap(p, async (_chunk, next) => {
      if (!reissued) {
        reissued = true
        vi.setSystemTime(NOW + 1000)
        await p.rig.ctx.networkTransfer.reauthorize(record.transferId)
      }
      return await next()
    })
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'committed', at: NOW + 1000 })
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 0, 4096])
  })
})

describe('cancel and withdraw', () => {
  it('stops further chunks and drops the staging when the destination cancels halfway', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    tap(p, async (chunk, next) => {
      if (offsetOf(chunk) === 4096) await p.d.ctx.networkTransfer.cancel(record.transferId)
      return await next()
    })
    const receipt = await p.d.ctx.networkTransfer.run(record.ticket)
    expect(receipt).toMatchObject({ state: 'cancelled', terminal: { reason: 'cancelled', at: NOW } })
    expect((await records(p, record.transferId)).rig.receipt).toEqual(receipt)
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
    expect(await readdir(p.dst)).toEqual([])
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 4096])
  })

  it('lets the coordinator cancel halfway, tells the destination, and refuses it the next chunk', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    tap(p, async (chunk, next) => {
      if (offsetOf(chunk) === 4096) await p.rig.ctx.networkTransfer.cancel(record.transferId)
      return await next()
    })
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'cancelled', terminal: { reason: 'cancelled', at: NOW } })
    expect((await records(p, record.transferId)).rig.state).toBe('cancelled')
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
    expect(await readdir(p.dst)).toEqual([])
  })

  it('answers a cancel that lands after the commit with the committed receipt and deletes nothing, and repeats any terminal state', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const record = await request(p)
    const committed = await p.d.ctx.networkTransfer.run(record.ticket)
    expect(await p.d.ctx.networkTransfer.cancel(record.transferId)).toEqual(committed)
    expect(await p.rig.ctx.networkTransfer.cancel(record.transferId)).toEqual(committed)
    expect((await stat(join(p.dst, 'a.bin'))).size).toBe(5000)
    await expect(p.d.ctx.networkTransfer.cancel(UNKNOWN)).rejects.toMatchObject({ reason: 'NOT_FOUND' })
    await expect(p.d.ctx.networkTransfer.cancel('nope')).rejects.toMatchObject({ reason: 'INVALID_COMMAND' })
  })

  it('keeps a coordinator\'s cancel when the destination cannot be told, and refuses that destination the next chunk', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    tap(p, async (chunk, next) => {
      if (offsetOf(chunk) === 4096) {
        p.wire.unreachable = new Error('link down')
        await p.rig.ctx.networkTransfer.cancel(record.transferId)
        p.wire.unreachable = undefined
      }
      return await next()
    })
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'failed', terminal: { reason: 'permit-refused', at: NOW } })
    expect((await records(p, record.transferId)).rig.state).toBe('cancelled')
    expect(await readdir(p.dst)).toEqual([])
  })

  it('withdraws a transfer only as its coordinator over the ticket it holds, and records the withdrawal at both ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    const ticket = record.ticket
    await expect(p.d.ctx.networkTransfer.withdraw(ticket)).rejects.toMatchObject({ reason: 'DENIED', detail: 'only the coordinator withdraws a transfer' })
    await expect(p.rig.ctx.networkTransfer.withdraw({ ...ticket, revision: ticket.revision + 1 })).rejects.toMatchObject({ reason: 'INVALID_PROOF', detail: 'the ticket is not the one this transfer holds' })
    const withdrawn = reported(p, 'cancelled')
    expect(await p.rig.ctx.networkTransfer.withdraw(ticket)).toMatchObject({ state: 'cancelled' })
    await withdrawn
    const { rig, d } = await records(p, record.transferId)
    expect(rig.receipt?.terminal).toEqual({ reason: 'withdrawn', at: NOW })
    expect(d.receipt).toEqual(rig.receipt)
    expect((await p.d.ctx.networkTransfer.status(record.transferId)).terminal).toEqual({ reason: 'withdrawn', at: NOW })
    expect(await p.rig.ctx.networkTransfer.withdraw(ticket)).toMatchObject({ state: 'cancelled' })
    expect(await p.rig.ctx.networkTransfer.cancel(record.transferId)).toEqual(rig.receipt)
    expect(await readdir(p.dst)).toEqual([])
  })
})

describe('the sweep', () => {
  it('fails a staging past its term and drops it, and tells the coordinator', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096, stagingTtlMs: 1000 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    const paused = reported(p, 'authorized')
    tap(p, async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 0) vi.setSystemTime(NOW + 600_000)
      return response
    })
    await paused
    vi.setSystemTime(NOW + 600_000)
    const manifest = join(p.d.home, 'network-transfer', record.transferId, 'manifest.json')
    const past = new Date(NOW + 600_000 - 1000)
    await utimes(manifest, past, past)
    const expired = reported(p, 'failed')
    await p.d.ctx.networkTransfer.sweep()
    await expired
    expect(await p.d.ctx.networkTransfer.status(record.transferId)).toMatchObject({
      state: 'failed',
      terminal: { reason: 'staging-expired', at: NOW + 600_000, detail: `the staging of ${record.transferId} is older than 1000 milliseconds` },
    })
    expect((await records(p, record.transferId)).rig.state).toBe('failed')
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
  })

  it('hands the ticket of a waiting transfer out again, so a copy the coordinator could not start resumes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    let drop = true
    p.wire.answer = async (call, next) => {
      if (drop && call.method === 'networkTransfer/authorize') {
        drop = false
        throw new Error('link down')
      }
      return await next()
    }
    // The link names a call that never landed as an instance it could not reach.
    await expect(request(p)).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: `the instance at ${p.d.origin} could not be reached` })
    const id = brandString<TransferRecord['transferId']>(Object.keys((await stored(p.rig.home)).tables.transfers ?? {})[0] as string)
    expect(await p.rig.ctx.networkTransfer.status(id)).toMatchObject({
      state: 'authorized', transfer: { paused: { reason: 'authority-unavailable', detail: `the instance at ${p.d.origin} could not be reached` } },
    })
    expect(p.wire.requests).toEqual([])
    await p.rig.ctx.networkTransfer.sweep()
    expect(await p.d.ctx.networkTransfer.run((await records(p, id)).rig.ticket)).toMatchObject({ state: 'committed' })
    const resumed = await p.rig.ctx.networkTransfer.status(id)
    expect(resumed.state).toBe('committed')
    expect(resumed.transfer.paused).toBeUndefined()
  })

  it('marks a transfer whose ticket expired while nothing copied it as paused, and leaves it for a fresh ticket', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const broken = reported(p, 'authorized')
    p.wire.respond = async () => {
      throw new Error('connection refused')
    }
    const record = await request(p)
    await broken
    vi.setSystemTime(NOW + 600_000)
    const paused = reported(p, 'authorized')
    await p.d.ctx.networkTransfer.sweep()
    await paused
    expect((await atDestination(p, record.transferId)).paused).toEqual({ reason: 'ticket-expired', at: NOW + 600_000, detail: 'the ticket has expired' })
    const attempts = p.wire.requests.length
    await p.d.ctx.networkTransfer.sweep()
    expect(p.wire.requests).toHaveLength(attempts)
  })

  it('releases a pin no ticket claimed for one ticket\'s lifetime', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096, ticketTtlMs: 1000 })
    const released = pinReleases()
    await p.write('a.bin', randomBytes(5000))
    await writeFile(join(p.dst, 'a.bin'), 'another object')
    await expect(request(p)).rejects.toMatchObject({ reason: 'DEST_EXISTS' })
    // Only a descriptor table shows the handle itself closing; every platform shows the release.
    const open = async (): Promise<number> => handlesOn(join(p.src, 'a.bin'))
    const before = await open()
    const releases = released.mock.calls.length
    vi.setSystemTime(NOW + 999)
    await p.rig.ctx.networkTransfer.sweep()
    if (before > 0) expect(await open()).toBe(before)
    expect(released.mock.calls).toHaveLength(releases)
    vi.setSystemTime(NOW + 1000)
    await p.rig.ctx.networkTransfer.sweep()
    if (before > 0) expect(await open()).toBe(before - 1)
    expect(released.mock.calls).toHaveLength(releases + 1)
    released.mockRestore()
  })

  it('completes a publication a crash cut short, fails one whose staged bytes are gone, and leaves a foreign object alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    await p.write('b.bin', randomBytes(5000))
    await p.write('c.bin', randomBytes(5000))
    // The root refuses every import permit, so each copy stops with a complete staging and nothing published.
    const real = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/api/network/') && JSON.stringify(init?.body ?? '').includes('file.import')) throw new Error('root down')
      return await real(input, init)
    }
    const waiting = reported(p, 'authorized')
    const first = await request(p)
    await waiting
    const second = await p.request('b.bin', 'b.bin')
    const third = await p.request('c.bin', 'c.bin')
    await p.d.ctx.networkTransfer.run(second.ticket)
    await p.d.ctx.networkTransfer.run(third.ticket)
    globalThis.fetch = real
    for (const record of [first, second, third]) expect((await atDestination(p, record.transferId)).paused).toMatchObject({ reason: 'authority-unavailable' })
    const files = seamed(p.d.ctx).provider
    expect((await files.stagingManifest(first.transferId))?.receivedBytes).toBe(5000)
    await files.markCommitted(join(p.dst, 'a.bin'), first.transferId)
    await files.markCommitted(join(p.dst, 'b.bin'), second.transferId)
    await rm(join(p.d.home, 'network-transfer', second.transferId, 'data'))
    await files.markCommitted(join(p.dst, 'c.bin'), third.transferId)
    await writeFile(join(p.dst, 'c.bin'), 'a foreign object')
    await p.d.ctx.networkTransfer.sweep()
    expect(await p.d.ctx.networkTransfer.status(first.transferId)).toMatchObject({ state: 'committed', receivedBytes: 5000 })
    expect((await readFile(join(p.dst, 'a.bin'))).length).toBe(5000)
    expect(await readFile(join(p.dst, 'a.bin.dsh-transfer.json'), 'utf8')).toBe(`{"transferId":"${first.transferId}"}\n`)
    expect(await p.d.ctx.networkTransfer.status(second.transferId)).toMatchObject({ state: 'failed', terminal: { reason: 'copy-failed' } })
    await expect(stat(join(p.dst, 'b.bin.dsh-transfer.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await p.d.ctx.networkTransfer.status(third.transferId)).toMatchObject({ state: 'failed', terminal: { reason: 'dest-exists' } })
    expect(await readFile(join(p.dst, 'c.bin'), 'utf8')).toBe('a foreign object')
    await expect(stat(join(p.dst, 'c.bin.dsh-transfer.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
  })

  it('runs at boot, and leaves a record whose collection the home no longer serves as it found it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    p.wire.offline.add(p.rig.rootId)
    const record = await request(p)
    p.wire.offline.clear()
    // A managed start hands the node its admission decision again, so it enrols with the root at boot.
    const managed = (ctx: Context): void => {
      ctx.provide('networkHost', { hostAccountId: 'uid:2000', launch: 'managed', slot: { networkId: p.rig.networkId, rootId: p.rig.rootId, rootKey: p.rig.root.publicKey, controlOrigin: p.rig.origin, admission: p.decision } })
    }
    const again = await restart(p.d.home, { ...p.d.options, transfer: { ...p.d.options.transfer, collections: {} }, bind: managed })
    p.wire.serve(p.who.nodeId, originOf(again))
    await again.networkTransfer.sweep()
    expect((await again.networkTransfer.status(record.transferId)).state).toBe('authorized')
    expect(await readdir(join(p.dst))).toEqual([])
    const back = await restart(p.d.home, { ...p.d.options, bind: managed })
    // The node came back on another port twice: it released each address it no longer serves and registered the one it does.
    p.wire.serve(p.who.nodeId, originOf(back))
    const addresses = p.rig.ctx.networkAuthority.snapshot()?.endpoints.filter(endpoint => endpoint.instanceId === p.who.nodeId) ?? []
    const live = addresses.filter(endpoint => endpoint.releasedRevision === undefined).map(endpoint => endpoint.endpointId)
    expect(live).toEqual([originOf(back)])
    expect(addresses).toHaveLength(3)
    // The boot pass resumed the copy as soon as the authority and its link port stood.
    await back.networkTransfer.sweep()
    expect(await back.networkTransfer.run(record.ticket)).toMatchObject({ state: 'committed' })
    expect(await readFile(join(p.dst, 'a.bin'))).toEqual(await readFile(join(p.src, 'a.bin')))
  })
})

describe('run', () => {
  it('copies only at the destination, only under the recorded ticket, and only while it is unexpired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const record = await request(p)
    const ticket = record.ticket
    await expect(p.rig.ctx.networkTransfer.run(ticket)).rejects.toMatchObject({ reason: 'DENIED', detail: 'this instance is not the destination of the transfer' })
    await expect(p.d.ctx.networkTransfer.run({ ...ticket, revision: ticket.revision + 1 })).rejects.toMatchObject({ reason: 'INVALID_PROOF', detail: 'the ticket is not the coordinator\'s signature' })
    await expect(p.d.ctx.networkTransfer.run({ ...ticket, transferId: UNKNOWN })).rejects.toMatchObject({ reason: 'NOT_FOUND' })
    vi.setSystemTime(NOW + 1000)
    p.wire.offline.add(p.rig.rootId)
    const reissued = await p.rig.ctx.networkTransfer.reauthorize(record.transferId)
    await p.d.ctx.networkTransfer.run(reissued.ticket)
    await expect(p.d.ctx.networkTransfer.run(ticket)).rejects.toMatchObject({ reason: 'DENIED', detail: 'the ticket is not the one this transfer was authorized with' })
    await expect(p.d.ctx.networkTransfer.run({ ...reissued.ticket, expiresAt: ticket.expiresAt + 2 })).rejects.toMatchObject({ reason: 'INVALID_PROOF', detail: 'the ticket is not the coordinator\'s signature' })
    vi.setSystemTime((reissued.ticket).expiresAt)
    await expect(p.d.ctx.networkTransfer.run(reissued.ticket)).rejects.toMatchObject({ reason: 'EXPIRED', detail: 'the ticket has expired' })
    vi.setSystemTime(NOW + 1000)
    p.wire.offline.clear()
    expect((await p.d.ctx.networkTransfer.run(reissued.ticket)).state).toBe('committed')
    expect((await p.d.ctx.networkTransfer.run({ ...reissued.ticket, expiresAt: ticket.expiresAt + 2 }))).toMatchObject({ state: 'committed' })
  })
})

describe('races and accounting', () => {
  it('asks again for a chunk that arrives without its digest header, and ends the transfer when none carries it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const record = await request(p)
    const undigested = reported(p, 'failed')
    p.wire.respond = async () => new Response(randomBytes(4096), { status: 200 })
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({
      state: 'failed',
      terminal: { reason: 'digest-mismatch', at: NOW, detail: 'the chunk at offset 0 did not match the digest the source claimed' },
    })
    await undigested
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 0, 0])
  })

  it('answers a cancel that lands while a chunk is out with the cancelled receipt, never with a pause', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    p.wire.respond = async () => new Response(JSON.stringify({ reason: 'EXPIRED', detail: 'the ticket has expired' }), { status: 403 })
    tap(p, async (_chunk, next) => {
      await p.rig.ctx.networkTransfer.cancel(record.transferId)
      return await next()
    })
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'cancelled', terminal: { reason: 'cancelled', at: NOW } })
    expect((await atDestination(p, record.transferId)).paused).toBeUndefined()
  })

  it('publishes nothing when a cancel lands between the last chunk and the commit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const record = await request(p)
    seamed(p.d.ctx).onDigest = async () => {
      await p.d.ctx.networkTransfer.cancel(record.transferId)
    }
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'cancelled', terminal: { reason: 'cancelled', at: NOW } })
    expect(await readdir(p.dst)).toEqual([])
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
  })

  it('starts no copy for a transfer a cancel ended while the sweep was reading it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    p.wire.offline.add(p.rig.rootId)
    const record = await request(p)
    await p.d.ctx.networkTransfer.run(record.ticket)
    p.wire.offline.clear()
    const sweeping = p.d.ctx.networkTransfer.sweep()
    const cancelling = p.d.ctx.networkTransfer.cancel(record.transferId)
    await sweeping
    expect(await cancelling).toMatchObject({ state: 'cancelled' })
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'cancelled' })
    expect((await atDestination(p, record.transferId)).state).toBe('cancelled')
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
  })

  it('keeps the sidecar of the transfer that first published an object a later transfer brings again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const first = await request(p)
    await p.d.ctx.networkTransfer.run(first.ticket)
    const before = await stat(join(p.dst, 'a.bin'))
    const second = await request(p)
    expect(await p.d.ctx.networkTransfer.run(second.ticket)).toMatchObject({ state: 'committed' })
    expect((await stat(join(p.dst, 'a.bin'))).ino).toBe(before.ino)
    expect(await readFile(join(p.dst, 'a.bin.dsh-transfer.json'), 'utf8')).toBe(`{"transferId":"${first.transferId}"}\n`)
  })

  it('logs a copy whose outcome the medium refused to record, whether the authorization or a sweep started it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const table = p.d.ctx.storageDomain.get('network_transfer')?.table('transfers')
    if (table === undefined) throw new Error('the transfer domain is not open')
    const put = table.put.bind(table)
    vi.spyOn(table, 'put').mockImplementation(async (key, value) => {
      // The medium rejects with a bare value, as a driver outside Node's error convention may.
      if ((value as TransferRecord).state === 'failed') throw 'medium down'
      await put(key, value)
    })
    p.wire.respond = async () => new Response(JSON.stringify({ reason: 'SOURCE_CHANGED', detail: 'moved' }), { status: 403 })
    // The first run rejects after the authorization started it; the second after the pass resumed it.
    let warnings = 0
    const logged = new Promise<void>((resolve) => {
      vi.spyOn(p.d.ctx.logger, 'warn').mockImplementation(() => {
        warnings += 1
        if (warnings === 2) resolve()
      })
    })
    const record = await request(p)
    await p.d.ctx.networkTransfer.sweep()
    await logged
    expect((await stored(p.d.home)).tables.transfers?.[record.transferId]).toMatchObject({ state: 'copying' })
  })

  it('stores no chunk that lands after the coordinator cancelled the transfer, although the source served it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    tap(p, async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk) === 0) await p.rig.ctx.networkTransfer.cancel(record.transferId)
      return response
    })
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'cancelled', terminal: { reason: 'cancelled', at: NOW } })
    expect(p.wire.requests.map(offsetOf)).toEqual([0])
    expect(await readdir(join(p.d.home, 'network-transfer'))).toEqual([])
  })

  it('takes up a copy the process left in state copying as if the manifest said where it stands', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    p.wire.offline.add(p.rig.rootId)
    const record = await request(p)
    await p.d.ctx.networkTransfer.run(record.ticket)
    p.wire.offline.clear()
    // One chunk lands; the process then dies with the record still reading `copying`.
    let died = false
    p.wire.respond = async (chunk, next) => {
      if (!died && offsetOf(chunk) === 4096) {
        died = true
        const table = p.d.ctx.storageDomain.get('network_transfer')?.table('transfers')
        if (table === undefined) throw new Error('the transfer domain is not open')
        await table.put(record.transferId, { ...(await atDestination(p, record.transferId)), state: 'copying', paused: undefined })
        throw new Error('process killed')
      }
      return await next()
    }
    await p.d.ctx.networkTransfer.sweep()
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'authorized', paused: { reason: 'source-unavailable' } })
    // The record the crash left behind reads `copying`; the manifest says one chunk stands.
    const table = p.d.ctx.storageDomain.get('network_transfer')?.table('transfers')
    if (table === undefined) throw new Error('the transfer domain is not open')
    await table.put(record.transferId, { ...(await atDestination(p, record.transferId)), state: 'copying', paused: undefined })
    p.wire.respond = through
    await p.d.ctx.networkTransfer.sweep()
    expect(await p.d.ctx.networkTransfer.run(record.ticket)).toMatchObject({ state: 'committed' })
    expect(p.wire.requests.map(offsetOf)).toEqual([0, 4096, 4096, 8192])
    expect(await readFile(join(p.dst, 'a.bin'))).toEqual(await readFile(join(p.src, 'a.bin')))
  })

  it('leaves a transfer cancelled that a cancel ended while its ticket was being re-issued', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    p.wire.offline.add(p.rig.rootId)
    const record = await request(p)
    p.wire.offline.clear()
    const reissuing = p.rig.ctx.networkTransfer.reauthorize(record.transferId)
    await p.rig.ctx.networkTransfer.cancel(record.transferId)
    const reissued = await reissuing
    expect(reissued).toMatchObject({ state: 'cancelled' })
    expect((await atDestination(p, record.transferId)).state).toBe('cancelled')
    // Whether the destination had time to ask for its first chunk before the cancel landed is a race the slower
    // platform loses; nothing is published either way.
    expect(await readdir(p.dst)).toEqual([])
  })

  it('answers a ticket and a live report that overtake a cancel with the cancelled state, changing nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    p.wire.offline.add(p.rig.rootId)
    const record = await request(p)
    await p.d.ctx.networkTransfer.run(record.ticket)
    const ticket = record.ticket
    const live: TransferReceipt = { transferId: record.transferId, sourceId: ticket.sourceId, destId: ticket.destId, state: 'copying', object: ticket.object, size: 5000, sha256: ticket.object.sha256, at: NOW }
    // Both read the live record before the cancel's write lands, and run behind it on the transfer's chain.
    const cancelling = p.rig.ctx.networkTransfer.cancel(record.transferId)
    const authorizing = p.rig.ctx.networkTransfer.authorizeOverLink({ ticket })
    const reporting = p.rig.ctx.networkTransfer.settle({ ticket, receipt: live })
    expect(await cancelling).toMatchObject({ state: 'cancelled', terminal: { reason: 'cancelled', at: NOW } })
    expect(await authorizing).toMatchObject({ state: 'cancelled', terminal: { reason: 'cancelled', at: NOW } })
    expect(await reporting).toEqual(await cancelling)
    expect((await atDestination(p, record.transferId)).state).toBe('cancelled')
    expect(p.wire.requests).toEqual([])
  })
})
