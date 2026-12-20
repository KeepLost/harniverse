/**
 * Acceptance row T15 (N6, lane C): a broadcast to two instances over the real authority and the real queue service,
 * each instance a home of its own reached over loopback. One recipient has no session and loses the acknowledgement;
 * the other is offline past the delivery window; the same message id is then re-sent with another body, and a
 * publisher forges a sender.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetworkError } from '@deepseek-ai/dsh-network-governance'
import { admit } from '../../network-authority/tests/harness.ts'
import type { QueueRef } from '../src/types.ts'
import { publishResource, queueTargets } from '../src/wire.ts'
import { NOW, cleanup, grantRule, node, serving, stored, type NodeRig, type Rig } from './harness.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** The typed refusal one call raises; throws naming anything else. */
async function refusal(run: () => Promise<unknown>): Promise<{ readonly reason: string; readonly detail: string }> {
  try {
    await run()
  } catch (error) {
    if (error instanceof NetworkError) return { reason: error.reason, detail: error.detail }
    throw error
  }
  throw new Error('expected a refusal')
}

/** One recipient's copy of one message, as the broker keeps it. */
type Copy = {
  readonly recipientId: string
  readonly state: string
  readonly skipReason?: string
}

/** One message of a broker's log with its recipient copies. */
type Logged = {
  readonly offset: number
  readonly messageId: string
  readonly deliveries: readonly Copy[]
}

/** One inbox entry of a home. */
type Entry = Record<string, unknown>

/** The messages of one home's broker log, by offset. */
async function logOf(home: string): Promise<Logged[]> {
  return Object.values((await stored(home)).tables.messages ?? {})
    .map(message => message as Logged)
    .sort((left, right) => left.offset - right.offset)
}

/** The inbox entries of one home, in arrival order. */
async function inboxOf(home: string): Promise<Entry[]> {
  return Object.values((await stored(home)).tables.inbox ?? {})
    .map(entry => entry as Entry)
    .sort((left, right) => Number(left.seq) - Number(right.seq))
}

/** The `deliver` calls a carrier forwarded to its home. */
function delivered(member: NodeRig): string[] {
  return member.carrier.seen.filter(path => path.includes('/api/networkQueue/deliver'))
}

/** Hand one node what the root committed since it last pulled. */
async function caughtUp(member: NodeRig): Promise<void> {
  await member.ctx.networkAuthority.sync()
}

/** A root brokering one queue that two subscribed endpoints receive, both without a session. */
interface Broadcast {
  readonly rig: Rig
  readonly ref: QueueRef
  readonly first: NodeRig
  readonly second: NodeRig
}

const WINDOW_MS = 60_000

/** Boot the root and its two subscribed endpoints; every endpoint may publish, subscribe, and read on itself. */
async function broadcast(): Promise<Broadcast> {
  const rig = await serving()
  const admitted = [await admit(rig), await admit(rig)] as const
  const nodes: readonly [NodeRig, NodeRig] = [await node(rig, admitted[0]), await node(rig, admitted[1])]
  for (const member of nodes) await grantRule(rig.ctx, member.who.nodeId, ['queue.publish', 'queue.subscribe', 'queue.read'])
  const ref = await rig.ctx.networkQueue.createQueue('orders', { deliverMs: WINDOW_MS })
  for (const member of nodes) {
    await caughtUp(member)
    await member.ctx.networkQueue.subscribe(ref)
  }
  return { rig, ref, first: nodes[0], second: nodes[1] }
}

