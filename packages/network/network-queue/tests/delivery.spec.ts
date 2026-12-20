/**
 * The delivery loop and retention at the root: what lands in the inbox, what is skipped and why, lost answers, the
 * timer, acknowledgement, pull, and the sweep. Recipients the root cannot reach are addresses of the rig's that lead
 * to a scripted peer or to a port nothing listens on.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NetworkPermit } from '@deepseek-ai/dsh-network-governance'
import { ackResource, readResource, subscribeResource } from '../src/wire.ts'
import { admit, commit } from '../../network-authority/tests/harness.ts'
import { grant } from '../../network-governance/tests/harness.ts'
import { NOW, addressOf, cleanup, restart, rooted, stored, unusedPort } from './harness.ts'
import { ScriptedPeer } from './support/loopback.ts'
import { FakeSessionQueue, sessionQueue } from './support/services.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

interface Logged {
  readonly offset: number
  readonly messageId: string
  readonly deliveries: readonly { readonly state: string; readonly skipReason?: string }[]
}

/** The message records of one home's log, by offset. */
async function deliveriesOf(home: string): Promise<Logged[]> {
  const document = await stored(home)
  return Object.values(document.tables.messages ?? {})
    .map(message => message as Logged)
    .sort((left, right) => left.offset - right.offset)
}

/** One `queue.read` permit the root issues to itself for reading one offset of one queue. */
async function readPermit(
  rig: Awaited<ReturnType<typeof rooted>>, ref: { networkId: unknown; brokerId: unknown; queueId: string }, offset: number,
): Promise<NetworkPermit> {
  const answer = await rig.ctx.networkAuthority.authorize({
    actorId: rig.rootId, action: 'queue.read', targets: [{ kind: 'node', id: rig.rootId }],
    resource: readResource(ref as never, offset, rig.rootId), approvals: [],
  })
  if (answer.kind !== 'permit') throw new Error(answer.rejection.detail)
  return answer.permit
}

