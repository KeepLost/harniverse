/**
 * Remote brokers and recipients through the authority's real link: what the client sends, how it reads answers, an
 * instance it cannot reach, and a real push into a second home. A scripted peer stands under the link where the other
 * side is no home of its own; the link client alone is unit-tested where no authority provides the channel.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  NetworkError, resourceDigestOf, type NetworkId, type NetworkNodeId, type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import { admit, commit } from '../../network-authority/tests/harness.ts'
import { identity, readmit, withdraw, type Identity } from '../../network-governance/tests/harness.ts'
import type { QueuePublishInput, QueueRef } from '../src/types.ts'
import { auditResource, publishResource } from '../src/wire.ts'
import { addressOf, boot, cleanup, grantRule, node, rooted, serving, stored, temporary, unusedPort, type Rig } from './harness.ts'
import { ScriptedPeer } from './support/loopback.ts'
import { FakeLinks, ScriptedAuthority, authority, links } from './support/services.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** One typed refusal; throws naming anything else. */
async function refusal(run: () => Promise<unknown>): Promise<{ readonly reason: string; readonly detail: string }> {
  try {
    await run()
  } catch (error) {
    if (error instanceof NetworkError) return { reason: error.reason, detail: error.detail }
    throw error
  }
  throw new Error('expected a refusal')
}

/** A queue another instance brokers: the root admits a child, the child registers the queue under a rule the root issued. */
async function remoteQueue(rig: Rig): Promise<{ ref: QueueRef; child: Identity; decision: SignedDecision }> {
  const { child, decision } = await admit(rig)
  const ruleId = await grantRule(rig.ctx, child.nodeId, ['queue.create'])
  await commit(rig, { type: 'queue.register', queueId: 'remote', basis: ruleId, approvals: [] }, child)
  return { ref: { networkId: rig.networkId, brokerId: child.nodeId, queueId: 'remote' }, child, decision }
}

/** The inbox entries of one home, in arrival order. */
async function inboxOf(home: string): Promise<Array<Record<string, unknown>>> {
  return Object.values((await stored(home)).tables.inbox ?? {})
    .map(entry => entry as Record<string, unknown>)
    .sort((left, right) => Number(left.seq) - Number(right.seq))
}

/** The message records of one home's broker log, by offset. */
async function messagesOf(home: string): Promise<Array<Record<string, unknown>>> {
  return Object.values((await stored(home)).tables.messages ?? {})
    .map(message => message as Record<string, unknown>)
    .sort((left, right) => Number(left.offset) - Number(right.offset))
}

const NOW = 1_800_000_000_000
const RANGE = { fromOffset: 0, toOffset: 0, reason: 'remote audit' }

/** The Remote calls of one rig's root to the queue another instance brokers. */
function clientCalls(queue: Rig['ctx']['networkQueue'], ref: QueueRef, message: QueuePublishInput): Array<() => Promise<unknown>> {
  return [
    () => queue.publish(ref, message), () => queue.subscribe(ref), () => queue.unsubscribe(ref),
    () => queue.auditRead(ref, RANGE), () => queue.pull(ref, 0), () => queue.ack(ref, 0),
  ]
}