describe('T15: a broadcast to two instances', () => {
  it('lands once at the endpoint that has no session and loses the acknowledgement, reads back later, and expires for the endpoint that left', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const { rig, ref, first, second } = await broadcast()
    const queue = rig.ctx.networkQueue
    const body = 'the original body'
    expect(await queue.publish(ref, { messageId: 'm1', body })).toEqual({ offset: 0 })
    // The first endpoint appends its entry and answers, but the answer never reaches the broker; the second is offline.
    first.carrier.cuts.push('/api/networkQueue/deliver')
    second.carrier.goOffline()
    await queue.flush()
    expect(await inboxOf(first.home)).toMatchObject([{ seq: 1, queueRef: ref, offset: 0, messageId: 'm1', sender: rig.rootId, body, state: 'pending' }])
    expect(await logOf(rig.home)).toMatchObject([{
      offset: 0, deliveries: [{ recipientId: first.who.nodeId, state: 'pending' }, { recipientId: second.who.nodeId, state: 'pending' }],
    }])
    expect(await inboxOf(second.home)).toEqual([])
    expect(delivered(second)).toEqual([])

    // The broker sends the unacknowledged copy again; the endpoint answers the one entry it holds and nothing lands twice.
    first.carrier.cuts.length = 0
    await queue.flush()
    expect(await inboxOf(first.home)).toHaveLength(1)
    expect(await first.ctx.networkQueue.readInbox()).toMatchObject([{ seq: 1, offset: 0, messageId: 'm1', sender: rig.rootId, body, state: 'pending', receivedAt: NOW }])
    expect(delivered(first)).toHaveLength(2)
    expect(await logOf(rig.home)).toMatchObject([{
      deliveries: [{ recipientId: first.who.nodeId, state: 'delivered' }, { recipientId: second.who.nodeId, state: 'pending' }],
    }])

    // The second endpoint stays offline past the delivery window: its copy is skipped for good and never delivered late.
    vi.setSystemTime(NOW + WINDOW_MS)
    await queue.flush()
    expect(await logOf(rig.home)).toMatchObject([{
      deliveries: [{ recipientId: first.who.nodeId, state: 'delivered' }, { recipientId: second.who.nodeId, state: 'skipped', skipReason: 'expired' }],
    }])
    second.carrier.goOnline()
    await queue.flush()
    expect(await inboxOf(second.home)).toEqual([])
    expect(delivered(second)).toEqual([])
    expect(await second.ctx.networkQueue.readInbox()).toEqual([])
  })

  it('refuses the same message id with another body and keeps the original body auditable', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const { rig, ref } = await broadcast()
    const queue = rig.ctx.networkQueue
    const body = 'the original body'
    expect(await queue.publish(ref, { messageId: 'm1', body })).toEqual({ offset: 0 })
    await queue.flush()
    // The same content answers the original offset; another body under the spent id is refused and commits nothing.
    vi.setSystemTime(NOW + 1_000)
    expect(await queue.publish(ref, { messageId: 'm1', body })).toEqual({ offset: 0 })
    expect(await refusal(() => queue.publish(ref, { messageId: 'm1', body: 'another body' })))
      .toMatchObject({ reason: 'OP_ID_CONFLICT', detail: 'the message id was published with other content' })
    expect(await refusal(() => queue.publish(ref, { messageId: 'm1', body, target: { kind: 'instance', id: rig.rootId } })))
      .toMatchObject({ reason: 'OP_ID_CONFLICT' })
    expect((await logOf(rig.home)).map(message => [message.offset, message.messageId])).toEqual([[0, 'm1']])
    // What the broker committed is what an audit reads back.
    const page = await queue.auditRead(ref, { fromOffset: 0, toOffset: 63, reason: 'reconcile the broadcast' })
    expect(page.audit).toEqual({ caller: rig.rootId, reason: 'reconcile the broadcast', at: NOW + 1_000, fromOffset: 0, toOffset: 0, count: 1 })
    expect(page.entries).toMatchObject([{ offset: 0, messageId: 'm1', sender: rig.rootId, target: 'subscribers', body, acceptedAt: NOW, deliverUntil: NOW + WINDOW_MS }])
  })

  it('commits the sender a verified permit names, whatever a forged publisher wrote', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const { rig, ref, first, second } = await broadcast()
    // The first endpoint signs as itself for a message it attributes to the second: the broker refuses both forms.
    const claimed = { queueRef: ref, messageId: 'forged', sender: second.who.nodeId, target: 'subscribers' as const, body: 'sent as the second endpoint' }
    const own = await first.ctx.networkAuthority.authorize({
      actorId: first.who.nodeId, action: 'queue.publish', targets: queueTargets(rig.rootId, first.who.nodeId),
      resource: publishResource({ ...claimed, sender: first.who.nodeId }), approvals: [],
    }, { executorId: rig.rootId })
    if (own.kind !== 'permit') throw new Error(own.rejection.detail)
    const link = await first.ctx.networkLinks.link(rig.rootId)
    await expect(link.invoke('networkQueue/publish', { token: own.permit, envelope: claimed })).rejects.toMatchObject({ reason: 'DENIED', detail: 'the token does not match this request' })
    await expect(link.invoke('networkQueue/publish', { envelope: claimed })).rejects.toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await refusal(() => first.ctx.networkQueue.publish(ref, { messageId: 'forged', body: 'b', sender: second.who.nodeId } as never)))
      .toMatchObject({ reason: 'INVALID_COMMAND', detail: 'message must carry exactly messageId, body, target, deliverUntil' })
    expect(await logOf(rig.home)).toEqual([])

    // Through the service the sender is the publishing instance, and the audit trail and the inbox both name it.
    expect(await first.ctx.networkQueue.publish(ref, { messageId: 'from-the-first', body: 'hello root' })).toEqual({ offset: 0 })
    const page = await rig.ctx.networkQueue.auditRead(ref, { fromOffset: 0, toOffset: 0, reason: 'who published' })
    expect(page.entries.map(entry => [entry.offset, entry.messageId, entry.sender, entry.body])).toEqual([[0, 'from-the-first', first.who.nodeId, 'hello root']])
    await rig.ctx.networkQueue.flush()
    expect(await inboxOf(second.home)).toMatchObject([{ offset: 0, messageId: 'from-the-first', sender: first.who.nodeId, body: 'hello root' }])
  })
})
