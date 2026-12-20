/**
 * What the broker refuses and why, through the real authority: untrusted parameters, forged senders, spent ids, the
 * size bound, the disk budget, and closed or missing queues.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { remoteErrorOf, type RemoteFailure } from '@deepseek-ai/dsh-typert-protocol'
import { brandString } from '@deepseek-ai/dsh-brand'
import { NetworkError, type NetworkId, type NetworkNodeId, type NetworkPermit, type NetworkRuleId } from '@deepseek-ai/dsh-network-governance'
import { NetworkQueue } from '../src/index.ts'
import { identity } from '../../network-governance/tests/harness.ts'
import { ENVELOPE_MAX_BYTES, ackResource, auditResource, pullResource, publishResource, subscribeResource, unsubscribeResource } from '../src/wire.ts'
import type { QueueRef } from '../src/types.ts'
import { NOW, boot, cleanup, rooted, temporary } from './harness.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** The typed refusal one call raises, as a Remote failure carries it too; throws naming anything else. */
async function refusal(run: () => Promise<unknown>): Promise<{ readonly reason: string; readonly detail: string }> {
  try {
    await run()
  } catch (error) {
    const remote = remoteErrorOf(error)
    if (remote !== undefined) {
      const detail = /^network: [A-Z_]+ \((.*)\)$/u.exec(remote.message)
      return { reason: (remote.details as { readonly reason: string }).reason, detail: detail?.[1] ?? '' }
    }
    if (error instanceof NetworkError) return { reason: error.reason, detail: error.detail }
    throw error
  }
  throw new Error('expected a refusal')
}

