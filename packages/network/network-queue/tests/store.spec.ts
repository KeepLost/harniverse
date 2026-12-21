/**
 * What an open finds in the medium: arrival numbers recovered from the records, an interrupted publish or sweep
 * reconciled away, and a malformed record refused.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { identity } from '../../network-governance/tests/harness.ts'
import { NOW, boot as harnessBoot, cleanup, grantRule, rooted, stored, temporary, type BootOptions } from './harness.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** Rewrite the stored unit of one closed home before its next open. */
async function restart(home: string, document: unknown): Promise<Awaited<ReturnType<typeof boot>>> {
  const prior = contexts.find(ctx => ctx.baseUrl === `${pathToFileURL(home).href}/`)
  await prior?.fiber.dispose()
  await mkdir(join(home, 'storages'), { recursive: true })
  await writeFile(join(home, 'storages', 'network_queue.json'), JSON.stringify(document, null, 2))
  return await boot(home)
}

const contexts: Awaited<ReturnType<typeof boot>>[] = []

/** Boot one home and remember the context so a restart can close it first. */
async function boot(home: string, options: BootOptions = {}): Promise<Awaited<ReturnType<typeof harnessBoot>>> {
  const ctx = await harnessBoot(home, options)
  contexts.push(ctx)
  return ctx
}

describe('what an open reconciles', () => {
  it('removes an uncommitted message and the sender ids that resolve to nothing, and recovers the arrival numbers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const home = await temporary('network-queue-seeded-')
    const first = await boot(home)
    const status = await first.networkAuthority.create({ hosts: [] })
    if (status.networkId === undefined || status.rootId === undefined) throw new Error('registering the root left no network')
    await grantRule(first, status.rootId)
    const registered = await first.networkAuthority.command({ type: 'queue.register', queueId: 'orders', basis: 'root', approvals: [] })
    if (!registered.ok) throw new Error(registered.rejection.detail)
    const networkId = status.networkId
    const rootId = status.rootId
    const childId = identity().nodeId
    const key = `${networkId}/${rootId}/orders`
    const queueRef = { networkId, brokerId: rootId, queueId: 'orders' }
    const { queueRef: _ref, ...fields } = { queueRef, messageId: 'committed', sender: rootId, target: 'subscribers', body: 'kept' }
    const delivery = { recipientId: rootId, path: [], state: 'pending', at: NOW }
    const message = (messageId: string, offset: number): unknown => ({
      ...fields, messageId, senderPath: [], offset, acceptedAt: NOW, deliverUntil: NOW + 60_000, deliveries: [delivery],
    })
    const id = (offset: number, digest: string) => ({ offset, digest })
    const ctx = await restart(home, {
      'unit': { name: 'network_queue', version: 1 },
      global: null,
      tables: {
        queues: { [key]: { queueRef, deliverMs: 60_000, createdAt: NOW, nextOffset: 1, bytes: 4 } },
        messages: { [`${key}#0`]: message('committed', 0), [`${key}#1`]: message('interrupted', 1), [`${key}#2`]: message('interrupted-too', 2) },
        message_ids: {
          [`${key}@${rootId}@committed`]: id(0, 'AAAA'),
          [`${key}@${rootId}@interrupted`]: id(1, 'BBBB'),
          [`${key}@${rootId}@swept`]: id(3, 'CCCC'),
          [`${networkId}/${childId}/elsewhere@${childId}@other`]: id(9, 'DDDD'),
        },
        inbox: {
          [`${key}#0@${rootId}`]: { seq: 3, queueRef, offset: 0, messageId: 'committed', sender: rootId, body: 'kept', receivedAt: NOW, state: 'pending' },
        },
        subscriptions: { [`${key}@${rootId}`]: { queueRef, subscriberId: rootId, path: [], subscribedAt: NOW, sessionId: 'session-1' } },
        audits: { '5': { seq: 5, caller: rootId, queueRef, fromOffset: 0, toOffset: 0, reason: 'earlier', at: NOW, outcome: 'granted', count: 0 } },
        cursors: {},
      },
    })
    expect(await ctx.networkQueue.createQueue('orders')).toEqual(queueRef)
    const document = await stored(home)
    expect(Object.keys(document.tables.messages ?? {})).toEqual([`${key}#0`])
    expect(Object.keys(document.tables.message_ids ?? {})).toEqual([`${key}@${rootId}@committed`, `${networkId}/${childId}/elsewhere@${childId}@other`])
    await ctx.networkQueue.publish(queueRef, { messageId: 'fresh', body: 'new' })
    await ctx.networkQueue.flush()
    expect(Object.values((await stored(home)).tables.inbox ?? {}).map(entry => (entry as { seq: number }).seq).sort()).toEqual([3, 4])
    expect((await ctx.networkQueue.auditRead(queueRef, { fromOffset: 0, toOffset: 1, reason: 'after the open' })).audit).toMatchObject({ count: 2 })
    expect(Object.keys((await stored(home)).tables.audits ?? {})).toEqual(['5', '6'])
  })
})

describe('a damaged medium', () => {
  it('is refused at the open instead of read as an empty domain', async () => {
    const home = await temporary('network-queue-seeded-')
    const first = await boot(home)
    await first.networkAuthority.create({ hosts: [] })
    await expect(restart(home, { unit: { name: 'network_queue', version: 1 }, global: null, tables: { messages: { 'x#0': { foo: 1 } } } })).rejects.toThrow(/network_queue.*does not match its schema/)
    expect(JSON.parse(await readFile(join(home, 'storages', 'network_queue.json'), 'utf8'))).toMatchObject({ tables: { messages: { 'x#0': { foo: 1 } } } })
  })

  it('is refused at the open when a copy counts its failed attempts in anything but a natural number', async () => {
    const home = await temporary('network-queue-seeded-')
    const first = await boot(home)
    const status = await first.networkAuthority.create({ hosts: [] })
    if (status.networkId === undefined || status.rootId === undefined) throw new Error('registering the root left no network')
    const message = { offset: 0, messageId: 'committed', sender: status.rootId, senderPath: [], target: 'subscribers', body: 'kept', acceptedAt: NOW, deliverUntil: NOW + 60_000 }
    const delivery = { recipientId: status.rootId, path: [], state: 'pending', at: NOW, failures: -1 }
    await expect(restart(home, { unit: { name: 'network_queue', version: 1 }, global: null, tables: { messages: { 'x#0': { ...message, deliveries: [delivery] } } } }))
      .rejects.toThrow(/network_queue.*does not match its schema/)
  })

  it('is skipped by the delivery pass once its queue record is gone', async () => {
    const rig = await rooted({ births: true })
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'orphan', body: 'no queue record' })
    const domain = rig.ctx.storageDomain.get('network_queue')
    if (domain === undefined) throw new Error('the domain is not open')
    await domain.table('queues').delete(`${rig.networkId}/${rig.rootId}/orders`)
    await expect(queue.flush()).resolves.toBeUndefined()
    expect(await queue.readInbox()).toEqual([])
    expect(Object.keys((await stored(rig.home)).tables.messages ?? {})).toHaveLength(1)
  })

  it('pulls nothing from a queue nobody published to', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('empty')
    await queue.subscribe(ref)
    expect(await queue.pull(ref, 0)).toEqual({ entries: [], through: 0 })
    await expect(queue.auditRead(ref, { fromOffset: 0, toOffset: 0, reason: 'empty' })).rejects.toMatchObject({ reason: 'INVALID_COMMAND' })
  })
})