describe('a remote broker through the authority\'s link', () => {
  it('answers BROKER_UNAVAILABLE while no registered address reaches the broker, when it cannot be enrolled at, and when it answers without a typed reason', async () => {
    const rig = await rooted({ births: true })
    const queue = rig.ctx.networkQueue
    const { ref, child } = await remoteQueue(rig)
    const unreachable = { reason: 'BROKER_UNAVAILABLE', detail: `no registered address reaches ${ref.brokerId}` }
    for (const call of clientCalls(queue, ref, { messageId: 'm1', body: 'over there' })) expect(await refusal(call)).toMatchObject(unreachable)
    const message = { messageId: 'm1', body: 'over there' }
    // An address nothing listens on: the enrollment itself fails.
    const closed = `http://127.0.0.1:${String(await unusedPort())}`
    await addressOf(rig, child.nodeId, closed)
    expect(await refusal(() => queue.publish(ref, message)))
      .toMatchObject({ reason: 'BROKER_UNAVAILABLE', detail: `the instance at ${closed} could not be reached for the business enrollment` })
    // A peer that answers without an RPC envelope, hangs up, or fails without a network reason is no broker to talk to.
    const peer = await ScriptedPeer.start()
    await addressOf(rig, child.nodeId, peer.origin)
    peer.answer = () => ({ raw: 'not an envelope' })
    expect(await refusal(() => queue.publish(ref, message))).toMatchObject({ reason: 'BROKER_UNAVAILABLE', detail: 'the instance answered without the RPC envelope' })
    peer.answer = () => ({ hangup: true })
    expect(await refusal(() => queue.auditRead(ref, RANGE))).toMatchObject({ reason: 'BROKER_UNAVAILABLE', detail: `the instance at ${peer.origin} could not be reached` })
    peer.answer = () => ({ raw: '', status: 500 })
    expect(await refusal(() => queue.pull(ref, 0))).toMatchObject({ reason: 'BROKER_UNAVAILABLE', detail: 'the instance answered HTTP 500' })
    peer.answer = () => ({ refused: { reason: 'AUTHORITY_UNAVAILABLE', detail: 'this home is bound to no network' } })
    expect(await refusal(() => queue.ack(ref, 0))).toMatchObject({ reason: 'BROKER_UNAVAILABLE', detail: 'this home is bound to no network' })
    // A typed refusal of the broker keeps its own reason.
    peer.answer = () => ({ refused: { reason: 'BROKER_FULL', detail: 'the remote broker is full' } })
    expect(await refusal(() => queue.publish(ref, message))).toMatchObject({ reason: 'BROKER_FULL', detail: 'the remote broker is full' })
    expect(peer.calls.map(call => call.method)).toEqual(['networkQueue/publish', 'networkQueue/audit', 'networkQueue/pull', 'networkQueue/ack', 'networkQueue/publish'])
    // Every call rode the authority's business channel, which enrolls at the peer as this root.
    expect(peer.enrollments.length).toBeGreaterThan(0)
    expect(new Set(peer.enrollments)).toEqual(new Set([rig.rootId]))
  })

  it('sends every Remote under a permit the root issued for this instance at that broker, and reads the answers it gets', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted({ births: true })
    const queue = rig.ctx.networkQueue
    const { ref, decision } = await remoteQueue(rig)
    if (decision.decision.delta.kind !== 'admission.opened') throw new Error('the admission decision is missing')
    const senderPath = [decision.decision.delta.admission.admissionId]
    const peer = await ScriptedPeer.start()
    await addressOf(rig, ref.brokerId, peer.origin)
    const answers: Record<string, unknown> = {
      'networkQueue/publish': { offset: 5 },
      'networkQueue/audit': {
        entries: [{ offset: 0, sender: ref.brokerId, messageId: 'm', target: 'subscribers', body: 'from afar', acceptedAt: 1, deliverUntil: 2 }],
        audit: { caller: rig.rootId, reason: 'remote audit', at: 3, fromOffset: 0, toOffset: 0, count: 1 },
      },
      'networkQueue/pull': {
        entries: [{ envelope: { queueRef: ref, messageId: 'p', sender: ref.brokerId, target: { kind: 'instance', id: rig.rootId }, body: 'pulled', deliverUntil: NOW + 60_000 }, offset: 4, paths: { sender: senderPath, recipient: [] } }],
        through: 4,
      },
      'networkQueue/ack': { through: 4 },
    }
    peer.answer = call => ({ value: answers[call.method] })
    const aimed = { kind: 'instance', id: rig.rootId } as const
    expect(await queue.publish(ref, { messageId: 'm1', body: 'over there', target: aimed, deliverUntil: NOW + 5_000 })).toEqual({ offset: 5 })
    interface Sent {
      readonly token: { actorId: NetworkNodeId; executorId: NetworkNodeId; action: string; resourceDigest: string }
      readonly envelope: object
    }
    const sent = peer.calls.at(-1)?.params as unknown as Sent
    expect(sent.token).toMatchObject({
      actorId: rig.rootId, executorId: ref.brokerId, action: 'queue.publish',
      resourceDigest: resourceDigestOf(publishResource({ queueRef: ref, messageId: 'm1', sender: rig.rootId, target: aimed, body: 'over there' })),
    })
    expect(sent.envelope).toEqual({ queueRef: ref, messageId: 'm1', sender: rig.rootId, target: aimed, body: 'over there', deliverUntil: NOW + 5_000 })

    await queue.subscribe(ref, { sessionId: 'session-1' })
    expect(peer.calls.at(-1)?.method).toBe('networkQueue/subscribe')
    expect(Object.values((await stored(rig.home)).tables.subscriptions ?? {})).toMatchObject([{ subscriberId: rig.rootId, sessionId: 'session-1' }])
    await queue.unsubscribe(ref)
    expect(peer.calls.at(-1)?.method).toBe('networkQueue/unsubscribe')
    expect((await stored(rig.home)).tables.subscriptions).toEqual({})

    expect((await queue.auditRead(ref, RANGE)).audit).toMatchObject({ caller: rig.rootId, count: 1 })
    const audit = peer.calls.at(-1)?.params as unknown as { token: { action: string; resourceDigest: string }; reason: string }
    expect(audit.token).toMatchObject({ action: 'queue.audit', resourceDigest: resourceDigestOf(auditResource(ref, 0, 0)) })
    expect(audit.reason).toBe('remote audit')

    const pulled = await queue.pull(ref, 3)
    expect(pulled.through).toBe(4)
    expect(pulled.entries).toMatchObject([{ offset: 4, messageId: 'p', body: 'pulled', state: 'pending' }])
    expect(await queue.pull(ref, 4)).toMatchObject({ entries: [{ offset: 4 }], through: 4 })
    expect(await queue.ack(ref, 4)).toBe(4)
    expect(peer.calls.map(call => [call.method, (call.params.token as { action: string }).action])).toEqual([
      ['networkQueue/publish', 'queue.publish'], ['networkQueue/subscribe', 'queue.subscribe'], ['networkQueue/unsubscribe', 'queue.subscribe'],
      ['networkQueue/audit', 'queue.audit'], ['networkQueue/pull', 'queue.read'], ['networkQueue/pull', 'queue.read'], ['networkQueue/ack', 'queue.read'],
    ])
  })

  it('refuses an answer the peer wrote wrong instead of trusting it', async () => {
    const rig = await rooted({ births: true })
    const queue = rig.ctx.networkQueue
    const { ref } = await remoteQueue(rig)
    const peer = await ScriptedPeer.start()
    await addressOf(rig, ref.brokerId, peer.origin)
    // The peer answers a void Remote's answer to a publish: no offset at all.
    expect(await refusal(() => queue.publish(ref, { messageId: 'm1', body: 'b' }))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'publish answer must be an object' })
    peer.answer = () => ({ value: { offset: -1 } })
    expect(await refusal(() => queue.publish(ref, { messageId: 'm1', body: 'b' }))).toMatchObject({ detail: 'publish answer offset must be a safe integer of at least 0' })
    expect(await refusal(() => queue.auditRead(ref, RANGE))).toMatchObject({ detail: 'audit page must carry exactly entries, audit' })
    peer.answer = () => ({ value: { entries: [], audit: { caller: rig.rootId, reason: 'r', at: 1, fromOffset: 0, toOffset: 0, count: 0 } } })
    expect(await refusal(() => queue.pull(ref, 0))).toMatchObject({ detail: 'pull answer must carry exactly entries, through' })
    expect(await refusal(() => queue.ack(ref, 0))).toMatchObject({ detail: 'ack answer must carry exactly through' })
    peer.answer = () => ({ value: { through: 2 } })
    expect(await queue.ack(ref, 0)).toBe(2)
  })
})

