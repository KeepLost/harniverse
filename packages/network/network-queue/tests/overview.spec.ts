/**
 * The operational facts a home answers `overview` with: the figures of each queue it brokers as the delivery loop
 * settles, skips, and fails copies, the counts of its inbox, the audit reads retention refused, and the bytes kept
 * against the budget. The same file pins the optional end of one audit page.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { admit, commit } from '../../network-authority/tests/harness.ts'
import { grant, readmit, withdraw } from '../../network-governance/tests/harness.ts'
import { NOW, cleanup, grantRule, node, restart, rooted, serving, stored } from './harness.ts'
import { FakeSessionQueue, sessionQueue } from './support/services.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** A queue whose log holds no copy skipped. */
const UNSKIPPED = { expired: 0, unsubscribed: 0, pathClosed: 0 }

/** One message of a home's broker log with its recipient copies. */
interface Logged {
  readonly offset: number
  readonly deliveries: readonly Record<string, unknown>[]
}

/** The messages of one home's broker log, by offset. */
function logOf(home: string): Promise<Logged[]> {
  return stored(home).then(document => Object.values(document.tables.messages ?? {})
    .map(message => message as Logged)
    .sort((left, right) => left.offset - right.offset))
}

describe('the figures of the queues', () => {
  it('list each queue this instance keeps a log for by id, with nothing pending, failed, or skipped', async () => {
    const rig = await rooted({ queue: { diskBudgetBytes: 4096 } })
    const queue = rig.ctx.networkQueue
    expect(await queue.overview()).toEqual({
      queues: [], inboxPending: 0, inboxEntries: 0, retentionGaps: 0, keptBytes: 0, diskBudgetBytes: 4096,
    })
    await queue.createQueue('zeta')
    await queue.createQueue('alpha')
    expect(await queue.overview()).toEqual({
      queues: [
        { queueId: 'alpha', nextOffset: 0, pendingDeliveries: 0, redeliveries: 0, skipped: UNSKIPPED },
        { queueId: 'zeta', nextOffset: 0, pendingDeliveries: 0, redeliveries: 0, skipped: UNSKIPPED },
      ],
      inboxPending: 0,
      inboxEntries: 0,
      retentionGaps: 0,
      keptBytes: 0,
      diskBudgetBytes: 4096,
    })
  })

  it('count the copies a broadcast holds as pending until their recipients take them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 60_000 })
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'b1', body: 'to the subscriber' })
    await queue.publish(ref, { messageId: 'b2', body: 'to the subscriber again' })
    expect(await queue.overview()).toMatchObject({
      queues: [{ queueId: 'orders', nextOffset: 2, pendingDeliveries: 2, redeliveries: 0, skipped: UNSKIPPED }],
      keptBytes: Buffer.byteLength('to the subscriber', 'utf8') + Buffer.byteLength('to the subscriber again', 'utf8'),
      diskBudgetBytes: 268_435_456,
    })
    await queue.flush()
    expect(await queue.overview()).toMatchObject({
      queues: [{ nextOffset: 2, pendingDeliveries: 0, redeliveries: 0, skipped: UNSKIPPED }],
      inboxPending: 2,
      inboxEntries: 2,
    })
  })

  it('count one failed attempt on a copy for each pass that could not settle it, and keep the count once the copy settles and across a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await serving()
    const member = await node(rig, await admit(rig))
    await grantRule(rig.ctx, member.who.nodeId, ['queue.subscribe', 'queue.read'])
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 60_000 })
    await member.ctx.networkAuthority.sync()
    await member.ctx.networkQueue.subscribe(ref)
    await queue.publish(ref, { messageId: 'm1', body: 'are you there' })
    member.carrier.goOffline()
    await queue.flush()
    expect(await queue.overview()).toMatchObject({ queues: [{ pendingDeliveries: 1, redeliveries: 1, skipped: UNSKIPPED }] })
    await queue.flush()
    expect(await queue.overview()).toMatchObject({ queues: [{ pendingDeliveries: 1, redeliveries: 2 }] })
    expect((await logOf(rig.home))[0]?.deliveries).toMatchObject([{ recipientId: member.who.nodeId, state: 'pending', at: NOW, failures: 2 }])
    // The recipient answers once it is back: the copy settles and keeps the two attempts that failed before.
    member.carrier.goOnline()
    await queue.flush()
    expect(await queue.overview()).toMatchObject({ queues: [{ nextOffset: 1, pendingDeliveries: 0, redeliveries: 2, skipped: UNSKIPPED }] })
    expect((await logOf(rig.home))[0]?.deliveries).toMatchObject([{ state: 'delivered', at: NOW, failures: 2 }])
    expect(await member.ctx.networkQueue.overview()).toMatchObject({ queues: [], inboxPending: 1, inboxEntries: 1 })
    const reopened = await restart(rig.home)
    expect(await reopened.networkQueue.overview()).toMatchObject({ queues: [{ queueId: 'orders', nextOffset: 1, pendingDeliveries: 0, redeliveries: 2, skipped: UNSKIPPED }] })
  })

  it('count the copies skipped for good by reason, and none of them as a failed attempt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await serving()
    const member = await node(rig, await admit(rig))
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 60_000 })
    await queue.subscribe(ref)
    // A subscriber that left between the publish and the delivery.
    await queue.publish(ref, { messageId: 'gone', body: 'you left' })
    await queue.unsubscribe(ref)
    // A recipient whose admission path moved after the commit.
    await queue.publish(ref, { messageId: 'moved', body: 'while readmitted', target: { kind: 'instance', id: member.who.nodeId } })
    const opened = rig.ctx.networkAuthority.snapshot()?.decisions.find(record => record.delta.kind === 'admission.opened' && record.delta.edge.childId === member.who.nodeId)
    if (opened === undefined || opened.delta.kind !== 'admission.opened') throw new Error('the admission decision is missing')
    await commit(rig, withdraw(opened.delta.admission.admissionId))
    await commit(rig, readmit(opened.delta.edge.edgeId, 'root'))
    await member.ctx.networkAuthority.sync()
    await queue.flush()
    expect(await queue.overview()).toMatchObject({
      queues: [{ nextOffset: 2, pendingDeliveries: 0, redeliveries: 0, skipped: { expired: 0, unsubscribed: 1, pathClosed: 1 } }],
    })
    // A copy the delivery window closed on.
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'late', body: 'too late' })
    vi.setSystemTime(NOW + 60_000)
    await queue.flush()
    expect(await queue.overview()).toMatchObject({
      queues: [{ queueId: 'orders', nextOffset: 3, pendingDeliveries: 0, redeliveries: 0, skipped: { expired: 1, unsubscribed: 1, pathClosed: 1 } }],
      inboxPending: 0,
      inboxEntries: 1,
    })
    expect(await member.ctx.networkQueue.overview()).toMatchObject({ queues: [], inboxPending: 0, inboxEntries: 1 })
  })

  it('count the inbox entries no session took as pending, and every entry alike', async () => {
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    await rig.ctx.plugin(sessionQueue(new FakeSessionQueue()))
    const ref = await queue.createQueue('orders')
    await queue.subscribe(ref)
    await queue.publish(ref, { messageId: 'kept', body: 'for the inbox' })
    await queue.flush()
    expect(await queue.overview()).toMatchObject({ inboxPending: 1, inboxEntries: 1 })
    await queue.subscribe(ref, { sessionId: 'session-1' })
    await queue.publish(ref, { messageId: 'handed', body: 'to the session' })
    await queue.flush()
    expect(await queue.overview()).toMatchObject({ inboxPending: 1, inboxEntries: 2 })
  })

  it('count the audit reads retention refused, and the bodies still kept against the budget', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted({ queue: { retentionMs: 1_000, diskBudgetBytes: 9 } })
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders', { deliverMs: 60_000 })
    await queue.publish(ref, { messageId: 'a', body: 'abcde' })
    await queue.publish(ref, { messageId: 'b', body: 'fghi' })
    expect(await queue.overview()).toMatchObject({ retentionGaps: 0, keptBytes: 9, diskBudgetBytes: 9 })
    await queue.auditRead(ref, { fromOffset: 0, toOffset: 1, reason: 'while kept' })
    expect(await queue.overview()).toMatchObject({ retentionGaps: 0 })
    vi.setSystemTime(NOW + 1_000)
    await queue.flush()
    expect(await queue.overview()).toMatchObject({ queues: [{ nextOffset: 2, pendingDeliveries: 0 }], keptBytes: 0 })
    await expect(queue.auditRead(ref, { fromOffset: 0, toOffset: 1, reason: 'what was kept' })).rejects.toMatchObject({ reason: 'RETENTION_GAP' })
    expect(await queue.overview()).toMatchObject({ retentionGaps: 1, keptBytes: 0, diskBudgetBytes: 9 })
  })
})

