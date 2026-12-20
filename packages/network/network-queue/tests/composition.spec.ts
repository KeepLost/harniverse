/**
 * The network queue through a real Loader composition: the root brokers, publishes, receives into a session, reads
 * its inbox, audits, and keeps all of it across a restart; with the real session queue mounted, a landed network
 * message reaches the session as a user message whose source names where it came from.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import * as SessionQueue from '@deepseek-ai/dsh-queue'
import { networkProvenanceOf, queueDeliveryMessage } from '../../../queue/queue/src/envelope.ts'
import { NOW, cleanup, restart, rooted, stored } from './harness.ts'
import { FakeSessionQueue, sessionQueue } from './support/services.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** One user message as the session queue delivers it. */
type UserMessage = ReturnType<typeof queueDeliveryMessage>

/** One session as the session queue's fan-out sees it: an idle agent that records what it is handed. */
function session(id: string, received: UserMessage[]): (ctx: Context) => void {
  return (ctx) => {
    const agent = {
      id,
      session: { id, append: () => undefined, events: [] as unknown[] },
      status: 'idle',
      inject: (message: UserMessage) => {
        received.push(message)
      },
      followup: (message: UserMessage) => {
        received.push(message)
      },
      runMaintenance: (run: () => Promise<boolean>) => run(),
      whenIdle: async () => undefined,
    }
    // No agent run is under way in this composition, so the authority signs every command as a local caller.
    ctx.provide('agents', {
      get: (sessionId: string) => sessionId === id ? agent : undefined,
      currentInitiator: () => undefined,
      list: () => [],
      roots: () => [],
    } as never)
    ctx.provide('sessions', { get: (sessionId: string) => sessionId === id ? { id: sessionId } : undefined, flush: async () => undefined } as never)
    ctx.provide('workspaceRegistry', { archivedSessionIds: [], pendingSessionDeletionIds: [] } as never)
  }
}

