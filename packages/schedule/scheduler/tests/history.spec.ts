import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { runPage } from '../src/history.ts'
import { schedulerDomainSpec } from '../src/spec.ts'
import type { ScheduleRun } from '../src/types.ts'

it('pages legacy runs newest first, breaking ties across a restart and a concurrent insert', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-history-'))
  const ctx = new Context()
  try {
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    const legacy = {
      ...schedulerDomainSpec,
      version: 0,
      tables: {
        ...schedulerDomainSpec.tables,
        runs: StorageDomain.domainTable<string, ScheduleRun>(schedulerDomainSpec.tables.runs.valueSchema),
      },
    }
    const domain = await ctx.storageDomain.open(legacy)
    const rows = domain.table('runs')
    const run = (id: string, attemptedAt: number): ScheduleRun => ({
      id, scheduleId: 's', attemptedAt, dueAt: 1, status: 'succeeded',
      ownerSessionId: SessionId('owner'), targetSessionId: SessionId('target'),
    })
    const newest = run('04b2f697-0b04-4fc0-b0d4-2d7f50068c13', 9)
    const ties = Array.from({ length: 9 }, (_, i) => run(`r${i}`, 8))
    for (const row of [...ties, newest]) await rows.put(row.id, row)
    await rows.put('other', { ...run('other', 10), scheduleId: 'other' })
    await domain.close()
    const table = (await ctx.storageDomain.open(schedulerDomainSpec)).table('runs')
    expect(runPage(table, 'empty')).toEqual({ runs: [], hasMore: false })
    const snapshots = vi.spyOn(table, 'entries')
    const first = runPage(table, 's')
    expect(first).toEqual({ runs: [newest, ...ties.slice(5).reverse()], hasMore: true, cursor: 'r5' })
    await table.put('later', run('later', 11))
    expect(runPage(table, 's', first.cursor)).toEqual({ runs: ties.slice(0, 5).reverse(), hasMore: false })
    expect(runPage(table, 's', 'r0')).toEqual({ runs: [], hasMore: false })
    expect(() => runPage(table, 's', 'other')).toThrow(/cursor/)
    expect(snapshots).not.toHaveBeenCalled()
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