// ---- The link client alone, and a push into a second home ----

describe('the link client without the authority\'s channel', () => {
  it('answers BROKER_UNAVAILABLE without a link port, and when the link cannot be made or fails for no typed reason', async () => {
    const ctx = await boot(await temporary(), { alone: true })
    const self = identity().nodeId
    const broker = identity().nodeId
    const ref: QueueRef = { networkId: brandString<NetworkId>(identity().nodeId), brokerId: broker, queueId: 'remote' }
    const scripted = new ScriptedAuthority(self, ref)
    await ctx.plugin(authority(scripted))
    const queue = ctx.networkQueue
    const message = { messageId: 'm1', body: 'over there' }
    for (const call of clientCalls(queue, ref, message)) {
      expect(await refusal(call)).toMatchObject({ reason: 'BROKER_UNAVAILABLE', detail: 'no link service reaches other instances' })
    }
    expect(scripted.issued.map(input => [input.actorId, input.action])).toEqual([
      [self, 'queue.publish'], [self, 'queue.subscribe'], [self, 'queue.subscribe'], [self, 'queue.audit'], [self, 'queue.read'], [self, 'queue.read'],
    ])
    const port = new FakeLinks()
    await ctx.plugin(links(port))
    port.unreachable = 'every link is down'
    expect(await refusal(() => queue.publish(ref, message))).toMatchObject({ reason: 'BROKER_UNAVAILABLE', detail: 'every link is down' })
    port.unreachable = undefined
    port.answer = async () => {
      throw new Error('the peer crashed')
    }
    expect(await refusal(() => queue.publish(ref, message))).toMatchObject({ reason: 'BROKER_UNAVAILABLE', detail: 'the peer crashed' })
    port.answer = async () => {
      throw 'the peer hung up'
    }
    expect(await refusal(() => queue.publish(ref, message))).toMatchObject({ reason: 'BROKER_UNAVAILABLE', detail: 'the peer hung up' })
    port.answer = async () => {
      throw new NetworkError('AUTHORITY_UNAVAILABLE', 'the peer is down')
    }
    expect(await refusal(() => queue.publish(ref, message))).toMatchObject({ reason: 'BROKER_UNAVAILABLE', detail: 'the peer is down' })
    port.answer = async () => {
      throw new NetworkError('BROKER_FULL', 'the remote broker is full')
    }
    expect(await refusal(() => queue.publish(ref, message))).toMatchObject({ reason: 'BROKER_FULL', detail: 'the remote broker is full' })
    // The link that could not be made carried nothing; the four calls that reached the port did.
    expect(port.invocations.map(call => [call.instanceId, call.method])).toEqual(new Array(4).fill([broker, 'networkQueue/publish']))
  })
})

