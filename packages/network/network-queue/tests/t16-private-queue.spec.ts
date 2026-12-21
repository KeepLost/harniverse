/**
 * Acceptance row T16 (N6, lane C): a subtree broker's private queue over the real authority and the real queue
 * service, three homes reached over loopback. A sibling is refused; the root reads the body and the audit trail
 * through the sub-broker and copies no body itself; a broker that is offline, a body retention removed, and a full
 * disk are three distinct answers, never an empty history.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetworkError } from '@deepseek-ai/dsh-network-governance'
import { admit, commit } from '../../network-authority/tests/harness.ts'
import { grant } from '../../network-governance/tests/harness.ts'
import type { QueueRef } from '../src/types.ts'
import { NOW, cleanup, node, serving, stored, type Admitted, type NodeRig, type Rig, type StoredDocument } from './harness.ts'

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

/** One audit record of a broker's trail. */
type Audit = Record<string, unknown>

/** The audit trail of one home's brokers, by arrival number. */
async function auditsOf(home: string): Promise<Audit[]> {
  return Object.entries((await stored(home)).tables.audits ?? {})
    .sort(([left], [right]) => Number(left) - Number(right))
    .map(([, record]) => record as Audit)
}

/** One table of one home's network queue domain; empty where the home wrote nothing, document included. */
async function tableOf(home: string, table: string): Promise<Record<string, unknown>> {
  let document: StoredDocument
  try {
    document = await stored(home)
  } catch (error) {
    // A home that never wrote its domain holds no document at all, which is the emptiest table there is.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return {}
  }
  return document.tables[table] ?? {}
}

const RETENTION_MS = 1_000
const BUDGET_BYTES = 20
const BODY = 'the private body'
const RANGE = { fromOffset: 0, toOffset: 0, reason: 'quarterly review' } as const

/** The private queue's broker, its sibling, and the queue the broker registered under a rule the root issued. */
interface Private {
  readonly rig: Rig
  readonly ref: QueueRef
  readonly broker: NodeRig
  readonly sibling: NodeRig
  readonly admitted: { readonly broker: Admitted; readonly sibling: Admitted }
}

/** Boot the root, a child that brokers under its own rule, and a second child of the root that holds an audit rule naming the broker. */
async function privateQueue(): Promise<Private> {
  const rig = await serving()
  const broker = await admit(rig)
  const sibling = await admit(rig)
  const create = grant(broker.child.nodeId, {
    actions: ['queue.create', 'queue.publish', 'queue.subscribe', 'queue.read', 'queue.audit'], targets: [{ kind: 'node', id: broker.child.nodeId }],
  })
  await commit(rig, create)
  await commit(rig, grant(sibling.child.nodeId, { actions: ['queue.audit'], targets: [{ kind: 'node', id: broker.child.nodeId }] }))
  const brokerHome = await node(rig, broker, { queue: { retentionMs: RETENTION_MS, diskBudgetBytes: BUDGET_BYTES } })
  const siblingHome = await node(rig, sibling)
  const ref = await brokerHome.ctx.networkQueue.createQueue('private', { basis: create.rule.ruleId })
  expect(ref).toEqual({ networkId: rig.networkId, brokerId: broker.child.nodeId, queueId: 'private' })
  return { rig, ref, broker: brokerHome, sibling: siblingHome, admitted: { broker, sibling } }
}