describe('what a publisher hands the broker', () => {
  it('refuses a sender that no verified credential names, whatever the envelope says', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    const stranger = identity().nodeId
    const forged = { queueRef: ref, messageId: 'm1', sender: stranger, target: 'subscribers' as const, body: 'forged' }
    expect(await refusal(() => queue.publishOverLink({ envelope: forged }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await refusal(() => queue.publishOverLink({ token: 'not-a-permit' as never, envelope: forged }))).toMatchObject({ reason: 'INVALID_PROOF' })
    const { rootId } = rig
    const elsewhere = await rig.ctx.networkAuthority.authorize({
      actorId: rootId, action: 'queue.publish', targets: [{ kind: 'node', id: rootId }],
      resource: publishResource({ ...forged, sender: rootId, body: 'another message' }), approvals: [],
    })
    if (elsewhere.kind !== 'permit') throw new Error(elsewhere.rejection.detail)
    expect(await refusal(() => queue.publishOverLink({ token: elsewhere.permit, envelope: { ...forged, sender: rootId } }))).toMatchObject({ reason: 'DENIED' })
    const stored = rig.ctx.networkAuthority.snapshot()?.decisions
    expect(stored).toHaveLength(2)
  })

  it('accepts an envelope of exactly the size bound and refuses one byte more, counted in UTF-8', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 60_000 })
    const frame = { queueRef: ref, messageId: 'm1', sender: rig.rootId, target: 'subscribers' as const, body: '', deliverUntil: NOW + 60_000 }
    const budget = ENVELOPE_MAX_BYTES - Buffer.byteLength(JSON.stringify(frame), 'utf8')
    expect(await queue.publish(ref, { messageId: 'm1', body: 'a'.repeat(budget) })).toEqual({ offset: 0 })
    expect(await refusal(() => queue.publish(ref, { messageId: 'm2', body: 'a'.repeat(budget + 1) }))).toMatchObject({ reason: 'INVALID_COMMAND', detail: `the envelope exceeds ${String(ENVELOPE_MAX_BYTES)} serialized bytes` })
    expect(await queue.publish(ref, { messageId: 'm3', body: 'é'.repeat(budget / 2) })).toEqual({ offset: 1 })
    expect(await refusal(() => queue.publish(ref, { messageId: 'm4', body: 'é'.repeat(budget / 2 + 1) }))).toMatchObject({ reason: 'INVALID_COMMAND' })
    expect(await refusal(() => queue.publish(ref, { messageId: 'm5', body: '\u0000'.repeat(Math.ceil(budget / 6) + 1) }))).toMatchObject({ reason: 'INVALID_COMMAND' })
  })

  it('refuses a deadline at or before the commit, and a target the network never registered', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    expect(await refusal(() => queue.publish(ref, { messageId: 'm1', body: 'late', deliverUntil: NOW }))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'deliverUntil lies at or before the time of the commit' })
    const stranger = identity().nodeId
    expect(await refusal(() => queue.publish(ref, { messageId: 'm2', body: 'nowhere', target: { kind: 'instance', id: stranger } }))).toMatchObject({ reason: 'NOT_FOUND', detail: 'the target instance is not a registered node' })
    expect(await refusal(() => queue.auditRead(ref, { fromOffset: 0, toOffset: 0, reason: 'none' }))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'the range starts past the end of the log' })
    expect(await refusal(() => queue.auditRead(ref, { fromOffset: 0, toOffset: 64, reason: 'too wide' }))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'audit must span at most 64 offsets in order' })
  })

  it('answers a repeated message id with its offset and refuses the id with other content', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    expect(await queue.publish(ref, { messageId: 'm1', body: 'once' })).toEqual({ offset: 0 })
    vi.setSystemTime(NOW + 5_000)
    expect(await queue.publish(ref, { messageId: 'm1', body: 'once' })).toEqual({ offset: 0 })
    expect(await refusal(() => queue.publish(ref, { messageId: 'm1', body: 'twice' }))).toMatchObject({ reason: 'OP_ID_CONFLICT', detail: 'the message id was published with other content' })
    expect(await refusal(() => queue.publish(ref, { messageId: 'm1', body: 'once', target: { kind: 'instance', id: rig.rootId } }))).toMatchObject({ reason: 'OP_ID_CONFLICT' })
    expect(await queue.publish(ref, { messageId: 'm2', body: 'once' })).toEqual({ offset: 1 })
    expect(await queue.auditRead(ref, { fromOffset: 0, toOffset: 1, reason: 'count' })).toMatchObject({ audit: { count: 2 } })
  })

  it('refuses a publish past the disk budget without evicting anything, and frees the budget only when retention sweeps', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted({ queue: { diskBudgetBytes: 10, retentionMs: 1_000 } })
    const queue = rig.ctx.networkQueue
    const a = await queue.createQueue('a')
    const b = await queue.createQueue('b')
    expect(await queue.publish(a, { messageId: 'x', body: 'abcde' })).toEqual({ offset: 0 })
    expect(await refusal(() => queue.publish(b, { messageId: 'y', body: 'abcdefgh' }))).toMatchObject({ reason: 'BROKER_FULL', detail: 'the message bodies the broker keeps would exceed the disk budget' })
    expect(await queue.publish(b, { messageId: 'y', body: 'fghij' })).toEqual({ offset: 0 })
    expect(await refusal(() => queue.publish(b, { messageId: 'z', body: 'k' }))).toMatchObject({ reason: 'BROKER_FULL' })
    expect((await queue.auditRead(a, { fromOffset: 0, toOffset: 0, reason: 'kept' })).entries).toHaveLength(1)
    vi.setSystemTime(NOW + 1_000)
    await queue.flush()
    expect(await queue.publish(b, { messageId: 'z', body: 'klmno' })).toEqual({ offset: 1 })
    expect(await refusal(() => queue.auditRead(a, { fromOffset: 0, toOffset: 0, reason: 'gone' }))).toMatchObject({ reason: 'RETENTION_GAP' })
  })
})