describe('what lands in the inbox', () => {
  it('commits a broadcast nobody subscribed to for nobody, and keeps a subscriber without a session in the inbox', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.publish(ref, { messageId: 'nobody', body: 'to no one' })
    await queue.flush()
    expect(await deliveriesOf(rig.home)).toMatchObject([{ offset: 0, deliveries: [] }])
    expect(await queue.readInbox()).toEqual([])
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'pending', body: 'stays in the inbox' })
    await queue.flush()
    expect((await deliveriesOf(rig.home)).at(-1)).toMatchObject({ offset: 1, deliveries: [{ recipientId: rig.rootId, state: 'delivered' }] })
    expect(await queue.readInbox()).toMatchObject([{ seq: 1, offset: 1, messageId: 'pending', state: 'pending' }])
    await queue.subscribe(ref, { sessionId: 'session-1' })
    await queue.publish(ref, { messageId: 'no-service', body: 'no session queue is mounted' })
    await queue.flush()
    expect(await queue.readInbox({ after: 1 })).toMatchObject([{ seq: 2, offset: 2, state: 'pending' }])
    const other = await queue.createQueue('other')
    await queue.publish(other, { messageId: 'elsewhere', body: 'another queue nobody subscribed to' })
    await queue.flush()
    expect((await deliveriesOf(rig.home)).find(message => message.messageId === 'elsewhere')).toMatchObject({ deliveries: [] })
  })

  it('refuses a malformed session id', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await expect(queue.subscribe(ref, { sessionId: '' })).rejects.toMatchObject({ reason: 'INVALID_COMMAND', detail: 'sessionId must be 1 to 256 characters without control characters' })
  })

  it('skips a subscriber that left between the publish and the delivery, with the reason in both logs', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'gone', body: 'you left' })
    await queue.unsubscribe(ref)
    await queue.flush()
    expect(await deliveriesOf(rig.home)).toMatchObject([{ offset: 0, deliveries: [{ state: 'skipped', skipReason: 'unsubscribed' }] }])
    expect(await queue.readInbox()).toMatchObject([{ offset: 0, state: 'skipped', skipReason: 'unsubscribed', body: 'you left' }])
    await expect(queue.unsubscribe(ref)).resolves.toBeUndefined()
    await queue.subscribe(ref, { sessionId: 'session-1' })
    await queue.unsubscribe(ref)
    expect((await stored(rig.home)).tables.subscriptions).toEqual({})
  })

  it('skips a message past its deadline without calling its recipient, and one that expires on the way', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 1_000 })
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'late', body: 'too late' })
    await queue.publish(ref, { messageId: 'later', body: 'still too late', deliverUntil: NOW + 2_000 })
    vi.setSystemTime(NOW + 1_000)
    await queue.flush()
    expect(await deliveriesOf(rig.home)).toMatchObject([
      { offset: 0, deliveries: [{ state: 'skipped', skipReason: 'expired', at: NOW + 1_000 }] },
      { offset: 1, deliveries: [{ recipientId: rig.rootId, state: 'delivered' }] },
    ])
    expect(await queue.readInbox()).toMatchObject([{ offset: 1, state: 'pending' }])
    vi.setSystemTime(NOW + 2_000)
    const envelope = { queueRef: ref, messageId: 'on-the-way', sender: rig.rootId, target: 'subscribers' as const, body: 'expired in transit', deliverUntil: NOW + 2_000 }
    const paths = { sender: [], recipient: [] }
    expect(await queue.deliver({ token: await readPermit(rig, ref, 7), envelope, offset: 7, paths })).toEqual({ state: 'skipped', skipReason: 'expired' })
    await queue.unsubscribe(ref)
    await expect(queue.deliver({ token: await readPermit(rig, ref, 8), envelope: { ...envelope, deliverUntil: NOW + 9_000 }, offset: 8, paths })).resolves.toEqual({ state: 'skipped', skipReason: 'unsubscribed' })
    await expect(queue.deliver({ token: await readPermit(rig, ref, 9), envelope: { ...envelope, deliverUntil: NOW + 9_000, target: { kind: 'instance', id: rig.rootId } }, offset: 9, paths })).resolves.toEqual({ state: 'pending' })
    expect((await queue.readInbox({ after: 1 })).map(entry => [entry.offset, entry.state, entry.state === 'skipped' ? entry.skipReason : undefined])).toEqual([[7, 'skipped', 'expired'], [8, 'skipped', 'unsubscribed'], [9, 'pending', undefined]])
  })

  it('lands a delivery the broker repeats after a lost answer exactly once, and answers the repeat with what it holds', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'once', body: 'once only' })
    const envelope = { queueRef: ref, messageId: 'once', sender: rig.rootId, target: 'subscribers' as const, body: 'once only', deliverUntil: NOW + 86_400_000 }
    const paths = { sender: [], recipient: [] }
    expect(await queue.deliver({ token: await readPermit(rig, ref, 0), envelope, offset: 0, paths })).toEqual({ state: 'pending' })
    expect(await queue.deliver({ token: await readPermit(rig, ref, 0), envelope, offset: 0, paths })).toEqual({ state: 'pending' })
    expect(await queue.readInbox()).toHaveLength(1)
    await expect(queue.deliver({ token: 'x' as never, envelope, offset: 0, paths })).rejects.toMatchObject({ code: 'network-failed', details: { reason: 'INVALID_PROOF' } })
    await expect(queue.deliver({ token: await readPermit(rig, ref, 1), envelope, offset: 0, paths })).rejects.toMatchObject({ details: { reason: 'DENIED' }, message: 'network: DENIED (the token does not match this request)' })
  })

  it('hands a landed message to the session queue of its subscriber and does not take it again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const sessions = new FakeSessionQueue()
    await rig.ctx.plugin(sessionQueue(sessions))
    const ref = await queue.createQueue('orders', { deliverMs: 60_000 })
    await queue.subscribe(ref, { sessionId: 'session-1' })
    await queue.publish(ref, { messageId: 'm1', body: 'wake up' })
    await queue.flush()
    await queue.flush()
    expect(sessions.sent).toHaveLength(1)
    expect(sessions.sent[0]?.ttlMs).toBe(60_000)
    expect(await queue.readInbox()).toMatchObject([{ state: 'injected' }])
    sessions.failure = new Error('the session queue is down')
    await queue.publish(ref, { messageId: 'm2', body: 'wake up again' })
    await expect(queue.flush()).rejects.toThrow('the session queue is down')
    expect(await queue.readInbox({ after: 1 })).toEqual([])
    sessions.failure = undefined
    await queue.flush()
    expect(await queue.readInbox({ after: 1 })).toMatchObject([{ messageId: 'm2', state: 'injected' }])
  })

  it('leaves a message a concurrent sweep removed gone', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const domain = rig.ctx.storageDomain.get('network_queue')
    if (domain === undefined) throw new Error('the domain is not open')
    const sessions = new FakeSessionQueue()
    sessions.afterPublish = async () => {
      await domain.table('messages').delete(`${rig.networkId}/${rig.rootId}/orders#0`)
    }
    await rig.ctx.plugin(sessionQueue(sessions))
    const ref = await queue.createQueue('orders')
    await queue.subscribe(ref, { sessionId: 'session-1' })
    await queue.publish(ref, { messageId: 'm1', body: 'raced' })
    await expect(queue.flush()).resolves.toBeUndefined()
    expect(sessions.sent).toHaveLength(1)
    expect((await stored(rig.home)).tables.messages).toEqual({})
  })
})