describe('T16: a private queue of a subtree broker', () => {
  it('refuses the sibling at every read, and hands the root the body and the audit trail through the sub-broker while the root copies no body', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const { rig, ref, broker, sibling, admitted } = await privateQueue()
    expect(await broker.ctx.networkQueue.publish(ref, { messageId: 'm1', body: BODY, target: { kind: 'instance', id: admitted.broker.child.nodeId } })).toEqual({ offset: 0 })
    await broker.ctx.networkQueue.subscribe(ref)
    await broker.ctx.networkQueue.flush()
    expect(await broker.ctx.networkQueue.readInbox()).toMatchObject([{ offset: 0, messageId: 'm1', sender: admitted.broker.child.nodeId, body: BODY, state: 'pending' }])

    // The sibling holds an audit rule naming the broker and is still refused: the queue is outside its read domain.
    for (const read of [
      () => sibling.ctx.networkQueue.auditRead(ref, RANGE),
      () => sibling.ctx.networkQueue.pull(ref, 0),
      () => sibling.ctx.networkQueue.subscribe(ref),
      () => sibling.ctx.networkQueue.publish(ref, { messageId: 'as-the-sibling', body: 'let me in' }),
    ]) {
      expect(await refusal(read)).toMatchObject({ reason: 'NOT_FOUND', detail: 'unknown queue' })
    }
    expect(sibling.ctx.networkAuthority.snapshot()).toMatchObject({ registrations: [] })
    expect(await auditsOf(broker.home)).toEqual([])
    // A sibling may enroll at the broker, since an address is a routing clue; no read is granted over that link either.
    await expect(sibling.ctx.networkLinks.link(admitted.broker.child.nodeId)).resolves.toBeDefined()

    // The root audits through the sub-broker: the page and the record of the read are the broker's.
    const page = await rig.ctx.networkQueue.auditRead(ref, RANGE)
    expect(page.entries).toMatchObject([{ offset: 0, messageId: 'm1', sender: admitted.broker.child.nodeId, body: BODY, acceptedAt: NOW, deliverUntil: NOW + 86_400_000 }])
    expect(page.audit).toEqual({ caller: rig.rootId, reason: 'quarterly review', at: NOW, fromOffset: 0, toOffset: 0, count: 1 })
    expect(broker.carrier.seen.filter(path => path.includes('/api/networkQueue/audit'))).toEqual(['POST /api/networkQueue/audit'])
    expect(await auditsOf(broker.home)).toEqual([
      { seq: 1, caller: rig.rootId, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'quarterly review', at: NOW, outcome: 'granted', count: 1 },
    ])
    // The root copied nothing: the body exists only at the broker.
    expect(await tableOf(rig.home, 'messages')).toEqual({})
    expect(await tableOf(rig.home, 'inbox')).toEqual({})
    expect(await tableOf(sibling.home, 'inbox')).toEqual({})
    expect(Object.values(await tableOf(broker.home, 'messages'))).toMatchObject([{ messageId: 'm1', body: BODY }])
  })

  it('answers an offline broker, a retention gap, and a full disk as three distinct results, never an empty history', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const { rig, ref, broker } = await privateQueue()
    expect(await broker.ctx.networkQueue.publish(ref, { messageId: 'm1', body: BODY, target: 'subscribers' })).toEqual({ offset: 0 })

    // A broker that cannot be reached is unavailable; nothing pretends the log was read.
    broker.carrier.goOffline()
    const offline = await refusal(() => rig.ctx.networkQueue.auditRead(ref, RANGE))
    expect(offline.reason).toBe('BROKER_UNAVAILABLE')
    expect(offline.detail).toContain('could not be reached for the business enrollment')
    expect(await auditsOf(broker.home)).toEqual([])
    broker.carrier.goOnline()
    expect((await rig.ctx.networkQueue.auditRead(ref, RANGE)).entries).toHaveLength(1)

    // A broker past its disk budget refuses the publish and keeps what it holds; the root hears the broker's own reason.
    expect(await refusal(() => broker.ctx.networkQueue.publish(ref, { messageId: 'm2', body: '12345' })))
      .toMatchObject({ reason: 'BROKER_FULL', detail: 'the message bodies the broker keeps would exceed the disk budget' })
    expect(await refusal(() => rig.ctx.networkQueue.publish(ref, { messageId: 'from-root', body: '12345' }))).toMatchObject({ reason: 'BROKER_FULL' })
    expect((await rig.ctx.networkQueue.auditRead(ref, RANGE)).entries.map(entry => entry.messageId)).toEqual(['m1'])

    // Once retention removed the body, the range is a gap and not an empty page; the gap is in the trail too.
    vi.setSystemTime(NOW + RETENTION_MS)
    await broker.ctx.networkQueue.flush()
    expect(await tableOf(broker.home, 'messages')).toEqual({})
    expect(await refusal(() => rig.ctx.networkQueue.auditRead(ref, RANGE))).toMatchObject({ reason: 'RETENTION_GAP', detail: 'retention removed messages of the requested range' })
    expect(await refusal(() => broker.ctx.networkQueue.auditRead(ref, RANGE))).toMatchObject({ reason: 'RETENTION_GAP' })
    expect((await auditsOf(broker.home)).map(record => [record.seq, record.caller, record.outcome, record.count])).toEqual([
      [1, rig.rootId, 'granted', 1],
      [2, rig.rootId, 'granted', 1],
      [3, rig.rootId, 'retention-gap', 0],
      [4, broker.who.nodeId, 'retention-gap', 0],
    ])
    expect(await tableOf(rig.home, 'messages')).toEqual({})
  })
})