describe('what the root is asked to register and close', () => {
  it('refuses to register a queue the root holds no rule for, and a malformed one', async () => {
    const home = await temporary()
    const ctx = await boot(home)
    await ctx.networkAuthority.create({ hosts: [] })
    expect(await refusal(() => ctx.networkQueue.createQueue('orders'))).toMatchObject({ reason: 'DENIED', detail: 'no rule allows this action' })
    expect(await refusal(() => ctx.networkQueue.createQueue('.orders'))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'queueId must start with a letter or digit and continue with letters, digits, dot, underscore, colon, or dash' })
    expect(await refusal(() => ctx.networkQueue.createQueue('orders', { deliverMs: 0 }))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'deliverMs must be a safe integer of at least 1' })
    expect(await refusal(() => ctx.networkQueue.createQueue('orders', { basis: 'self' as never }))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'basis must be a lowercase UUID' })
  })

  it('surfaces the root refusing a registration that rests on a rule nobody issued', async () => {
    const rig = await rooted()
    const basis = brandString<NetworkRuleId>(identity().nodeId)
    expect(await refusal(() => rig.ctx.networkQueue.createQueue('orders', { basis: basis as never }))).toMatchObject({ reason: 'DENIED', detail: 'the named basis does not authorize this request' })
    expect(rig.ctx.networkAuthority.snapshot()?.registrations).toEqual([])
    expect(rig.ctx.storageDomain.get('network_queue')?.table('queues').size).toBe(0)
  })

  it('returns a queue it already brokers, records one the root registered but it did not, and refuses the id of a closed queue', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 5_000 })
    expect(await queue.createQueue('orders', { deliverMs: 9_000 })).toEqual(ref)
    const domain = rig.ctx.storageDomain.get('network_queue')
    if (domain === undefined) throw new Error('the domain is not open')
    await domain.table('queues').delete(`${ref.networkId}/${ref.brokerId}/orders`)
    expect(await queue.createQueue('orders', { deliverMs: 7_000 })).toEqual(ref)
    expect(domain.table('queues').get(`${ref.networkId}/${ref.brokerId}/orders`)).toMatchObject({ deliverMs: 7_000, nextOffset: 0 })
    await queue.closeQueue(ref, 'done')
    expect(await refusal(() => queue.createQueue('orders'))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'the queue id names a closed queue whose log is kept' })
    expect(await refusal(() => queue.closeQueue(ref, 'again'))).toMatchObject({ reason: 'DENIED', detail: 'the queue is already closed' })
  })

  it('stops a closed queue for every caller and keeps its log for the audit that refuses it', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.publish(ref, { messageId: 'm1', body: 'kept' })
    await queue.closeQueue(ref, 'retired')
    expect(rig.ctx.networkAuthority.snapshot()?.registrations).toMatchObject([{ queueId: 'orders', closedRevision: 3 }])
    expect(await refusal(() => queue.publish(ref, { messageId: 'm2', body: 'no' }))).toMatchObject({ reason: 'DENIED', detail: 'the queue is closed' })
    expect(await refusal(() => queue.subscribe(ref))).toMatchObject({ reason: 'DENIED', detail: 'the queue is closed' })
    expect(await refusal(() => queue.pull(ref, 0))).toMatchObject({ reason: 'DENIED', detail: 'the queue is closed' })
    expect(await refusal(() => queue.ack(ref, 0))).toMatchObject({ reason: 'DENIED', detail: 'the queue is closed' })
    expect(await refusal(() => queue.auditRead(ref, { fromOffset: 0, toOffset: 0, reason: 'closed' }))).toMatchObject({ reason: 'NOT_FOUND', detail: 'the queue is closed' })
    expect(await refusal(() => queue.closeQueue(ref, ''))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'reason must be 1 to 1024 characters without control characters' })
  })

  it('answers NOT_FOUND for a queue of another network, an unknown queue, and a queue another instance brokers', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    const stranger = identity().nodeId
    const elsewhere = { ...ref, networkId: brandString<NetworkId>(identity().nodeId) }
    const foreign = { ...ref, brokerId: stranger }
    for (const target of [elsewhere, foreign]) {
      for (const call of [
        () => queue.publish(target, { messageId: 'm', body: 'b' }),
        () => queue.subscribe(target),
        () => queue.pull(target, 0),
        () => queue.ack(target, 0),
        () => queue.auditRead(target, { fromOffset: 0, toOffset: 0, reason: 'r' }),
      ]) {
        expect(await refusal(call)).toMatchObject({ reason: 'NOT_FOUND' })
      }
    }
    expect(await refusal(() => queue.closeQueue(foreign, 'r'))).toMatchObject({ reason: 'DENIED', detail: 'only the broker closes a queue' })
    expect(await refusal(() => queue.closeQueue({ ...ref, networkId: elsewhere.networkId }, 'r'))).toMatchObject({ reason: 'NOT_FOUND', detail: 'the queue belongs to another network' })
    expect(await refusal(() => queue.unsubscribe(foreign))).toMatchObject({ reason: 'DENIED', detail: 'the execution node is not live on an open path' })
    const { rootId } = rig
    const permitFor = async (action: 'queue.read' | 'queue.audit' | 'queue.subscribe', resource: unknown): Promise<NetworkPermit> => {
      const answer = await rig.ctx.networkAuthority.authorize({ actorId: rootId, action, targets: [{ kind: 'node', id: rootId }], resource: resource as never, approvals: [] })
      if (answer.kind !== 'permit') throw new Error(answer.rejection.detail)
      return answer.permit
    }
    const tokens = {
      pull: await permitFor('queue.read', pullResource(foreign, 0)),
      ack: await permitFor('queue.read', ackResource(foreign, 0)),
      audit: await permitFor('queue.audit', auditResource(foreign, 0, 0)),
      subscribe: await permitFor('queue.subscribe', subscribeResource(foreign)),
    }
    const overLink = [
      () => queue.pullOverLink({ token: tokens.pull, queueRef: foreign, after: 0 }),
      () => queue.ackOverLink({ token: tokens.ack, queueRef: foreign, through: 0 }),
      () => queue.auditOverLink({ token: tokens.audit, queueRef: foreign, fromOffset: 0, toOffset: 0, reason: 'r' }),
      () => queue.subscribeOverLink({ token: tokens.subscribe, queueRef: foreign }),
    ]
    for (const call of overLink) expect(await refusal(call)).toMatchObject({ reason: 'NOT_FOUND', detail: 'unknown queue' })
    await queue.unsubscribeOverLink({ token: await permitFor('queue.subscribe', unsubscribeResource(foreign)), queueRef: foreign })
    await expect(queue.unsubscribeOverLink({ token: await permitFor('queue.subscribe', unsubscribeResource(elsewhere)), queueRef: elsewhere })).rejects.toMatchObject({ details: { reason: 'NOT_FOUND' }, message: 'network: NOT_FOUND (the queue belongs to another network)' })
    const domain = rig.ctx.storageDomain.get('network_queue')
    if (domain === undefined) throw new Error('the domain is not open')
    await domain.table('queues').delete(`${ref.networkId}/${ref.brokerId}/orders`)
    const unrecorded = { reason: 'NOT_FOUND', detail: 'this instance does not broker the queue' }
    expect(await refusal(() => queue.publishOverLink({ envelope: { queueRef: ref, messageId: 'm', sender: rootId, target: 'subscribers', body: 'b' } }))).toMatchObject(unrecorded)
    expect(await refusal(async () => queue.pullOverLink({ token: await permitFor('queue.read', pullResource(ref, 0)), queueRef: ref, after: 0 }))).toMatchObject(unrecorded)
    expect(await refusal(async () => queue.ackOverLink({ token: await permitFor('queue.read', ackResource(ref, 0)), queueRef: ref, through: 0 }))).toMatchObject(unrecorded)
    expect(await refusal(async () => queue.auditOverLink({ token: await permitFor('queue.audit', auditResource(ref, 0, 0)), queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r' }))).toMatchObject(unrecorded)
    expect(await refusal(async () => queue.subscribeOverLink({ token: await permitFor('queue.subscribe', subscribeResource(ref)), queueRef: ref }))).toMatchObject(unrecorded)
    expect(rig.ctx.networkAuthority.snapshot()?.registrations).toMatchObject([{ queueId: 'orders' }])
  })
})

describe('the Remote surface', () => {
  it('carries every refusal onto the wire with its reason and lets a defect propagate', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    const failure = (call: Promise<unknown>): Promise<RemoteFailure | undefined> => {
      return call.then(() => undefined, (error: unknown) => remoteErrorOf(error))
    }
    const malformed = [
      queue.publishOverLink({ envelope: 1 as never }),
      queue.publishOverLink({ envelope: { queueRef: ref } as never }),
      queue.deliver({} as never),
      queue.pullOverLink({ token: 'x' as never, queueRef: ref, after: 0 }),
      queue.ackOverLink({ token: 'x' as never, queueRef: ref, through: 0 }),
      queue.subscribeOverLink({ token: 'x' as never, queueRef: ref }),
      queue.unsubscribeOverLink({ token: 'x' as never, queueRef: ref }),
      queue.auditOverLink({ token: 'x' as never, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r' }),
      queue.publishOverLink({ envelope: { queueRef: { ...ref, queueId: 'elsewhere' }, messageId: 'm', sender: rig.rootId, target: 'subscribers', body: 'b' } }),
    ]
    const answers = await Promise.all(malformed.map(call => failure(call)))
    expect(answers.map(answer => answer?.code)).toEqual(new Array(9).fill('network-failed'))
    expect(answers.map(answer => (answer?.details as { reason: string }).reason)).toEqual([
      'INVALID_COMMAND', 'INVALID_COMMAND', 'INVALID_COMMAND', 'INVALID_PROOF', 'INVALID_PROOF', 'INVALID_PROOF', 'INVALID_PROOF', 'INVALID_PROOF', 'NOT_FOUND',
    ])
    expect(answers[0]).toMatchObject({ message: 'network: INVALID_COMMAND (envelope must be an object)', details: { reason: 'INVALID_COMMAND', retry: 'never' } })
    const row = [...rig.ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-network-queue')
    if (row?.fiber === undefined) throw new Error('the queue row has no fiber')
    await row.fiber.dispose()
    await expect(queue.readInbox()).rejects.toThrow('network-queue: the store is not open')
    await expect(queue.publishOverLink({ envelope: { queueRef: ref, messageId: 'm', sender: rig.rootId, target: 'subscribers', body: 'b' } })).rejects.toThrow('network-queue: the store is not open')
  })
})

describe('a home with no network', () => {
  it('answers AUTHORITY_UNAVAILABLE for everything but a delivery pass', async () => {
    const home = await temporary()
    const ctx = await boot(home)
    const queue = ctx.networkQueue
    const ref: QueueRef = { networkId: brandString<NetworkId>(identity().nodeId), brokerId: brandString<NetworkNodeId>(identity().nodeId), queueId: 'orders' }
    const message = { messageId: 'm', body: 'b' }
    const range = { fromOffset: 0, toOffset: 0, reason: 'r' }
    for (const call of [
      () => queue.createQueue('orders'),
      () => queue.closeQueue(ref, 'r'),
      () => queue.publish(ref, message),
      () => queue.subscribe(ref),
      () => queue.unsubscribe(ref),
      () => queue.readInbox(),
      () => queue.auditRead(ref, range),
      () => queue.pull(ref, 0),
      () => queue.ack(ref, 0),
      () => queue.publishOverLink({ envelope: { queueRef: ref, ...message, sender: ref.brokerId, target: 'subscribers' } }),
    ]) {
      expect(await refusal(call)).toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'no network is registered here' })
    }
    await expect(queue.flush()).resolves.toBeUndefined()
    expect(NetworkQueue.Config({})).toMatchObject({ defaultDeliverMs: 86_400_000, diskBudgetBytes: 268_435_456, deliverIntervalMs: 5_000 })
    expect(NetworkQueue.inject).toEqual(['storageDomain'])
  })

  it('reads its inbox by page and refuses a bound past the limit', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.subscribe(ref)
    for (const id of ['a', 'b', 'c']) await queue.publish(ref, { messageId: id, body: id })
    await queue.flush()
    expect((await queue.readInbox({ limit: 2 })).map(entry => entry.seq)).toEqual([1, 2])
    expect((await queue.readInbox({ after: 2, limit: 1 })).map(entry => entry.seq)).toEqual([3])
    expect(await refusal(() => queue.readInbox({ limit: 501 }))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'readInbox.limit must be at most 500' })
    expect(await refusal(() => queue.readInbox({ after: -1 }))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'readInbox.after must be a safe integer of at least 0' })
    await rig.ctx.fiber.dispose()
  })
})