describe('the timer', () => {
  it('delivers on its interval, leaves an unreachable recipient and a garbage answer pending, and reports a failed pass', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(NOW)
    const rig = await rooted({ queue: { deliverIntervalMs: 20 }, births: true })
    const garbage = (await admit(rig)).child
    const unreachable = (await admit(rig)).child
    // One recipient's address reaches a peer that answers garbage; the other's reaches a port nothing listens on.
    const peer = await ScriptedPeer.start()
    peer.answer = () => ({ raw: 'garbage' })
    await addressOf(rig, garbage.nodeId, peer.origin)
    await addressOf(rig, unreachable.nodeId, `http://127.0.0.1:${String(await unusedPort())}`)
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'm1', body: 'timer' })
    await vi.advanceTimersByTimeAsync(20)
    await queue.flush()
    expect(await queue.readInbox()).toMatchObject([{ messageId: 'm1', state: 'pending' }])
    await queue.publish(ref, { messageId: 'm2', body: 'garbage', target: { kind: 'instance', id: garbage.nodeId } })
    await queue.publish(ref, { messageId: 'm3', body: 'offline', target: { kind: 'instance', id: unreachable.nodeId } })
    const sessions = new FakeSessionQueue()
    await rig.ctx.plugin(sessionQueue(sessions))
    await queue.subscribe(ref, { sessionId: 'session-1' })
    await queue.publish(ref, { messageId: 'm4', body: 'fails' })
    // A failure that carries no message of its own is still reported.
    sessions.failure = 'session queue down'
    rig.ctx.logger.buffer.length = 0
    await vi.advanceTimersByTimeAsync(20)
    await expect(queue.flush()).rejects.toBe('session queue down')
    const logged = rig.ctx.logger.buffer.map(message => String(message.args[0]))
    expect(logged).toEqual(['network-queue: a delivery pass failed (session queue down)'])
    expect(peer.calls.map(call => call.params.offset)).toEqual([1, 1])
    expect((await deliveriesOf(rig.home)).map(message => message.deliveries[0]?.state)).toEqual(['delivered', 'pending', 'pending', 'pending'])
    sessions.failure = undefined
    rig.ctx.logger.buffer.length = 0
    await vi.advanceTimersByTimeAsync(20)
    await queue.flush()
    expect(rig.ctx.logger.buffer).toEqual([])
    expect((await deliveriesOf(rig.home)).map(message => message.deliveries[0]?.state)).toEqual(['delivered', 'pending', 'pending', 'delivered'])
    expect(sessions.sent.map(sent => sent.payload)).toMatchObject([{ text: 'fails' }])
  })

  it('settles each recipient of one broadcast on its own, leaves an acknowledged one alone, and recounts what a sweep keeps', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted({ queue: { deliverIntervalMs: 0, retentionMs: 10_000 }, births: true })
    const child = (await admit(rig)).child
    await commit(rig, grant(child.nodeId, { actions: ['queue.subscribe', 'queue.read'], targets: [{ kind: 'node', id: rig.rootId }] }))
    // The child's address reaches a peer that hangs up on every delivery.
    const peer = await ScriptedPeer.start()
    peer.answer = () => ({ hangup: true })
    await addressOf(rig, child.nodeId, peer.origin)
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 60_000 })
    await queue.subscribe(ref)
    const permitFor = async (action: 'queue.subscribe' | 'queue.read', resource: unknown): Promise<NetworkPermit> => {
      const answer = await rig.ctx.networkAuthority.authorize({ actorId: child.nodeId, action, targets: [{ kind: 'node', id: rig.rootId }], resource: resource as never, approvals: [] }, { executorId: rig.rootId })
      if (answer.kind !== 'permit') throw new Error(answer.rejection.detail)
      return answer.permit
    }
    await queue.subscribeOverLink({ token: await permitFor('queue.subscribe', subscribeResource(ref)), queueRef: ref })
    await queue.publish(ref, { messageId: 'b1', body: 'to both' })
    await queue.flush()
    const states = async () => (await deliveriesOf(rig.home)).map(message => message.deliveries.map(delivery => delivery.state))
    expect(await states()).toEqual([['delivered', 'pending']])
    await queue.publish(ref, { messageId: 'b2', body: 'acknowledged unseen' })
    await queue.ackOverLink({ token: await permitFor('queue.read', ackResource(ref, 2)), queueRef: ref, through: 2 })
    await queue.flush()
    expect(await states()).toEqual([['delivered', 'pending'], ['delivered', 'pending']])
    // Acknowledging through `b2` covers the still-pending copy of `b1` too: neither is offered to the child again.
    expect(peer.calls.map(call => call.params.offset)).toEqual([0])
    vi.setSystemTime(NOW + 5_000)
    await queue.publish(ref, { messageId: 'b3', body: 'outlives the sweep', deliverUntil: NOW + 13_000 })
    vi.setSystemTime(NOW + 10_000)
    await queue.flush()
    expect(Object.values((await stored(rig.home)).tables.queues ?? {})).toMatchObject([{ nextOffset: 3, bytes: Buffer.byteLength('outlives the sweep', 'utf8') }])
    expect(await states()).toEqual([['delivered', 'pending']])
    vi.setSystemTime(NOW + 14_000)
    await queue.flush()
    expect(await deliveriesOf(rig.home)).toMatchObject([{ messageId: 'b3', deliveries: [{ recipientId: rig.rootId, state: 'delivered' }, { recipientId: child.nodeId, state: 'skipped', skipReason: 'expired' }] }])
    expect(Object.keys((await stored(rig.home)).tables.message_ids ?? {})).toEqual([`${rig.networkId}/${rig.rootId}/orders@${rig.rootId}@b3`])
    // The acknowledged copies were never offered again, and the expired copy of `b3` was not offered once it expired.
    expect(peer.calls.map(call => call.params.offset)).toEqual([0, 2])
  })

  it('never delivers to an instance no registered address reaches, and audits what stayed pending', async () => {
    const rig = await rooted({ births: true })
    const child = (await admit(rig)).child
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.publish(ref, { messageId: 'm1', body: 'offline', target: { kind: 'instance', id: child.nodeId } })
    await queue.flush()
    expect(await deliveriesOf(rig.home)).toMatchObject([{ deliveries: [{ state: 'pending' }] }])
    expect((await queue.auditRead(ref, { fromOffset: 0, toOffset: 0, reason: 'pending' })).audit).toMatchObject({ count: 1 })
  })
})

