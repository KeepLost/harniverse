/**
 * The operational facts a home answers `overview` with: the records it holds in each state, the bytes its staging holds
 * for the copies it receives and how many of them outlived the staging term, the exports it holds pinned, and the
 * staging term itself, as a transfer is authorized, served, ended, and survived by a restart.
 */
import { randomBytes } from 'node:crypto'
import { utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { boot, cleanup, originOf, restart, temporary } from './harness.ts'
import { pair, type Pair } from './support/pair.ts'
import { enospc, seamed } from './support/service.ts'
import { settled, through, type DataRequest } from './support/transport.ts'
import type { TransferRecord } from '../src/types.ts'

/** The frozen clock of every test: the instant this file loaded, so a staging's modification time never predates it. */
const NOW = Date.now()

/** The figures of a home that holds no record, stages nothing, and pins nothing. */
const NOTHING = {
  authorized: 0, copying: 0, committed: 0, cancelled: 0, failed: 0, stagingBytes: 0, expiredStagingBytes: 0, pins: 0,
} as const

/** The staging term a home is configured with when its configuration names none. */
const DEFAULT_TERM = 86_400_000

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** A transfer request for `name` carrying the file `path`, from the root to the child. */
function request(p: Pair, name = 'a.bin', path = 'a.bin'): Promise<TransferRecord> {
  return p.request(name, path)
}

/** The offset one chunk request asks for. */
function offsetOf(request: DataRequest): number {
  return Number(/offset=(\d+)$/u.exec(request.path)?.[1])
}

describe('the facts of a home', () => {
  it('hold no record, no staged byte, and no pin for a home that transferred nothing', async () => {
    const p = await pair({ chunkBytes: 4096, stagingTtlMs: 5000 })
    expect(await p.rig.ctx.networkTransfer.overview()).toEqual({ ...NOTHING, stagingTtlMs: DEFAULT_TERM })
    expect(await p.d.ctx.networkTransfer.overview()).toEqual({ ...NOTHING, stagingTtlMs: 5000 })
  })

  it('are all zero, with the configured term, for a home bound to no network', async () => {
    const idle = await boot(await temporary(), { transfer: { stagingTtlMs: 1234 } })
    expect(await idle.networkTransfer.overview()).toEqual({ ...NOTHING, stagingTtlMs: 1234 })
  })

  it('count the records of each state at every home, and the pin a source holds while it serves', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(10_000))
    await p.write('b.bin', randomBytes(10_000))
    // The source cannot be reached: the copy waits on its authorized record and no manifest stands for it.
    p.wire.offline.add(p.rig.rootId)
    const done = await request(p)
    expect(await p.rig.ctx.networkTransfer.overview()).toEqual({ ...NOTHING, authorized: 1, pins: 1, stagingTtlMs: DEFAULT_TERM })
    expect(await p.d.ctx.networkTransfer.overview()).toEqual({ ...NOTHING, authorized: 1, stagingTtlMs: DEFAULT_TERM })
    p.wire.offline.clear()
    // The first chunk is held back: both homes stand on the copying record while the source serves it.
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const arrived = new Promise<void>((resolve) => {
      p.wire.respond = async (_chunk, next) => {
        resolve()
        await held
        return await next()
      }
    })
    const copying = p.d.ctx.networkTransfer.run(done.ticket)
    await arrived
    expect(await p.rig.ctx.networkTransfer.overview()).toEqual({ ...NOTHING, copying: 1, pins: 1, stagingTtlMs: DEFAULT_TERM })
    expect(await p.d.ctx.networkTransfer.overview()).toEqual({ ...NOTHING, copying: 1, stagingTtlMs: DEFAULT_TERM })
    release()
    p.wire.respond = through
    expect(await copying).toMatchObject({ state: 'committed' })
    const committed = { ...NOTHING, committed: 1, stagingTtlMs: DEFAULT_TERM }
    for (const ctx of p.peers()) expect(await ctx.networkTransfer.overview()).toEqual(committed)
    // A copy the destination cancels halfway ends cancelled at both homes, and the source lets go of its pin.
    const cancelled = await request(p, 'b.bin', 'b.bin')
    p.wire.respond = async (chunk, next) => {
      if (offsetOf(chunk) === 4096) await p.d.ctx.networkTransfer.cancel(cancelled.transferId)
      return await next()
    }
    expect(await p.d.ctx.networkTransfer.run(cancelled.ticket)).toMatchObject({ state: 'cancelled' })
    const ended = { ...NOTHING, committed: 1, cancelled: 1, stagingTtlMs: DEFAULT_TERM }
    for (const ctx of p.peers()) expect(await ctx.networkTransfer.overview()).toEqual(ended)
    // A copy that cannot write its staging ends failed at both homes.
    p.wire.respond = through
    const failed = await request(p, 'c.bin', 'a.bin')
    seamed(p.d.ctx).appendFailure = enospc()
    expect(await p.d.ctx.networkTransfer.run(failed.ticket)).toMatchObject({ state: 'failed' })
    const closed = { ...NOTHING, committed: 1, cancelled: 1, failed: 1, stagingTtlMs: DEFAULT_TERM }
    for (const ctx of p.peers()) expect(await ctx.networkTransfer.overview()).toEqual(closed)
  })

  it('count the bytes a live copy staged, and those of them past the staging term', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096, stagingTtlMs: 1000 })
    await p.write('a.bin', randomBytes(10_000))
    // One chunk lands and the next one fails, so the copy pauses on its staging.
    p.wire.respond = async (chunk, next) => {
      if (offsetOf(chunk) === 4096) throw new Error('connection reset')
      return await next()
    }
    const record = await request(p)
    expect(await p.d.ctx.networkTransfer.run(record.ticket))
      .toMatchObject({ state: 'authorized', paused: { reason: 'source-unavailable' } })
    expect(await p.d.ctx.networkTransfer.overview()).toEqual({ ...NOTHING, authorized: 1, stagingBytes: 4096, stagingTtlMs: 1000 })
    // The source stages nothing of it.
    expect(await p.rig.ctx.networkTransfer.overview()).toEqual({ ...NOTHING, authorized: 1, pins: 1, stagingTtlMs: DEFAULT_TERM })
    // The manifest outlives the term: every staged byte is past it.
    vi.setSystemTime(NOW + 600_000)
    const manifest = join(p.d.home, 'network-transfer', record.transferId, 'manifest.json')
    const past = new Date(NOW + 600_000 - 1000)
    await utimes(manifest, past, past)
    const stale = { ...NOTHING, authorized: 1, stagingBytes: 4096, expiredStagingBytes: 4096, stagingTtlMs: 1000 }
    expect(await p.d.ctx.networkTransfer.overview()).toEqual(stale)
    // The pass fails the transfer as `staging-expired`, and the staging goes with it.
    const expired = settled(p.wire, p.rig.rootId, 'failed')
    await p.d.ctx.networkTransfer.sweep()
    await expired
    expect(await p.d.ctx.networkTransfer.overview()).toEqual({ ...NOTHING, failed: 1, stagingTtlMs: 1000 })
    expect(await p.rig.ctx.networkTransfer.overview()).toEqual({ ...NOTHING, failed: 1, stagingTtlMs: DEFAULT_TERM })
  })

  it('keep the figures of the records across a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair({ chunkBytes: 4096 })
    await p.write('a.bin', randomBytes(5000))
    const done = await request(p)
    expect((await p.d.ctx.networkTransfer.run(done.ticket)).state).toBe('committed')
    const cancelled = await request(p, 'b.bin', 'a.bin')
    p.wire.respond = async (chunk, next) => {
      if (offsetOf(chunk) === 0) await p.d.ctx.networkTransfer.cancel(cancelled.transferId)
      return await next()
    }
    expect((await p.d.ctx.networkTransfer.run(cancelled.ticket)).state).toBe('cancelled')
    // A managed start hands the restarted node its admission decision again, so it enrols with the root at boot.
    const managed = (ctx: Context): void => {
      ctx.provide('networkHost', {
        hostAccountId: 'uid:2000',
        launch: 'managed',
        slot: {
          networkId: p.rig.networkId, rootId: p.rig.rootId, rootKey: p.rig.root.publicKey,
          controlOrigin: p.rig.origin, admission: p.decision,
        },
      })
    }
    const back = await restart(p.d.home, { ...p.d.options, bind: managed })
    p.wire.serve(p.who.nodeId, originOf(back))
    for (const ctx of [p.rig.ctx, back]) {
      expect(await ctx.networkTransfer.overview()).toEqual({ ...NOTHING, committed: 1, cancelled: 1, stagingTtlMs: DEFAULT_TERM })
    }
  })
})
