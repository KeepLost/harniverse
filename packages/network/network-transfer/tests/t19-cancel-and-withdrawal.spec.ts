/**
 * Acceptance row T19 (N5/N7): an admission withdrawn mid-transfer, a withdrawn ticket presented again at another
 * destination collection, and a cancel racing the final commit. The next authorized chunk or commit is refused and the
 * staging cleaned; the destination linearizes cancel against commit and answers one terminal state; an already
 * published file is never deleted. The row runs here over loopback on the real authority's link, with real Grants
 * wherever the test does not send a raw request at a listener.
 */
import { randomBytes } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { signMessage, type NetworkAdmissionId } from '@deepseek-ai/dsh-network-governance'
import { commit, cleanup, temporary, withdraw } from './harness.ts'
import { pair, type Pair } from './support/pair.ts'
import { seamed } from './support/service.ts'
import { encodeHeader, PERMIT_HEADER, PROOF_HEADER, TICKET_HEADER, ticketMessage } from '../src/wire.ts'
import type { TransferReceipt, TransferRecord, TransferRequestInput, TransferTicket } from '../src/types.ts'

/** The frozen clock of every test: the instant this file loaded, so a staging's modification time never predates it. */
const NOW = Date.now()

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** The offset one chunk request asks for. */
function offsetOf(path: string): number {
  return Number(/offset=(\d+)$/u.exec(path)?.[1])
}

/** A transfer request for `a.bin` between the pair's homes. */
function request(p: Pair, overrides: Partial<TransferRequestInput> = {}): Promise<TransferRecord> {
  return p.request('a.bin', 'a.bin', overrides)
}

/** The staging directory of one destination, empty once nothing is staged. */
function staging(p: Pair): Promise<string[]> {
  return readdir(join(p.d.home, 'network-transfer'))
}

/** The record of one transfer as one home holds it. */
async function recordAt(p: Pair, home: 'rig' | 'd', id: string): Promise<TransferRecord> {
  return (await p[home].ctx.networkTransfer.status(id)).transfer
}

