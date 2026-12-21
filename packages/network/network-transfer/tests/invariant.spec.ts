/**
 * The invariant companion: every transfer record the domain holds or announces is keyed by the transfer id it carries.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as Invariant from '../src/invariant.ts'
import { boot, cleanup, NOW, temporary } from './harness.ts'
import { pair } from './support/pair.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** One change event of the network transfer domain. */
function changed(table: string, key: string, value: unknown, operation: 'put' | 'deleted' = 'put'): object {
  return { domain: 'network_transfer', table, key, operation, value }
}

describe('invariant companion', () => {
  it('registers under the package name, reserves it, and releases it when disposed', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(InvariantRegistry, { enabled: true })
      const companion = ctx.plugin(Invariant)
      await expect(companion.await()).resolves.toBeDefined()
      await expect(ctx.plugin(Invariant).await()).rejects.toThrow(/already registered/)
      await companion.dispose()
      await expect(ctx.plugin(Invariant).await()).resolves.toBeDefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('checks every transfer record the open domain holds and every one it announces', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const p = await pair()
    await p.write('a.bin', Buffer.from('abc'))
    const record = await p.request()
    await p.rig.ctx.plugin(InvariantRegistry, { enabled: true })
    const companion = p.rig.ctx.plugin(Invariant)
    await expect(companion.await()).resolves.toBeDefined()
    const announce = (event: object): void => {
      p.rig.ctx.emit('domain/changed', event as never)
    }
    expect(() => { announce(changed('transfers', record.transferId, record)) }).not.toThrow()
    expect(() => { announce(changed('transfers', 'elsewhere', record)) }).toThrow(/is keyed by another id than the one it carries/)
    expect(() => { announce(changed('transfers', record.transferId, { foo: 1 })) }).toThrow(/is not a transfer record/)
    expect(() => { announce(changed('other', record.transferId, { foo: 1 })) }).not.toThrow()
    expect(() => { announce({ domain: 'other', table: 'transfers', key: record.transferId, operation: 'put', value: { foo: 1 } }) }).not.toThrow()
    expect(() => { announce(changed('transfers', record.transferId, { foo: 1 }, 'deleted')) }).not.toThrow()
  })

  it('holds nothing against a home whose domain nothing ever wrote', async () => {
    const ctx = await boot(await temporary())
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const companion = ctx.plugin(Invariant)
    await expect(companion.await()).resolves.toBeDefined()
  })
})
