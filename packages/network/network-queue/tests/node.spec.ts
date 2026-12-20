/**
 * A node that brokers: it registers under a rule over its control channel, publishes and receives as itself, pushes to
 * its ancestor under a permit the root issues to the broker, is audited by that ancestor over the real link, refuses a
 * sibling, and a moved admission path closes what it published or receives.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resourceDigestOf, type NetworkAction, type NetworkPermit } from '@deepseek-ai/dsh-network-governance'
import { admit, commit, storedTables } from '../../network-authority/tests/harness.ts'
import { BIRTH_ACCOUNT, birth, grant, identity, readmit, withdraw } from '../../network-governance/tests/harness.ts'
import { auditResource, readResource } from '../src/wire.ts'
import { NOW, cleanup, node, serving, stored, type NodeRig } from './harness.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** One message record of a home's broker log. */
interface Row {
  readonly offset: number
  readonly messageId: string
  readonly deliveries: readonly { readonly state: string; readonly skipReason?: string }[]
}

/** The messages of one home's broker log, by offset. */
async function messagesOf(home: string): Promise<Row[]> {
  return Object.values((await stored(home)).tables.messages ?? {})
    .map(message => message as Row)
    .sort((left, right) => left.offset - right.offset)
}

/** The `networkQueue/*` Remotes a carrier forwarded to its home. */
function received(member: NodeRig): string[] {
  return member.carrier.seen.filter(path => path.includes('/api/networkQueue/'))
}

/** The permits the root of one home issued and how each was spent, as its ledger holds them. */
interface Spend {
  readonly permit: NetworkPermit
  readonly settlement?: { readonly kind: string }
}

async function permitsOf(home: string): Promise<Spend[]> {
  return Object.values((await storedTables(home)).permits ?? {}).map(row => row as unknown as Spend)
}

/** Boot a serving root, bear one child under a rule that lets it broker, and boot that child as a node of the rig. */
async function brokering(actions: readonly NetworkAction[]) {
  const rig = await serving()
  const broker = await admit(rig)
  const create = grant(broker.child.nodeId, { actions, targets: [{ kind: 'node', id: broker.child.nodeId }] })
  await commit(rig, create)
  return { rig, broker, create, member: await node(rig, broker) }
}

const BROKER_ACTIONS = ['queue.create', 'queue.publish', 'queue.subscribe', 'queue.read'] as const satisfies readonly NetworkAction[]