describe('a push into a second home', () => {
  it('lands in the node home under a permit the root signed for it, and is skipped once its admission path moved', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await serving()
    const admitted = await admit(rig)
    const member = await node(rig, admitted)
    const target = { kind: 'instance', id: admitted.child.nodeId } as const
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    await queue.publish(ref, { messageId: 'n1', body: 'for the node', target })
    await queue.flush()
    expect(await inboxOf(member.home)).toMatchObject([{ seq: 1, queueRef: ref, offset: 0, messageId: 'n1', body: 'for the node', state: 'pending' }])
    expect(member.carrier.seen.filter(path => path.includes('/api/networkQueue/deliver'))).toEqual(['POST /api/networkQueue/deliver'])
    expect(await messagesOf(rig.home)).toMatchObject([{ deliveries: [{ recipientId: admitted.child.nodeId, state: 'delivered', at: NOW }] }])

    const opened = rig.ctx.networkAuthority.snapshot()?.decisions.find(record => record.delta.kind === 'admission.opened' && record.delta.edge.childId === admitted.child.nodeId)
    if (opened === undefined || opened.delta.kind !== 'admission.opened') throw new Error('the admission decision is missing')
    await commit(rig, withdraw(opened.delta.admission.admissionId))
    await member.ctx.networkAuthority.sync()
    await queue.publish(ref, { messageId: 'n2', body: 'while withdrawn', target })
    await queue.flush()
    expect(await inboxOf(member.home)).toHaveLength(1)
    expect((await messagesOf(rig.home)).at(-1)).toMatchObject({ messageId: 'n2', deliveries: [{ state: 'pending' }] })

    await commit(rig, readmit(opened.delta.edge.edgeId, 'root'))
    await member.ctx.networkAuthority.sync()
    await queue.flush()
    expect((await messagesOf(rig.home)).at(-1)).toMatchObject({ messageId: 'n2', deliveries: [{ state: 'skipped', skipReason: 'path-closed' }] })
    expect(await inboxOf(member.home)).toMatchObject([{ body: 'for the node' }, { body: 'while withdrawn', state: 'skipped', skipReason: 'path-closed' }])
  })

  it('never reaches a home that stands in no network and leaves the copy pending', async () => {
    const rig = await rooted({ births: true })
    const { child } = await admit(rig)
    const queue = rig.ctx.networkQueue
    const ref = await queue.createQueue('orders')
    // The node's registered address leads to a home bound to no network: that home refuses the broker's enrollment.
    const strangerHome = await temporary()
    const stranger = await boot(strangerHome, { serving: 'bypass' })
    const origin = `http://127.0.0.1:${String((stranger.get('webServer') as { port: number }).port)}`
    expect(await rig.ctx.networkAuthority.command({ type: 'endpoint.register', endpointId: origin, instanceId: child.nodeId })).toMatchObject({ ok: true })
    await queue.publish(ref, { messageId: 'n1', body: 'nowhere', target: { kind: 'instance', id: child.nodeId } })
    await queue.flush()
    expect(await messagesOf(rig.home)).toMatchObject([{ deliveries: [{ state: 'pending' }] }])
    await expect(stranger.networkQueue.readInbox()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    // The stranger's queue domain was never written: no delivery reached its Remotes.
    await expect(stored(strangerHome)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