describe('T19 · withdrawal, cancel, and the final commit', () => {
  it('refuses the destination its next chunk once its admission is withdrawn mid-transfer, cleans the staging, and converges the coordinator when it hands the ticket out again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096, serving: 'authenticated' })
    await p.write('a.bin', randomBytes(10_000))
    const record = await request(p)
    p.wire.respond = async (chunk, next) => {
      const response = await next()
      if (offsetOf(chunk.path) === 0) {
        await commit(p.rig, withdraw((record.ticket).pathAdmissionIds.dest[0] as NetworkAdmissionId))
        await p.d.ctx.networkAuthority.sync()
      }
      return response
    }
    const receipt = await p.d.ctx.networkTransfer.run(record.ticket)
    expect(receipt).toMatchObject({
      state: 'failed', terminal: { reason: 'permit-refused', at: NOW, detail: 'the admission path of this instance is no longer the one the ticket names' },
    })
    // The chunk after the acknowledged one was never asked for; the staging is gone and nothing is visible at the destination.
    expect(p.wire.requests.map(request => offsetOf(request.path))).toEqual([0])
    expect(await staging(p)).toEqual([])
    expect(await readdir(p.dst)).toEqual([])
    // A withdrawn destination keeps the link it enrolled with, so its report of the failure lands: the coordinator
    // holds the failure without handing the ticket out again.
    expect(p.wire.enrollments.filter(enrollment => enrollment.status !== 200)).toEqual([])
    expect(p.wire.invocations.some(call => call.instanceId === p.rig.rootId && call.method === 'networkTransfer/settle')).toBe(true)
    expect((await recordAt(p, 'rig', record.transferId)).receipt).toEqual(receipt)
    expect((await recordAt(p, 'd', record.transferId)).receipt).toEqual(receipt)
    expect(await readdir(p.dst)).toEqual([])
  })

  it('lets a withdrawn ticket start nothing at either end and commit nothing into another destination collection', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const archive = await temporary('network-transfer-archive-')
    const p = await pair({ chunkBytes: 4096, archive })
    await p.write('a.bin', randomBytes(5000))
    p.wire.respond = async () => {
      throw new Error('connection refused')
    }
    const record = await request(p)
    const ticket = record.ticket
    expect(await p.d.ctx.networkTransfer.run(ticket)).toMatchObject({ state: 'authorized' })
    expect(await p.rig.ctx.networkTransfer.withdraw(ticket)).toMatchObject({ state: 'cancelled' })
    const cancelled: TransferReceipt = {
      transferId: record.transferId, sourceId: ticket.sourceId, destId: ticket.destId, state: 'cancelled', object: ticket.object,
      size: 5000, sha256: ticket.object.sha256, at: NOW, terminal: { reason: 'withdrawn', at: NOW },
    }
    // Presented again, the withdrawn ticket answers the terminal state at both ends and starts no copy.
    expect(await p.d.ctx.networkTransfer.authorizeOverLink({ ticket })).toMatchObject({ state: 'cancelled', terminal: { reason: 'withdrawn', at: NOW } })
    expect(await p.rig.ctx.networkTransfer.authorizeOverLink({ ticket })).toMatchObject({ state: 'cancelled' })
    expect(await p.d.ctx.networkTransfer.run(ticket)).toEqual(cancelled)
    // A committed receipt over the withdrawn ticket commits nothing at the destination, which stands on its own terminal state.
    const { terminal: _ended, ...committed } = cancelled
    expect(await p.d.ctx.networkTransfer.settle({ ticket, receipt: { ...committed, state: 'committed' } })).toEqual(cancelled)
    // The source's route refuses the withdrawn ticket too, before it reads any credential or lets a byte leave.
    const answered = await p.wire.direct(`${p.rig.origin}/network/transfer/${record.transferId}/chunk?offset=0`, {
      headers: { [TICKET_HEADER]: encodeHeader(ticket), [PROOF_HEADER]: encodeHeader({}), [PERMIT_HEADER]: encodeHeader({}) },
    })
    expect(answered.status).toBe(403)
    expect(await answered.json()).toEqual({ reason: 'DENIED', detail: 'the transfer is cancelled' })
    // A ticket the coordinator signs anew for the same transfer but another destination collection is refused: the transfer ended.
    const other: Omit<TransferTicket, 'signature'> = { ...ticket, importCollection: 'archive', name: 'a.bin', expiresAt: ticket.expiresAt + 1 }
    const resigned = { ...other, signature: signMessage(p.rig.root.privateKeyPem, ticketMessage(other)) }
    expect(await p.d.ctx.networkTransfer.authorizeOverLink({ ticket: resigned })).toMatchObject({ state: 'cancelled' })
    expect(await readdir(p.dst)).toEqual([])
    expect(await readdir(archive)).toEqual([])
    expect(await staging(p)).toEqual([])
    // The one chunk request ever made was the one that failed before the withdrawal.
    expect(p.wire.requests.map(request => offsetOf(request.path))).toEqual([0])
  })

  it('publishes nothing and cleans the staging when a cancel lands between the last chunk and the commit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096, serving: 'authenticated' })
    await p.write('a.bin', randomBytes(5000))
    const record = await request(p)
    seamed(p.d.ctx).onDigest = async () => {
      await p.d.ctx.networkTransfer.cancel(record.transferId)
    }
    const receipt = await p.d.ctx.networkTransfer.run(record.ticket)
    expect(receipt).toMatchObject({ state: 'cancelled', terminal: { reason: 'cancelled', at: NOW } })
    expect(await readdir(p.dst)).toEqual([])
    expect(await staging(p)).toEqual([])
    expect((await recordAt(p, 'rig', record.transferId)).receipt).toEqual(receipt)
    expect((await recordAt(p, 'd', record.transferId)).state).toBe('cancelled')
  })

  it('answers a cancel that lands after the commit with the committed receipt at every home, and deletes nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096, serving: 'authenticated' })
    await p.write('a.bin', randomBytes(5000))
    const record = await request(p)
    const committed = await p.d.ctx.networkTransfer.run(record.ticket)
    expect(committed).toMatchObject({ state: 'committed', at: NOW })
    const landed = await stat(join(p.dst, 'a.bin'))
    // However often either party cancels or withdraws, the answer is the one terminal state and the published file stands.
    for (let round = 0; round < 2; round += 1) {
      expect(await p.d.ctx.networkTransfer.cancel(record.transferId)).toEqual(committed)
      expect(await p.rig.ctx.networkTransfer.cancel(record.transferId)).toEqual(committed)
      expect(await p.rig.ctx.networkTransfer.withdraw(record.ticket)).toMatchObject({ state: 'committed', receipt: committed })
      expect(await p.d.ctx.networkTransfer.run(record.ticket)).toEqual(committed)
    }
    expect((await stat(join(p.dst, 'a.bin'))).ino).toBe(landed.ino)
    expect((await readFile(join(p.dst, 'a.bin'))).length).toBe(5000)
    expect(await readFile(join(p.dst, 'a.bin.dsh-transfer.json'), 'utf8')).toBe(`{"transferId":"${record.transferId}"}\n`)
    for (const home of ['rig', 'd'] as const) expect((await recordAt(p, home, record.transferId)).state).toBe('committed')
  })

  it('lets a cancel that wins the race with the destination\'s commit end the transfer everywhere with nothing published', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096, serving: 'authenticated' })
    await p.write('a.bin', randomBytes(5000))
    const record = await request(p)
    // The coordinator's cancel lands, and is told to the destination, while the destination digested its complete staging.
    seamed(p.d.ctx).onDigest = async () => {
      await p.rig.ctx.networkTransfer.cancel(record.transferId)
    }
    const receipt = await p.d.ctx.networkTransfer.run(record.ticket)
    expect(receipt).toMatchObject({ state: 'cancelled', terminal: { reason: 'cancelled', at: NOW } })
    expect((await recordAt(p, 'rig', record.transferId)).receipt).toEqual(receipt)
    expect((await recordAt(p, 'd', record.transferId)).receipt).toEqual(receipt)
    expect(await readdir(p.dst)).toEqual([])
    expect(await staging(p)).toEqual([])
  })

  it('stands every home on the committed state when the destination\'s commit wins the race with a cancel, and keeps the published file', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096, serving: 'authenticated' })
    await p.write('a.bin', randomBytes(5000))
    const record = await request(p)
    // The coordinator's cancel is recorded and its notification held back until the destination committed.
    const answer = p.wire.answer
    let release: () => void = () => undefined
    const landed = new Promise<void>((resolve) => { release = resolve })
    p.wire.answer = async (call, next) => {
      const receipt = call.params.receipt as TransferReceipt
      if (call.method === 'networkTransfer/settle' && receipt.state === 'cancelled') await landed
      return await answer(call, next)
    }
    let cancelling: Promise<TransferReceipt> | undefined
    seamed(p.d.ctx).onDigest = () => {
      cancelling = p.rig.ctx.networkTransfer.cancel(record.transferId)
    }
    const committed = await p.d.ctx.networkTransfer.run(record.ticket)
    expect(committed).toMatchObject({ state: 'committed', at: NOW })
    const inode = (await stat(join(p.dst, 'a.bin'))).ino
    release()
    expect(await cancelling).toMatchObject({ state: 'cancelled' })
    // The destination decided its commit; the late cancel deletes nothing and every home stands on the committed receipt.
    for (const home of ['rig', 'd'] as const) expect((await recordAt(p, home, record.transferId)).receipt).toEqual(committed)
    expect((await stat(join(p.dst, 'a.bin'))).ino).toBe(inode)
    expect(await readFile(join(p.dst, 'a.bin.dsh-transfer.json'), 'utf8')).toBe(`{"transferId":"${record.transferId}"}\n`)
    expect(await p.d.ctx.networkTransfer.cancel(record.transferId)).toEqual(committed)
    expect(await p.rig.ctx.networkTransfer.cancel(record.transferId)).toEqual(committed)
  })
})