describe('a node that brokers', () => {
  it('registers under a rule, receives and pushes as itself, answers its ancestor over the link, refuses a sibling, and closes its own queue', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const { rig, broker, create, member } = await brokering(BROKER_ACTIONS)
    const sibling = await admit(rig)
    await commit(rig, grant(sibling.child.nodeId, { actions: ['queue.audit'], targets: [{ kind: 'node', id: broker.child.nodeId }] }))
    const peer = await node(rig, sibling)
    const home = member.ctx
    await expect(home.networkQueue.createQueue('node-q', { basis: 'root' })).rejects.toMatchObject({ reason: 'DENIED', detail: 'only the root acts without a basis rule' })
    expect(home.networkAuthority.snapshot()?.registrations ?? []).toEqual([])
    const ref = await home.networkQueue.createQueue('node-q', { basis: create.rule.ruleId })
    expect(ref).toEqual({ networkId: rig.networkId, brokerId: broker.child.nodeId, queueId: 'node-q' })
    expect(home.networkAuthority.snapshot()?.registrations).toMatchObject([{ brokerId: broker.child.nodeId, queueId: 'node-q' }])
    await expect(home.networkQueue.createQueue('node-q', { basis: create.rule.ruleId })).resolves.toEqual(ref)

    await home.networkQueue.subscribe(ref)
    expect(await home.networkQueue.publish(ref, { messageId: 'n1', body: 'mine' })).toEqual({ offset: 0 })
    await home.networkQueue.flush()
    expect(await home.networkQueue.readInbox()).toMatchObject([{ messageId: 'n1', state: 'pending' }])
    // The node broker pushes to its ancestor: the root issues the permit to the broker and consumes it as the executor.
    expect(await home.networkQueue.publish(ref, { messageId: 'n2', body: 'for the root', target: { kind: 'instance', id: rig.rootId } })).toEqual({ offset: 1 })
    await home.networkQueue.flush()
    expect(await messagesOf(member.home)).toMatchObject([
      { deliveries: [{ recipientId: broker.child.nodeId, state: 'delivered' }] },
      { deliveries: [{ recipientId: rig.rootId, state: 'delivered', at: NOW }] },
    ])
    expect(await rig.ctx.networkQueue.readInbox()).toMatchObject([{ queueRef: ref, offset: 1, messageId: 'n2', sender: broker.child.nodeId, body: 'for the root', state: 'pending' }])
    const pushed = (await permitsOf(rig.home))
      .find(row => row.permit.actorId === broker.child.nodeId && row.permit.executorId === rig.rootId)
    expect(pushed).toMatchObject({
      permit: {
        actorId: broker.child.nodeId, executorId: rig.rootId, action: 'queue.read', resourceDigest: resourceDigestOf(readResource(ref, 1, rig.rootId)),
      },
      settlement: { kind: 'consumed' },
    })
    expect(await home.networkQueue.pull(ref, 0)).toMatchObject({ entries: [{ offset: 0 }], through: 1 })
    expect(await home.networkQueue.ack(ref, 0)).toBe(0)
    expect(await home.networkQueue.ack(ref, 1)).toBe(1)

    // The ancestor audits through the broker's registered address; a sibling holds no registration to resolve.
    const page = await rig.ctx.networkQueue.auditRead(ref, { fromOffset: 0, toOffset: 1, reason: 'ancestor review' })
    expect(page.audit).toMatchObject({ caller: rig.rootId, count: 2 })
    expect(page.entries.map(entry => entry.sender)).toEqual([broker.child.nodeId, broker.child.nodeId])
    expect(received(member)).toEqual(['POST /api/networkQueue/audit'])
    await expect(peer.ctx.networkQueue.auditRead(ref, { fromOffset: 0, toOffset: 0, reason: 'sibling reads' })).rejects.toMatchObject({ reason: 'NOT_FOUND', detail: 'unknown queue' })
    expect(received(peer)).toEqual([])

    // A descendant holding a permit the root issued is refused by the broker itself, and the refusal is in the trail.
    const childRule = grant(broker.child.nodeId, { actions: ['child.create'], targets: [{ kind: 'node', id: broker.child.nodeId }, { kind: 'host', id: BIRTH_ACCOUNT }] })
    await commit(rig, childRule)
    const grandchild = identity()
    await commit(rig, birth(broker.child.nodeId, grandchild, { basis: childRule.rule.ruleId }), broker.child)
    await commit(rig, grant(grandchild.nodeId, { actions: ['queue.audit'], targets: [{ kind: 'node', id: broker.child.nodeId }] }))
    await home.networkAuthority.sync()
    const snooping = await rig.ctx.networkAuthority.authorize({
      actorId: grandchild.nodeId, action: 'queue.audit', targets: [{ kind: 'node', id: broker.child.nodeId }], resource: auditResource(ref, 0, 0), approvals: [],
    }, { executorId: broker.child.nodeId })
    if (snooping.kind !== 'permit') throw new Error(snooping.rejection.detail)
    await expect(home.networkQueue.auditOverLink({ token: snooping.permit, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'descendant reads' })).rejects.toMatchObject({ code: 'network-failed', details: { reason: 'DENIED' } })
    const past = await rig.ctx.networkAuthority.authorize({
      actorId: rig.rootId, action: 'queue.audit', targets: [{ kind: 'node', id: rig.rootId }], resource: auditResource(ref, 5, 5), approvals: [],
    }, { executorId: broker.child.nodeId })
    if (past.kind !== 'permit') throw new Error(past.rejection.detail)
    await expect(home.networkQueue.auditOverLink({ token: past.permit, queueRef: ref, fromOffset: 5, toOffset: 5, reason: 'past the end' }))
      .rejects.toMatchObject({ details: { reason: 'INVALID_COMMAND' }, message: 'network: INVALID_COMMAND (the range starts past the end of the log)' })
    expect(Object.values((await stored(member.home)).tables.audits ?? {})).toMatchObject([
      { seq: 1, caller: rig.rootId, outcome: 'granted', count: 2 },
      { seq: 2, caller: grandchild.nodeId, outcome: 'denied', count: 0, reason: 'descendant reads' },
    ])

    await expect(rig.ctx.networkQueue.closeQueue(ref, 'not yours')).rejects.toMatchObject({ reason: 'DENIED', detail: 'only the broker closes a queue' })
    await home.networkQueue.closeQueue(ref, 'retired')
    expect(home.networkAuthority.snapshot()?.registrations).toMatchObject([{ queueId: 'node-q', closedRevision: expect.any(Number) as number }])
    await expect(home.networkQueue.publish(ref, { messageId: 'n3', body: 'closed' })).rejects.toMatchObject({ reason: 'DENIED', detail: 'the queue is closed' })
  })

  it('publishes to its ancestor over the link and has its delivery closed once its own admission path moves', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const { rig, broker, member } = await brokering(['queue.publish'])
    await member.ctx.networkAuthority.sync()
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.subscribe(ref)
    await member.ctx.networkAuthority.sync()
    expect(await member.ctx.networkQueue.publish(ref, { messageId: 'from-the-node', body: 'hello root' })).toEqual({ offset: 0 })
    const opened = rig.ctx.networkAuthority.snapshot()?.decisions.find(record => record.delta.kind === 'admission.opened' && record.delta.edge.childId === broker.child.nodeId)
    if (opened === undefined || opened.delta.kind !== 'admission.opened') throw new Error('the admission decision is missing')
    await commit(rig, withdraw(opened.delta.admission.admissionId))
    await commit(rig, readmit(opened.delta.edge.edgeId, 'root'))
    await queue.flush()
    await member.ctx.networkAuthority.sync()
    expect(await member.ctx.networkQueue.publish(ref, { messageId: 'readmitted', body: 'hello again' })).toEqual({ offset: 1 })
    await queue.flush()
    expect(await messagesOf(rig.home)).toMatchObject([
      { messageId: 'from-the-node', deliveries: [{ state: 'skipped', skipReason: 'path-closed' }] },
      { messageId: 'readmitted', deliveries: [{ recipientId: rig.rootId, state: 'delivered' }] },
    ])
    expect(await queue.readInbox()).toMatchObject([{ messageId: 'from-the-node', state: 'skipped', skipReason: 'path-closed' }, { messageId: 'readmitted', state: 'pending' }])
    expect(received(member)).toEqual([])
  })
})