describe('the end of one audit page', () => {
  it('lies one page after the start when the caller names none, cut at the end of the log', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    for (let offset = 0; offset < 66; offset += 1) await queue.publish(ref, { messageId: `m${String(offset)}`, body: 'b' })
    const page = await queue.auditRead(ref, { fromOffset: 0, reason: 'the first page' })
    expect(page.audit).toEqual({ caller: rig.rootId, reason: 'the first page', at: NOW, fromOffset: 0, toOffset: 63, count: 64 })
    expect(page.entries.map(entry => entry.offset)).toEqual(Array.from({ length: 64 }, (_, offset) => offset))
    const rest = await queue.auditRead(ref, { fromOffset: 3, reason: 'the rest' })
    expect(rest.audit).toEqual({ caller: rig.rootId, reason: 'the rest', at: NOW, fromOffset: 3, toOffset: 65, count: 63 })
    expect(rest.entries.at(-1)?.offset).toBe(65)
    // The trail names the end the broker resolved for each read.
    expect(Object.values((await stored(rig.home)).tables.audits ?? {})).toMatchObject([
      { seq: 1, fromOffset: 0, toOffset: 63, outcome: 'granted', count: 64 },
      { seq: 2, fromOffset: 3, toOffset: 65, outcome: 'granted', count: 63 },
    ])
    // An end the caller names is validated and served as before.
    expect((await queue.auditRead(ref, { fromOffset: 0, toOffset: 1, reason: 'two' })).entries).toHaveLength(2)
    await expect(queue.auditRead(ref, { fromOffset: 0, toOffset: 64, reason: 'too wide' }))
      .rejects.toMatchObject({ reason: 'INVALID_COMMAND', detail: 'audit must span at most 64 offsets in order' })
    await expect(queue.auditRead(ref, { fromOffset: 2, toOffset: 1, reason: 'backwards' }))
      .rejects.toMatchObject({ reason: 'INVALID_COMMAND', detail: 'audit must span at most 64 offsets in order' })
    await expect(queue.auditRead(ref, { fromOffset: 66, reason: 'past the end' }))
      .rejects.toMatchObject({ reason: 'INVALID_COMMAND', detail: 'the range starts past the end of the log' })
  })

  it('reaches a remote broker resolved, as an end the caller names does', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await serving()
    const broker = await admit(rig)
    const create = grant(broker.child.nodeId, { actions: ['queue.create', 'queue.publish'], targets: [{ kind: 'node', id: broker.child.nodeId }] })
    await commit(rig, create)
    const member = await node(rig, broker)
    const ref = await member.ctx.networkQueue.createQueue('node-q', { basis: create.rule.ruleId })
    expect(await member.ctx.networkQueue.publish(ref, { messageId: 'n1', body: 'mine' })).toEqual({ offset: 0 })
    const page = await rig.ctx.networkQueue.auditRead(ref, { fromOffset: 0, reason: 'ancestor review' })
    expect(page.audit).toEqual({ caller: rig.rootId, reason: 'ancestor review', at: NOW, fromOffset: 0, toOffset: 0, count: 1 })
    expect(Object.values((await stored(member.home)).tables.audits ?? {})).toMatchObject([{ seq: 1, caller: rig.rootId, fromOffset: 0, toOffset: 0, outcome: 'granted', count: 1 }])
  })
})