describe('pull and acknowledgement', () => {
  it('pull what waits for this instance, land it once, and stop offering what was acknowledged', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted({ queue: { deliverIntervalMs: 0 } })
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 60_000 })
    await queue.publish(ref, { messageId: 'm1', body: 'not mine' })
    expect(await queue.pull(ref, 0)).toEqual({ entries: [], through: 0 })
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'm2', body: 'mine' })
    await queue.publish(ref, { messageId: 'm3', body: 'expired', deliverUntil: NOW + 1 })
    await queue.publish(ref, { messageId: 'm4', body: 'later' })
    vi.setSystemTime(NOW + 1)
    const page = await queue.pull(ref, 0)
    expect(page).toMatchObject({ through: 4, entries: [{ offset: 1, messageId: 'm2', state: 'pending' }, { offset: 3, messageId: 'm4', state: 'pending' }] })
    expect(await queue.pull(ref, 0)).toEqual(page)
    expect(await queue.pull(ref, 3)).toMatchObject({ entries: [{ offset: 3 }], through: 4 })
    expect(await queue.pull(ref, 4)).toEqual({ entries: [], through: 4 })
    expect(await queue.ack(ref, 2)).toBe(2)
    expect(await queue.ack(ref, 1)).toBe(2)
    await expect(queue.ack(ref, 5)).rejects.toMatchObject({ reason: 'INVALID_COMMAND', detail: 'through names an offset the queue never accepted' })
    expect(await queue.ack(ref, 4)).toBe(4)
    expect(await queue.pull(ref, 0)).toEqual({ entries: [], through: 0 })
    expect((await stored(rig.home)).tables.cursors).toEqual({ [`${rig.networkId}/${rig.rootId}/orders@${rig.rootId}`]: { through: 4, at: NOW + 1 } })
    await expect(queue.pull(ref, -1)).rejects.toMatchObject({ reason: 'INVALID_COMMAND', detail: 'after must be a safe integer of at least 0' })
    await expect(queue.ack(ref, 1.5)).rejects.toMatchObject({ reason: 'INVALID_COMMAND', detail: 'through must be a safe integer of at least 0' })
    expect(await queue.ack(ref, 0)).toBe(4)
  })

  it('run one delivery pass at a time', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'm1', body: 'once' })
    await expect(Promise.all([queue.flush(), queue.flush(), queue.flush()])).resolves.toEqual([undefined, undefined, undefined])
    expect(await queue.readInbox()).toHaveLength(1)
  })
})

