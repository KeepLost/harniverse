/**
 * The invariant companion: every inbox entry the domain holds or announces is keyed by the queue and offset it carries and by
 * this home as its recipient. A file named for invariants owns its registry; every other suite gets the companion from the test host.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import type { NetworkNodeId } from '@deepseek-ai/dsh-network-governance'
import * as Invariant from '../src/invariant.ts'
import { inboxKey, queueKey } from '../src/wire.ts'
import { boot, cleanup, rooted, temporary } from './harness.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** One change event of the network queue domain. */
function changed(table: string, key: string, value: unknown): object {
  return { domain: 'network_queue', table, key, operation: 'put', value }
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

  it('checks every inbox entry the open domain holds and every one it announces', async () => {
    const rig = await rooted()
    await rig.ctx.plugin(InvariantRegistry, { enabled: true })
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'm1', body: 'kept' })
    await queue.flush()
    const companion = rig.ctx.plugin(Invariant)
    await expect(companion.await()).resolves.toBeDefined()
    const entry = (await queue.readInbox())[0]
    if (entry === undefined) throw new Error('the inbox is empty')
    const key = inboxKey(queueKey(ref), entry.offset, rig.rootId)
    const announce = (event: object): void => {
      rig.ctx.emit('domain/changed', event as never)
    }
    expect(() => { announce(changed('inbox', key, entry)) }).not.toThrow()
    expect(() => { announce(changed('inbox', key, { foo: 1 })) }).toThrow(/is not an inbox entry/)
    expect(() => { announce(changed('inbox', inboxKey(queueKey(ref), 9, rig.rootId), entry)) }).toThrow(/does not name the queue, offset, and recipient it carries/)
    expect(() => { announce(changed('inbox', key, { ...entry, queueRef: { ...ref, queueId: 'elsewhere' } })) }).toThrow(/does not name the queue, offset, and recipient it carries/)
    expect(() => { announce(changed('messages', key, { foo: 1 })) }).not.toThrow()
    expect(() => { announce({ domain: 'other', table: 'inbox', key, operation: 'put', value: { foo: 1 } }) }).not.toThrow()
    expect(() => { announce({ domain: 'network_queue', table: 'inbox', key, operation: 'deleted' }) }).not.toThrow()
    await queue.publish(ref, { messageId: 'm2', body: 'announced' })
    await queue.flush()
    expect(await queue.readInbox()).toHaveLength(2)
  })

  it('fails an inbox entry written while no network is registered, and holds nothing against a closed domain', async () => {
    const home = await temporary()
    const ctx = await boot(home)
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const companion = ctx.plugin(Invariant)
    await expect(companion.await()).resolves.toBeDefined()
    const key = inboxKey(queueKey({ networkId: '11111111-1111-4111-8111-111111111111' as never, brokerId: '22222222-2222-4222-8222-222222222222' as never, queueId: 'orders' }), 0, '22222222-2222-4222-8222-222222222222' as NetworkNodeId)
    expect(() => {
      ctx.emit('domain/changed', changed('inbox', key, { foo: 1 }) as never)
    }).toThrow(/was written while no network is registered here/)
    const row = [...ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-network-queue')
    if (row?.fiber === undefined) throw new Error('the queue row has no fiber')
    await row.fiber.dispose()
    await companion.dispose()
    await expect(ctx.plugin(Invariant).await()).resolves.toBeDefined()
  })
})