describe('the queue in a real composition', () => {
  it('lets the root broker a queue, publish as itself, land both a broadcast and a targeted message in a session, audit, and keep it all across a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 60_000 })
    expect(ref).toEqual({ networkId: rig.networkId, brokerId: rig.rootId, queueId: 'orders' })
    expect(rig.ctx.networkAuthority.snapshot()?.registrations).toMatchObject([{ brokerId: rig.rootId, queueId: 'orders' }])
    const sessions = new FakeSessionQueue()
    await rig.ctx.plugin(sessionQueue(sessions))
    await queue.subscribe(ref, { sessionId: 'session-1' })
    expect(await queue.publish(ref, { messageId: 'm1', body: 'hello' })).toEqual({ offset: 0 })
    expect(await queue.publish(ref, { messageId: 'm2', body: 'to me', target: { kind: 'instance', id: rig.rootId } })).toEqual({ offset: 1 })
    await queue.flush()
    const topic = `network:${rig.rootId}:orders`
    const provenance = (messageId: string): string => JSON.stringify({ sender: rig.rootId, queueRef: ref, messageId })
    expect(sessions.sent).toEqual([
      { topicName: topic, payload: { text: 'hello', sender: rig.rootId, messageId: 'm1', queueRef: ref }, headers: { 'dsh-queue-network': provenance('m1') }, ttlMs: 60_000, publisher: 'network-queue' },
      { topicName: topic, payload: { text: 'to me', sender: rig.rootId, messageId: 'm2', queueRef: ref }, headers: { 'dsh-queue-network': provenance('m2') }, ttlMs: 60_000, publisher: 'network-queue' },
    ])
    const inbox = await queue.readInbox()
    expect(inbox.map(entry => [entry.seq, entry.offset, entry.state, entry.body, entry.receivedAt])).toEqual([[1, 0, 'injected', 'hello', NOW], [2, 1, 'injected', 'to me', NOW]])
    expect(await queue.readInbox({ after: 1 })).toMatchObject([{ seq: 2 }])
    const page = await queue.auditRead(ref, { fromOffset: 0, toOffset: 63, reason: 'monthly review' })
    const logged = page.entries.map(entry => [
      entry.offset, entry.messageId, entry.sender, entry.body, entry.acceptedAt, entry.deliverUntil,
    ])
    expect(logged).toEqual([
      [0, 'm1', rig.rootId, 'hello', NOW, NOW + 60_000],
      [1, 'm2', rig.rootId, 'to me', NOW, NOW + 60_000],
    ])
    expect(page.audit).toEqual({ caller: rig.rootId, reason: 'monthly review', at: NOW, fromOffset: 0, toOffset: 1, count: 2 })
    expect(page.entries[1]?.target).toEqual({ kind: 'instance', id: rig.rootId })

    const again = await restart(rig.home)
    const reopened = again.networkQueue
    expect((await reopened.readInbox()).map(entry => entry.body)).toEqual(['hello', 'to me'])
    expect((await reopened.auditRead(ref, { fromOffset: 0, toOffset: 1, reason: 'after the restart' })).entries).toHaveLength(2)
    expect(await reopened.publish(ref, { messageId: 'm3', body: 'after the restart' })).toEqual({ offset: 2 })
    const document = await stored(rig.home)
    expect(Object.keys(document.tables).sort()).toEqual(['audits', 'cursors', 'inbox', 'message_ids', 'messages', 'queues', 'subscriptions'])
    expect(Object.keys(document.tables.audits ?? {})).toEqual(['1', '2'])
    expect(Object.keys(document.tables.messages ?? {})).toHaveLength(3)
  })

  it('gives a queue the configured delivery window and keeps the window of an earlier queue', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted({ queue: { defaultDeliverMs: 5_000 } })
    const queue = rig.ctx.networkQueue
    const plain = await queue.createQueue('plain')
    const custom = await queue.createQueue('custom', { deliverMs: 7_000 })
    await queue.publish(plain, { messageId: 'a', body: 'default window' })
    await queue.publish(custom, { messageId: 'b', body: 'own window' })
    await queue.publish(plain, { messageId: 'c', body: 'own deadline', deliverUntil: NOW + 9_000 })
    const deadline = async (ref: typeof plain, to: number): Promise<number[]> => (await queue.auditRead(ref, { fromOffset: 0, toOffset: to, reason: 'windows' })).entries.map(entry => entry.deliverUntil)
    expect(await deadline(plain, 1)).toEqual([NOW + 5_000, NOW + 9_000])
    expect(await deadline(custom, 0)).toEqual([NOW + 7_000])
  })

  it('hands a landed message to the real session queue as a network message, so the user message the session receives names the sender, the queue, and the message id', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const received: UserMessage[] = []
    const rig = await rooted({
      bind: session('session-1', received),
      extra: { rows: ["- name: '@deepseek-ai/dsh-queue'"], modules: { '@deepseek-ai/dsh-queue': SessionQueue } },
    })
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 60_000 })
    await queue.subscribe(ref, { sessionId: 'session-1' })
    // The session holds its own relation to the topic in the session queue; this package does not create it.
    const topic = `network:${rig.rootId}:orders`
    await rig.ctx.queue.topicCreate(topic, null)
    await rig.ctx.queue.subscribe('session-1', topic)
    expect(await queue.publish(ref, { messageId: 'm1', body: 'hello' })).toEqual({ offset: 0 })
    await queue.flush()
    expect(await queue.readInbox()).toMatchObject([{ messageId: 'm1', state: 'injected' }])
    expect(received).toHaveLength(1)
    const delivered = received[0]
    if (delivered === undefined) throw new Error('the session queue delivered nothing')
    // The model sees the body in the session queue's own envelope; the log names the external message by its source.
    const block = delivered.content[0]
    if (block?.type !== 'text') throw new Error('the session queue delivered something other than text')
    expect(block.text).toContain(`{"text":"hello","sender":"${rig.rootId}","messageId":"m1"`)
    expect(delivered.source).toMatchObject({
      kind: 'plugin', plugin: 'queue', topic, offset: 0, publishedAt: NOW, expiresAt: NOW + 60_000,
    })
    expect(networkProvenanceOf(delivered.source)).toEqual({ sender: rig.rootId, queueRef: ref, messageId: 'm1' })
  })
})
