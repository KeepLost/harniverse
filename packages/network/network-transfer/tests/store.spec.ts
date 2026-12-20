/**
 * The durable records of the transfer domain: what one open finds and refuses, and the record handle the service
 * writes through.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetworkError } from '@deepseek-ai/dsh-network-governance'
import { boot, cleanup, NOW, stored, temporary, type Rig } from './harness.ts'
import { pair } from './support/pair.ts'
import { TransferStore } from '../src/store.ts'
import type { TransferRecord } from '../src/types.ts'

const UNKNOWN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' as TransferRecord['transferId']

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** Dispose the transfer plugin's row of one booted home, so its domain is free again. */
async function releaseTransferRow(rig: Rig): Promise<void> {
  const row = [...rig.ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-network-transfer')
  if (row?.fiber === undefined) throw new Error('the transfer row has no fiber')
  await row.fiber.dispose()
}

describe('the transfer domain', () => {
  it('opens over a booted home once the service let go of it, answers its records, and closes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair()
    await p.write('a.bin', Buffer.from('abc'))
    const record = await p.request()
    const service = p.rig.ctx.networkTransfer
    await releaseTransferRow(p.rig)
    await expect(service.status(record.transferId)).rejects.toThrow('network-transfer: the store is not open')
    const store = await TransferStore.open(p.rig.ctx)
    expect(store.records().size).toBe(1)
    expect(store.record(record.transferId)).toEqual(record)
    expect(() => store.record(UNKNOWN)).toThrow(NetworkError)
    await store.close()
    expect(Object.keys((await stored(p.rig.home)).tables.transfers ?? {})).toEqual([record.transferId])
    expect(Object.keys((await stored(p.d.home)).tables.transfers ?? {})).toEqual([record.transferId])
  })

  it('refuses to mount over a record that does not parse, instead of reading it as no transfer', async () => {
    const home = await temporary()
    await mkdir(join(home, 'storages'), { recursive: true })
    const unit = { name: 'network_transfer', version: 1 }
    await writeFile(join(home, 'storages', 'network_transfer.json'), JSON.stringify({
      unit, global: null, tables: { transfers: { [UNKNOWN]: { transferId: UNKNOWN, state: 'paused' } } },
    }))
    await expect(boot(home)).rejects.toMatchObject({ code: 'invalid-record' })
    await writeFile(join(home, 'storages', 'network_transfer.json'), JSON.stringify({ unit, global: null, tables: { transfers: {} } }))
    const ctx = await boot(home)
    await expect(ctx.networkTransfer.status(UNKNOWN)).rejects.toMatchObject({ reason: 'NOT_FOUND' })
  })
})
