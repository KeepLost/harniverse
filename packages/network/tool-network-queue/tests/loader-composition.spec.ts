/**
 * The network queue tool booted through the real Loader beside the real queue service: the model-visible output
 * across a queue's life, its name from the row, and unloading.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { composition, cleanup, rooted, run, temporary } from './harness.ts'

afterEach(cleanup)

/** The stored document of one home's network queue domain, as the JSON backend wrote it. */
async function stored(home: string): Promise<{ tables: Record<string, Record<string, unknown>> }> {
  return JSON.parse(await readFile(join(home, 'storages', 'network_queue.json'), 'utf8')) as {
    tables: Record<string, Record<string, unknown>>
  }
}

/** Whether the assembled prompt carries the section of one name. */
async function hasSection(ctx: Parameters<typeof run>[0], name: string): Promise<boolean> {
  return (await ctx.systemPrompt.assemble()).sections.some(section => section.name === name)
}

it('drives a queue through its life as the model sees it, over the real service', async () => {
  const home = await temporary()
  const ctx = await composition(home)
  const { networkId, rootId } = await rooted(ctx)
  const queue = { networkId, brokerId: rootId, queueId: 'orders' }
  const key = `${networkId}/${rootId}/orders`

  const created = await run(ctx, 'network_queue', { operation: 'create', queueId: 'orders', deliverMs: 60_000 })
  expect(created.isError).toBe(false)
  expect(created.text).toBe(`Registered queue orders, brokered by this instance (${rootId}) in network ${networkId}.`)
  expect(created.value).toEqual({ operation: 'create', ...queue })

  const published = await run(ctx, 'network_queue', { operation: 'publish', ...queue, messageId: 'm1', body: 'for the root', target: rootId })
  expect(published.isError).toBe(false)
  expect(published.text).toBe(`Published m1 to queue ${key} at offset 0.`)

  // The row turns the delivery timer off, so the pass that lands the message is the service's own; a message aimed
  // at one instance needs no subscription.
  await ctx.networkQueue.flush()
  const inbox = await run(ctx, 'network_queue', { operation: 'readInbox' })
  expect(inbox.isError).toBe(false)
  expect(inbox.text).toBe(`Inbox: 1 message.\n#1 ${key} @0 from ${rootId} (pending):\nfor the root`)

  const acked = await run(ctx, 'network_queue', { operation: 'ack', ...queue, through: 1 })
  expect(acked.isError).toBe(false)
  expect(acked.text).toBe(`Acknowledgement cursor on queue ${key} now stands at 1: everything below it is accounted for and is not delivered again.`)

  const audited = await run(ctx, 'network_queue', { operation: 'audit', ...queue, fromOffset: 0, toOffset: 63, reason: 'after the first message' })
  expect(audited.isError).toBe(false)
  const [header, entry, body] = audited.text.split('\n')
  expect(header).toBe(`Audit of queue ${key}, offsets 0 to 0: 1 message, read by ${rootId} for "after the first message".`)
  const times = /^@0 m1 from \S+ to \S+, accepted (\d+), delivers until (\d+):$/u.exec(entry ?? '')
  expect(Number(times?.[2]) - Number(times?.[1])).toBe(60_000)
  expect(body).toBe('for the root')

  const closed = await run(ctx, 'network_queue', { operation: 'close', ...queue, reason: 'retired' })
  expect(closed.isError).toBe(false)
  expect(closed.text).toBe(`Closed queue ${key}: publishing to it stopped, and its log and audit records stay.`)
  const refused = await run(ctx, 'network_queue', { operation: 'publish', ...queue, messageId: 'm2', body: 'too late' })
  expect(refused.text).toBe('Error: network_queue: DENIED — the queue is closed')

  const policy = (await ctx.systemPrompt.assemble()).sections.find(section => section.name === 'tool:network_queue')
  expect(policy?.text).toContain('Use the network_queue tool ONLY when the user explicitly asks to work with the message queues')

  const document = await stored(home)
  expect(Object.keys(document.tables.queues ?? {})).toEqual([key])
  expect(Object.keys(document.tables.messages ?? {})).toEqual([`${key}#0`])
  expect(Object.keys(document.tables.inbox ?? {})).toEqual([`${key}#0@${rootId}`])
})

it('takes its name from the row and reports a home with no network as the network refuses it', async () => {
  const ctx = await composition(await temporary(), ['    toolName: queues'])
  expect(ctx.tools.get('queues')).toBeDefined()
  expect(ctx.tools.get('network_queue')).toBeUndefined()
  expect(await hasSection(ctx, 'tool:queues')).toBe(true)
  expect(await hasSection(ctx, 'tool:network_queue')).toBe(false)
  const result = await run(ctx, 'queues', { operation: 'create', queueId: 'orders' })
  expect(result.text).toBe('Error: queues: AUTHORITY_UNAVAILABLE — no network is registered here')
})

it('unloads with its row, taking the tool and its policy away', async () => {
  const ctx = await composition(await temporary())
  expect(ctx.tools.get('network_queue')).toBeDefined()
  expect(await hasSection(ctx, 'tool:network_queue')).toBe(true)
  const row = [...ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-tool-network-queue')
  await row?.fiber?.dispose()
  expect(ctx.tools.get('network_queue')).toBeUndefined()
  expect(await hasSection(ctx, 'tool:network_queue')).toBe(false)
})