describe('retention', () => {
  it('sweeps messages and inbox entries past the retention window, frees their budget, and releases their message ids', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted({ queue: { retentionMs: 1_000, diskBudgetBytes: 5 } })
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 60_000 })
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'a', body: 'abcde' })
    await queue.flush()
    expect(await queue.readInbox()).toHaveLength(1)
    vi.setSystemTime(NOW + 500)
    await queue.flush()
    expect(await deliveriesOf(rig.home)).toHaveLength(1)
    vi.setSystemTime(NOW + 1_000)
    await queue.flush()
    const document = await stored(rig.home)
    expect(document.tables.messages).toEqual({})
    expect(document.tables.message_ids).toEqual({})
    expect(document.tables.inbox).toEqual({})
    expect(Object.values(document.tables.queues ?? {})).toMatchObject([{ bytes: 0, nextOffset: 1 }])
    expect(await queue.publish(ref, { messageId: 'a', body: 'vwxyz' })).toEqual({ offset: 1 })
    await expect(queue.auditRead(ref, { fromOffset: 0, toOffset: 0, reason: 'gone' })).rejects.toMatchObject({ reason: 'RETENTION_GAP' })
    expect(Object.values((await stored(rig.home)).tables.audits ?? {})).toMatchObject([{ outcome: 'retention-gap', count: 0, toOffset: 0 }])
  })

  it('keeps everything forever without a retention window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'a', body: 'kept' })
    await queue.flush()
    vi.setSystemTime(NOW + 365 * 86_400_000)
    await queue.flush()
    expect(await queue.readInbox()).toHaveLength(1)
    expect(await deliveriesOf(rig.home)).toHaveLength(1)
  })
})

describe('the audit trail', () => {
  it('records every read durably before it answers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.publish(ref, { messageId: 'a', body: 'one' })
    await queue.auditRead(ref, { fromOffset: 0, toOffset: 0, reason: 'first' })
    vi.setSystemTime(NOW + 1)
    await queue.auditRead(ref, { fromOffset: 0, toOffset: 9, reason: 'second' })
    expect(Object.values((await stored(rig.home)).tables.audits ?? {})).toEqual([
      { seq: 1, caller: rig.rootId, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'first', at: NOW, outcome: 'granted', count: 1 },
      { seq: 2, caller: rig.rootId, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'second', at: NOW + 1, outcome: 'granted', count: 1 },
    ])
    const reopened = await restart(rig.home)
    await reopened.networkQueue.auditRead(ref, { fromOffset: 0, toOffset: 0, reason: 'after the restart' })
    expect(Object.values((await stored(rig.home)).tables.audits ?? {}).map(record => (record as { seq: number }).seq)).toEqual([1, 2, 3])
  })
})
