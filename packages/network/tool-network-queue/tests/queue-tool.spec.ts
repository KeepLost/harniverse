/** The network queue tool over a scripted queue service: every operation, the fields it needs, refusals, rendering, and registration. */

import { afterEach, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { NetworkError, type NetworkId, type NetworkNodeId } from '@deepseek-ai/dsh-network-governance'
import type { InboxEntry, QueueAuditPage, QueueRef } from '@deepseek-ai/dsh-network-queue'
import { cleanup, rig as boot, ScriptedQueue } from './harness.ts'

afterEach(cleanup)

const NETWORK = '5b0a9c4e-1111-4222-8333-444455556666'
const BROKER = '5b0a9c4e-2222-4222-8333-444455556666'
const SIBLING = '5b0a9c4e-3333-4222-8333-444455556666'
const RULE = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const NOW = 1_800_000_000_000

const NETWORK_ID = brandString<NetworkId>(NETWORK)
const BROKER_ID = brandString<NetworkNodeId>(BROKER)
const SIBLING_ID = brandString<NetworkNodeId>(SIBLING)

/** The queue every operation but `create` and `readInbox` names. */
const REF: QueueRef = { networkId: NETWORK_ID, brokerId: BROKER_ID, queueId: 'orders' }
/** The same queue as the model names it. */
const QUEUE = { networkId: NETWORK, brokerId: BROKER, queueId: 'orders' }
/** The same queue as the network writes it. */
const KEY = `${NETWORK}/${BROKER}/orders`

it('registers a queue with the options the model named and reports what the service registered', async () => {
  const queue = new ScriptedQueue()
  queue.answers.push(REF)
  const scene = await boot({ scripted: queue })
  const result = await scene.call({ operation: 'create', queueId: 'orders', deliverMs: 60_000, basis: RULE })
  expect(queue.calls).toEqual([{ method: 'createQueue', args: ['orders', { deliverMs: 60_000, basis: RULE }] }])
  expect(result).toMatchObject({ isError: false, value: { operation: 'create', ...QUEUE } })
  expect(result.text).toBe(`Registered queue orders, brokered by this instance (${BROKER}) in network ${NETWORK}.`)
  queue.answers.push({ ...REF, queueId: 'plain' })
  await scene.call({ operation: 'create', queueId: 'plain' })
  expect(queue.calls.at(-1)?.args).toEqual(['plain', {}])
})

it('closes a queue for the reason the model gave', async () => {
  const queue = new ScriptedQueue()
  const scene = await boot({ scripted: queue })
  const result = await scene.call({ operation: 'close', ...QUEUE, reason: 'retired' })
  expect(queue.calls).toEqual([{ method: 'closeQueue', args: [REF, 'retired'] }])
  expect(result).toMatchObject({ isError: false, value: { operation: 'close', ...QUEUE } })
  expect(result.text).toBe(`Closed queue ${KEY}: publishing to it stopped, and its log and audit records stay.`)
})

it('publishes a message as this instance, to one instance or to every subscriber', async () => {
  const queue = new ScriptedQueue()
  queue.answers.push({ offset: 3 }, { offset: 4 })
  const scene = await boot({ scripted: queue })
  const aimed = await scene.call({ operation: 'publish', ...QUEUE, messageId: 'm1', body: 'for you', target: SIBLING, deliverUntil: NOW })
  expect(queue.calls[0]?.args).toEqual([REF, {
    messageId: 'm1', target: { kind: 'instance', id: SIBLING }, body: 'for you', deliverUntil: NOW,
  }])
  expect(aimed).toMatchObject({ isError: false, value: { operation: 'publish', ...QUEUE, messageId: 'm1', offset: 3 } })
  expect(aimed.text).toBe(`Published m1 to queue ${KEY} at offset 3.`)
  const broadcast = await scene.call({ operation: 'publish', ...QUEUE, messageId: 'm2', body: 'to all' })
  expect(queue.calls[1]?.args).toEqual([REF, { messageId: 'm2', body: 'to all' }])
  expect(broadcast.text).toBe(`Published m2 to queue ${KEY} at offset 4.`)
})

it('reads the inbox from where the model asked to continue and renders each message with its place and state', async () => {
  const inbox: InboxEntry[] = [
    { seq: 1, queueRef: REF, offset: 0, messageId: 'm1', sender: BROKER_ID, body: 'hello', receivedAt: NOW, state: 'injected' },
    { seq: 2, queueRef: REF, offset: 5, messageId: 'm2', sender: SIBLING_ID, body: 'too late', receivedAt: NOW, state: 'skipped', skipReason: 'expired' },
    { seq: 3, queueRef: REF, offset: 6, messageId: 'm3', sender: BROKER_ID, body: 'still waiting', receivedAt: NOW, state: 'pending' },
  ]
  const queue = new ScriptedQueue()
  queue.answers.push(inbox, [])
  const scene = await boot({ scripted: queue })
  const result = await scene.call({ operation: 'readInbox', after: 1, limit: 3 })
  expect(queue.calls[0]?.args).toEqual([{ after: 1, limit: 3 }])
  expect(result.value).toEqual({
    operation: 'readInbox',
    inbox: [
      { ...QUEUE, seq: 1, offset: 0, messageId: 'm1', sender: BROKER, body: 'hello', receivedAt: NOW, state: 'injected' },
      { ...QUEUE, seq: 2, offset: 5, messageId: 'm2', sender: SIBLING, body: 'too late', receivedAt: NOW, state: 'skipped', skipReason: 'expired' },
      { ...QUEUE, seq: 3, offset: 6, messageId: 'm3', sender: BROKER, body: 'still waiting', receivedAt: NOW, state: 'pending' },
    ],
  })
  expect(result.text).toBe([
    'Inbox: 3 messages.',
    `#1 ${KEY} @0 from ${BROKER} (injected):\nhello`,
    `#2 ${KEY} @5 from ${SIBLING} (skipped: expired):\ntoo late`,
    `#3 ${KEY} @6 from ${BROKER} (pending):\nstill waiting`,
  ].join('\n'))
  const empty = await scene.call({ operation: 'readInbox' })
  expect(queue.calls[1]?.args).toEqual([{}])
  expect(empty.value).toEqual({ operation: 'readInbox', inbox: [] })
  expect(empty.text).toBe('The inbox holds no messages in that range.')
})

it('acknowledges everything below the offset the model named', async () => {
  const queue = new ScriptedQueue()
  queue.answers.push(4)
  const scene = await boot({ scripted: queue })
  const result = await scene.call({ operation: 'ack', ...QUEUE, through: 4 })
  expect(queue.calls).toEqual([{ method: 'ack', args: [REF, 4] }])
  expect(result).toMatchObject({ isError: false, value: { operation: 'ack', ...QUEUE, through: 4 } })
  expect(result.text).toBe(`Acknowledgement cursor on queue ${KEY} now stands at 4: everything below it is accounted for and is not delivered again.`)
})

it('audits one range of the log for the reason the model gave', async () => {
  const page: QueueAuditPage = {
    entries: [
      { offset: 0, sender: BROKER_ID, messageId: 'm1', target: 'subscribers', body: 'hello', acceptedAt: NOW, deliverUntil: NOW + 60_000 },
      { offset: 1, sender: SIBLING_ID, messageId: 'm2', target: { kind: 'instance', id: BROKER_ID }, body: 'for you', acceptedAt: NOW, deliverUntil: NOW + 60_000 },
    ],
    audit: { caller: BROKER_ID, reason: 'monthly review', at: NOW, fromOffset: 0, toOffset: 63, count: 2 },
  }
  const queue = new ScriptedQueue()
  queue.answers.push(page, { entries: [], audit: { ...page.audit, count: 0, toOffset: 9 } })
  const scene = await boot({ scripted: queue })
  const result = await scene.call({ operation: 'audit', ...QUEUE, fromOffset: 0, toOffset: 63, reason: 'monthly review' })
  expect(queue.calls[0]?.args).toEqual([REF, { fromOffset: 0, toOffset: 63, reason: 'monthly review' }])
  expect(result.value).toEqual({
    operation: 'audit',
    ...QUEUE,
    entries: [
      { offset: 0, messageId: 'm1', sender: BROKER, target: 'subscribers', body: 'hello', acceptedAt: NOW, deliverUntil: NOW + 60_000 },
      { offset: 1, messageId: 'm2', sender: SIBLING, target: BROKER, body: 'for you', acceptedAt: NOW, deliverUntil: NOW + 60_000 },
    ],
    audit: { caller: BROKER, reason: 'monthly review', at: NOW, fromOffset: 0, toOffset: 63, count: 2 },
  })
  expect(result.text).toBe([
    `Audit of queue ${KEY}, offsets 0 to 63: 2 messages, read by ${BROKER} for "monthly review".`,
    `@0 m1 from ${BROKER} to every subscriber, accepted ${String(NOW)}, delivers until ${String(NOW + 60_000)}:\nhello`,
    `@1 m2 from ${SIBLING} to ${BROKER}, accepted ${String(NOW)}, delivers until ${String(NOW + 60_000)}:\nfor you`,
  ].join('\n'))
  const empty = await scene.call({ operation: 'audit', ...QUEUE, fromOffset: 0, toOffset: 9, reason: 'monthly review' })
  expect(empty.text).toBe(`Audit of queue ${KEY}, offsets 0 to 9: 0 messages, read by ${BROKER} for "monthly review".`)
})

// ---- Refusals and faults ----

it('names the field an operation needs and calls nothing when one is missing', async () => {
  const queue = new ScriptedQueue()
  const scene = await boot({ scripted: queue })
  const missing: ReadonlyArray<[Record<string, unknown>, string]> = [
    [{ operation: 'create' }, 'queueId'],
    [{ operation: 'create', queueId: '' }, 'queueId'],
    [{ operation: 'close', brokerId: BROKER, queueId: 'orders' }, 'networkId'],
    [{ operation: 'close', networkId: NETWORK, queueId: 'orders' }, 'brokerId'],
    [{ operation: 'close', networkId: NETWORK, brokerId: BROKER }, 'queueId'],
    [{ operation: 'close', ...QUEUE, reason: '' }, 'reason'],
    [{ operation: 'publish', ...QUEUE, body: 'hello' }, 'messageId'],
    [{ operation: 'publish', ...QUEUE, messageId: 'm1' }, 'body'],
    [{ operation: 'ack', ...QUEUE }, 'through'],
    [{ operation: 'audit', ...QUEUE, toOffset: 3, reason: 'review' }, 'fromOffset'],
    [{ operation: 'audit', ...QUEUE, fromOffset: 0, reason: 'review' }, 'toOffset'],
    [{ operation: 'audit', ...QUEUE, fromOffset: 0, toOffset: 3 }, 'reason'],
  ]
  for (const [args, field] of missing) {
    const result = await scene.call(args)
    expect(result).toMatchObject({ isError: true, text: `Error: network_queue: ${String(args.operation)} needs ${field}` })
  }
  expect(queue.calls).toEqual([])
})

it('answers an error naming the queue service when the composition mounts none', async () => {
  const scene = await boot()
  const result = await scene.call({ operation: 'readInbox' })
  expect(result).toEqual({
    isError: true,
    text: 'Error: network_queue: the network queue service is not mounted in this composition',
    message: 'network_queue: the network queue service is not mounted in this composition',
    value: undefined,
  })
})

it("reports the network's refusal with its reason and detail and lets a service defect through unchanged", async () => {
  const queue = new ScriptedQueue()
  queue.answers.push(new NetworkError('NOT_FOUND', 'unknown queue'), new Error('network-queue: the store is not open'))
  const scene = await boot({ scripted: queue })
  const refused = await scene.call({ operation: 'publish', ...QUEUE, messageId: 'm1', body: 'hello' })
  expect(refused.text).toBe('Error: network_queue: NOT_FOUND — unknown queue')
  const defect = await scene.call({ operation: 'readInbox' })
  expect(defect.text).toBe('Error: network-queue: the store is not open')
})

// ---- Registration and presentation ----

it('validates its arguments through the schema and presents generic cards', async () => {
  const queue = new ScriptedQueue()
  const scene = await boot({ scripted: queue })
  const missing = await scene.call({ queueId: 'orders' })
  expect(missing.isError).toBe(true)
  expect(queue.calls).toEqual([])
  const tool = scene.ctx.tools.get('network_queue')
  expect(tool).toBeDefined()
  expect(tool?.description).toContain("Operate the message queues of this instance's network, as this instance")
  const parameters = tool?.parameters as unknown as { properties: Record<string, { enum?: string[]; type?: string }> }
  expect(parameters.properties.operation?.enum).toEqual(['create', 'close', 'publish', 'readInbox', 'ack', 'audit'])
  expect(Object.keys(parameters.properties)).toEqual([
    'operation', 'queueId', 'networkId', 'brokerId', 'deliverMs', 'basis', 'reason', 'messageId', 'body', 'target',
    'deliverUntil', 'after', 'limit', 'through', 'fromOffset', 'toOffset',
  ])
  expect(parameters.properties.brokerId?.type).toBe('string')
  expect(tool?.presentCall?.({ operation: 'publish', ...QUEUE, body: 'hello', messageId: 'm1' })).toEqual({
    card: 'generic', title: 'network_queue: publish', rawInput: JSON.stringify({ ...QUEUE, body: 'hello', messageId: 'm1' }),
  })
  expect(tool?.presentResult?.({ operation: 'readInbox' }, { content: [], isError: false })).toEqual({ card: 'generic' })
})

it('registers its usage policy as a prompt section after the network tools', async () => {
  const scene = await boot()
  scene.ctx.systemPrompt.section({ name: 'test:before', order: 119, text: 'before' })
  scene.ctx.systemPrompt.section({ name: 'test:after', order: 121, text: 'after' })
  const sections = (await scene.ctx.systemPrompt.assemble()).sections
  const names = sections.map(section => section.name)
  expect(names.slice(names.indexOf('test:before'), names.indexOf('test:after') + 1)).toEqual([
    'test:before', 'tool:network_queue', 'test:after',
  ])
  expect(sections.find(section => section.name === 'tool:network_queue')?.text).toBe(
    'Use the network_queue tool ONLY when the user explicitly asks to work with the message queues of this instance\'s network: '
    + 'register or close a queue, publish a message to one, read what this instance received, acknowledge it, or audit a queue\'s log. '
    + 'Name the queue the user named, publish only what the user asked to send, and report a refusal as it stands instead of working around it.',
  )
})

it('unregisters the tool and its policy with its fiber', async () => {
  const scene = await boot()
  expect(scene.ctx.tools.get('network_queue')).toBeDefined()
  await scene.fiber.dispose()
  expect(scene.ctx.tools.get('network_queue')).toBeUndefined()
  expect((await scene.ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:network_queue')).toBe(false)
})

it('takes its model-facing name from the configuration', async () => {
  const scene = await boot({ scripted: new ScriptedQueue(), config: { toolName: 'queues' } })
  expect(scene.ctx.tools.get('queues')).toBeDefined()
  expect(scene.ctx.tools.get('network_queue')).toBeUndefined()
  const section = (await scene.ctx.systemPrompt.assemble()).sections.find(entry => entry.name === 'tool:queues')
  expect(section?.text).toContain('Use the queues tool ONLY when the user explicitly asks')
  const result = await scene.call({ operation: 'create' })
  expect(result.text).toBe('Error: queues: create needs queueId')
})
