/** The network authority through a real Loader composition: durable commits, read domains, permits, node projections, and recovery. */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { verifyPeerSignature, writeInstanceIdentity } from '@deepseek-ai/dsh-peer-protocol'
import {
  decisionMessage,
  type AuthorizationInput,
  type ConsumeExpectation,
  type HostAccountId,
  type NetworkAdmissionId,
  type NetworkEnvelope,
  type NetworkOperation,
  type NetworkPermit,
  type NetworkReceipt,
  type NetworkId,
  type NetworkNodeId,
  type NetworkRuleId,
  type SignedDecision,
  PERMIT_MAX_LIFETIME_MS,
} from '@deepseek-ai/dsh-network-governance'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { NodeBinding } from '../src/types.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { birth, grant, identity, NOW, withdraw, type BirthInit, type GrantInit, type Identity } from '../../network-governance/tests/harness.ts'
import { FAULT_ENV } from './support/faulty-json.ts'
import {
  accepted,
  boot,
  cleanup,
  digestOf,
  envelope,
  pageOf,
  proofOf,
  refused,
  rooted,
  temporary,
  treeOf,
  type BootOptions,
  type Rig,
} from './harness.ts'

afterEach(async () => {
  process.env[FAULT_ENV] = ''
  vi.useRealTimers()
  await cleanup()
})

/** Commit one operation through a signed command. */
async function commit<O extends NetworkOperation>(
  rig: Rig, actor: Identity, operation: O,
): Promise<{ receipt: NetworkReceipt; operation: O }> {
  const status = await rig.status()
  const answer = accepted(await rig.ctx.networkAuthority.apply({ envelope: envelope(rig.networkId, status.revision, actor, operation) }))
  return { receipt: answer.receipt, operation }
}

/** Create one child through a committed birth. */
async function childOf(rig: Rig, parent = rig.root, init: BirthInit = {}): Promise<{ child: Identity; admissionId: BirthInit['admissionId'] }> {
  const child = identity()
  const { operation } = await commit(rig, parent, birth(parent.nodeId, child, init))
  return { child, admissionId: operation.admissionId }
}

/** Issue one rule the root delegates. */
async function ruleFor(rig: Rig, holder: Identity, actions: GrantInit['actions']): Promise<NetworkRuleId> {
  return (await commit(rig, rig.root, grant(holder.nodeId, { actions, targets: [{ kind: 'node', id: holder.nodeId }] }))).operation.rule.ruleId
}

/** One data request the given node may run under a rule on its own node. */
function rest(actor: Identity, path = '/orders/1'): AuthorizationInput {
  return {
    actorId: actor.nodeId,
    action: 'rest.call',
    targets: [{ kind: 'node', id: actor.nodeId }],
    resource: { origin: 'https://orders.example', method: 'GET', path },
    approvals: [],
  }
}

/** Ask the root for a permit; throws naming the rejection when it refused. */
async function permitFor(rig: Rig, input: AuthorizationInput, executor: Identity): Promise<NetworkPermit> {
  const issued = await rig.ctx.networkAuthority.authorize(input, { executorId: executor.nodeId })
  if (issued.kind !== 'permit') throw new Error(issued.rejection.detail)
  return issued.permit
}

/** What the executor of one request is asked to run. */
function expectation(input: AuthorizationInput, executor: Identity): ConsumeExpectation {
  return { executorId: executor.nodeId, actorId: input.actorId, action: input.action, resourceDigest: digestOf(input.resource) }
}

/** A second home carrying `who`'s registered identity, bound as a node of the rig's network and projecting every record so far. */
async function nodeOf(rig: Rig, who: Identity, options: BootOptions = {}): Promise<{ ctx: Context; home: string }> {
  const home = await temporary('network-authority-node-')
  await mkdir(join(home, 'peers'), { recursive: true, mode: 0o700 })
  await writeFile(join(home, 'peers', 'identity.pem'), who.privateKeyPem, { mode: 0o600 })
  await writeInstanceIdentity(home, {
    version: 1,
    instanceId: who.nodeId,
    displayName: 'network-authority-node',
    platform: 'test',
    arch: 'test',
    createdAt: new Date(0).toISOString(),
  })
  const ctx = await boot(home, options)
  const status = await rig.status()
  if (status.rootId === undefined) throw new Error('the rig has no root')
  await ctx.networkAuthority.bindNode({ networkId: rig.networkId, rootId: status.rootId, rootKey: rig.root.publicKey, hostAccountId: accountOf('2000') })
  await ctx.networkAuthority.ingest((await pageOf(rig, rig.root)).decisions)
  return { ctx, home }
}

/** Stop one booted context and boot its home again, as a restart would. */
async function restart(ctx: Context): Promise<Context> {
  const home = ctx.baseUrl === undefined ? '' : fileURLToPath(ctx.baseUrl)
  await ctx.fiber.dispose()
  return await boot(home)
}

/** Hand one node's projection every record the root committed since the node last looked. */
async function sync(node: Context, rig: Rig): Promise<void> {
  const through = (await node.networkAuthority.status()).revision
  await node.networkAuthority.ingest((await pageOf(rig, rig.root, through)).decisions)
}

/** A kernel-style account id for a node home. */
function accountOf(uid: string): HostAccountId {
  return brandString<HostAccountId>(`uid:${uid}`)
}

/** The open admission of the edge through which one node is a child. */
async function admissionOf(rig: Rig, child: Identity): Promise<NetworkAdmissionId> {
  const tree = await treeOf(rig)
  const admission = tree.admissions.find(entry => tree.edges.some(edge => edge.edgeId === entry.edgeId && edge.childId === child.nodeId))
  if (admission === undefined) throw new Error('the node has no admission')
  return admission.admissionId
}

/** R → A → B beside the sibling R → D; A may create and admit children, D holds a rule of its own. */
async function family(): Promise<{ rig: Rig; a: Identity; b: Identity; d: Identity }> {
  const rig = await rooted()
  const a = (await childOf(rig)).child
  const d = (await childOf(rig)).child
  const rule = await ruleFor(rig, a, ['child.create', 'child.join'])
  await ruleFor(rig, d, ['rest.call'])
  const b = (await childOf(rig, a, { basis: rule })).child
  return { rig, a, b, d }
}

describe('a root nobody registered yet', () => {
  it('serves nothing until the owner registers a root, and remembers the root across restarts', async () => {
    const home = await temporary()
    let ctx = await boot(home, { authority: { hostAccountId: 'uid:1000' } })
    expect(await ctx.networkAuthority.status()).toMatchObject({ mode: 'none', revision: 0, acks: [] })
    expect(ctx.networkAuthority.self).toBeUndefined()
    const apply = await ctx.networkAuthority.apply({ envelope: { command: {}, proof: { signature: '' } } as unknown as NetworkEnvelope })
    expect(refused(apply)).toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', retry: 'reconnect' })
    const read = await ctx.networkAuthority.topology({ proof: proofOf(identity(), 'network/topology', {}) })
    expect(refused(read)).toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    const created = await ctx.networkAuthority.create({})
    expect(created).toMatchObject({ mode: 'normal', revision: 0 })
    expect(created.networkId).toBeDefined()
    expect(await ctx.networkAuthority.create({})).toEqual(created)
    ctx = await restart(ctx)
    expect(await ctx.networkAuthority.status()).toEqual(created)
    expect(ctx.networkAuthority.self).toBe(created.rootId)
  })

  it('refuses to register a root without a kernel account to pin it to, and takes the account from a bound host', async () => {
    const bare = await boot(await temporary())
    await expect(bare.networkAuthority.create({})).rejects.toThrow(/kernel account/)
    const bound = await boot(await temporary(), { bind: ctx => ctx.provide('networkHost', { hostAccountId: 'uid:4242', launch: 'free' }) })
    expect((await bound.networkAuthority.create({})).rootId).toBeDefined()
  })
})

describe('committing commands', () => {
  it('commits a signed command once its record is durable and announces it with the root\'s signature', async () => {
    const rig = await rooted()
    const announced: unknown[] = []
    rig.ctx.on('network/decision', (record) => { announced.push(record) })
    const child = identity()
    const { receipt, operation } = await commit(rig, rig.root, birth(rig.root.nodeId, child))
    expect(receipt).toMatchObject({ revision: 1, affectedIds: [child.nodeId, operation.edgeId, operation.admissionId] })
    expect(announced).toHaveLength(1)
    const record = rig.ctx.networkAuthority.recordAt(1)
    if (record === undefined) throw new Error('revision one is not held')
    expect(verifyPeerSignature(rig.root.publicKey, decisionMessage(record.decision), record.signature)).toBe(true)
    expect(rig.ctx.networkAuthority.revision).toBe(1)
    expect(rig.ctx.networkAuthority.recordAt(0)).toBeUndefined()
    expect(rig.ctx.networkAuthority.recordAt(2)).toBeUndefined()
    expect((await treeOf(rig)).nodes.map(node => node.nodeId)).toEqual([rig.root.nodeId, child.nodeId])
  })

  it('answers a replay with its original receipt and the record it committed, and refuses a reused operation id, a stale revision, and a forged proof', async () => {
    const rig = await rooted()
    const first = envelope(rig.networkId, 0, rig.root, birth(rig.root.nodeId, identity()))
    const committed = accepted(await rig.ctx.networkAuthority.apply({ envelope: first }))
    const stored = rig.ctx.networkAuthority.recordAt(1)
    if (stored === undefined) throw new Error('revision one is not held')
    // A committed command answers with the record the root signed; a replay answers with that record beside its original receipt.
    expect(committed).toEqual({
      ok: true, replayed: false, receipt: { opId: first.command.opId, revision: 1, affectedIds: stored.decision.affectedIds },
      record: stored,
    })
    const replayed = accepted(await rig.ctx.networkAuthority.apply({ envelope: first }))
    expect(replayed).toEqual({ ok: true, replayed: true, receipt: committed.receipt, record: stored })
    const reused = envelope(rig.networkId, 1, rig.root, birth(rig.root.nodeId, identity()), { opId: first.command.opId })
    expect(refused(await rig.ctx.networkAuthority.apply({ envelope: reused }))).toMatchObject({ reason: 'OP_ID_CONFLICT', retry: 'never', opId: first.command.opId })
    const stale = envelope(rig.networkId, 0, rig.root, birth(rig.root.nodeId, identity()))
    expect(refused(await rig.ctx.networkAuthority.apply({ envelope: stale }))).toMatchObject({ reason: 'STALE_REVISION', retry: 'refresh', observedRevision: 1 })
    const forged = envelope(rig.networkId, 1, rig.root, birth(rig.root.nodeId, identity()))
    expect(refused(await rig.ctx.networkAuthority.apply({ envelope: { ...forged, proof: { signature: 'AAAA' } } }))).toMatchObject({ reason: 'INVALID_PROOF' })
    const unsupported = { command: { v: 2 }, proof: { signature: 'AAAA' } } as unknown as NetworkEnvelope
    expect(refused(await rig.ctx.networkAuthority.apply({ envelope: unsupported }))).toMatchObject({ reason: 'INVALID_COMMAND', retry: 'never' })
    expect((await rig.status()).revision).toBe(1)
  })

  it('reports an operation only to the node that submitted it, and only through its own signed proof', async () => {
    const rig = await rooted()
    const { child } = await childOf(rig)
    const { receipt } = await commit(rig, rig.root, birth(rig.root.nodeId, identity()))
    const opId = receipt.opId
    const ask = async (viewer: Identity, method: string, id: string) =>
      await rig.ctx.networkAuthority.operation({ proof: proofOf(viewer, method, { opId: id }), opId: id })
    const unknown = '00000000-0000-4000-8000-000000000000'
    expect(accepted(await ask(rig.root, 'network/operation', opId))).toEqual({ ok: true, status: 'committed', receipt, record: rig.ctx.networkAuthority.recordAt(2) })
    expect(accepted(await ask(rig.root, 'network/operation', unknown))).toEqual({ ok: true, status: 'absent' })
    expect(accepted(await ask(child, 'network/operation', opId))).toEqual({ ok: true, status: 'absent' })
    expect(refused(await ask(rig.root, 'network/topology', opId)).reason).toBe('INVALID_PROOF')
    expect(refused(await ask(identity(), 'network/operation', opId)).reason).toBe('INVALID_PROOF')
  })

  it('keeps every decision, acknowledgement, and receipt across a restart', async () => {
    const rig = await rooted()
    const { child } = await childOf(rig)
    const status = await rig.status()
    const opId = (await commit(rig, rig.root, birth(rig.root.nodeId, identity()))).receipt.opId
    const params = { throughRevision: 2 }
    expect(accepted(await rig.ctx.networkAuthority.ack({ proof: proofOf(child, 'network/ack', params), throughRevision: 2 }))).toEqual({ ok: true, throughRevision: 2 })
    const ctx = await restart(rig.ctx)
    expect(await ctx.networkAuthority.status()).toMatchObject({ mode: 'normal', revision: 2, networkId: rig.networkId, rootId: status.rootId, acks: [{ nodeId: child.nodeId, throughRevision: 2 }] })
    expect(accepted(await ctx.networkAuthority.operation({ proof: proofOf(rig.root, 'network/operation', { opId }), opId }))).toMatchObject({ ok: true, status: 'committed', receipt: { revision: 2 } })
    const records = (await pageOf(rig, rig.root, 0, 256, ctx)).decisions
    expect(records).toHaveLength(2)
    for (const record of records) {
      expect(verifyPeerSignature(rig.root.publicKey, decisionMessage(record.decision), record.signature)).toBe(true)
    }
    const authority = ctx.networkAuthority
    await ctx.fiber.dispose()
    expect(await authority.status()).toEqual({ mode: 'normal', networkId: rig.networkId, rootId: status.rootId, rootKey: rig.root.publicKey, revision: 0, offlineLeaseMaxMs: 0, acks: [] })
  })
})

describe('read domains over the wire', () => {
  it('shows each viewer only its ancestor path, its subtree, and the decisions that touch them', async () => {
    const { rig, a, b, d } = await family()
    type View = { nodes: { nodeId: string }[]; asOfRevision: number }
    const view = async (viewer: Identity, read: { subtree?: string; atRevision?: number } = {}): Promise<View> =>
      accepted(await rig.ctx.networkAuthority.topology({ proof: proofOf(viewer, 'network/topology', read), ...read })) as unknown as View
    expect((await view(rig.root)).nodes).toHaveLength(4)
    expect((await view(a)).nodes.map(node => node.nodeId)).toEqual([rig.root.nodeId, a.nodeId, b.nodeId])
    expect((await view(d)).nodes.map(node => node.nodeId)).toEqual([rig.root.nodeId, d.nodeId])
    expect((await view(a, { subtree: b.nodeId })).nodes.map(node => node.nodeId)).toEqual([b.nodeId])
    expect(refused(await rig.ctx.networkAuthority.topology({ proof: proofOf(d, 'network/topology', { subtree: b.nodeId }), subtree: b.nodeId }))).toMatchObject({ reason: 'DENIED' })
    expect(refused(await rig.ctx.networkAuthority.topology({ proof: proofOf(a, 'network/topology', { subtree: 'not-a-node' }), subtree: 'not-a-node' }))).toMatchObject({ reason: 'INVALID_COMMAND' })
    expect((await view(rig.root, { atRevision: 2 })).asOfRevision).toBe(2)
  })

  it('tells a withdrawn node why it was withdrawn and hides the same decision from its sibling', async () => {
    const { rig, a, b, d } = await family()
    const before = (await rig.status()).revision
    await commit(rig, a, withdraw(await admissionOf(rig, b)))
    expect((await pageOf(rig, b, before)).decisions.map(record => record.decision.reason)).toEqual(['audit'])
    expect((await pageOf(rig, a, before)).decisions.map(record => record.decision.reason)).toEqual(['audit'])
    expect((await pageOf(rig, d, before)).decisions).toEqual([])
    const cursors = [(await pageOf(rig, b, before)).throughRevision, (await pageOf(rig, d, before)).throughRevision]
    expect(cursors).toEqual([before + 1, before + 1])
    expect((await treeOf(rig)).nodes.map(node => node.nodeId)).toContain(b.nodeId)
  })

  it('binds every read to the exact parameters the viewer signed', async () => {
    const rig = await rooted()
    await childOf(rig)
    expect((await pageOf(rig, rig.root)).decisions).toHaveLength(1)
    const signed = proofOf(rig.root, 'network/changes', { afterRevision: 0, limit: 256 })
    expect(refused(await rig.ctx.networkAuthority.changes({ proof: signed, afterRevision: 0, limit: 128 })).reason).toBe('INVALID_PROOF')
    const zero = { afterRevision: 0, limit: 0 }
    expect(refused(await rig.ctx.networkAuthority.changes({ proof: proofOf(rig.root, 'network/changes', zero), ...zero })).reason).toBe('INVALID_COMMAND')
    const ahead = { afterRevision: 9, limit: 16 }
    expect(refused(await rig.ctx.networkAuthority.changes({ proof: proofOf(rig.root, 'network/changes', ahead), ...ahead })).reason).toBe('INVALID_COMMAND')
  })

  it('records acknowledgements durably and monotonically', async () => {
    const rig = await rooted()
    const { child } = await childOf(rig)
    const acked: unknown[] = []
    rig.ctx.on('network/ack', (record) => { acked.push(record) })
    const ack = async (throughRevision: number) => await rig.ctx.networkAuthority.ack({ proof: proofOf(child, 'network/ack', { throughRevision }), throughRevision })
    expect(accepted(await ack(1))).toEqual({ ok: true, throughRevision: 1 })
    expect(accepted(await ack(1))).toEqual({ ok: true, throughRevision: 1 })
    expect(acked).toHaveLength(1)
    expect(refused(await ack(0)).reason).toBe('INVALID_COMMAND')
    expect(refused(await ack(2)).reason).toBe('INVALID_COMMAND')
    const ctx = await restart(rig.ctx)
    const [recorded] = (await ctx.networkAuthority.status()).acks
    expect(recorded).toMatchObject({ nodeId: child.nodeId, throughRevision: 1 })
    expect(typeof recorded?.at).toBe('number')
  })
})

describe('permits and leases at the executors', () => {
  /** R with a child A that may call REST, and a second child B whose home executes A's requests. */
  async function callerAndExecutor(
    options: BootOptions = {},
  ): Promise<{ rig: Rig; a: Identity; b: Identity; node: { ctx: Context; home: string } }> {
    const rig = await rooted(options)
    const a = (await childOf(rig)).child
    await ruleFor(rig, a, ['rest.call'])
    const { child: b } = await childOf(rig)
    return { rig, a, b, node: await nodeOf(rig, b) }
  }

  it('runs a permitted operation exactly once and answers every repeat with the recorded result', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const { rig, a, b, node } = await callerAndExecutor()
    const input = rest(a)
    const permit = await permitFor(rig, input, b)
    let runs = 0
    const run = async (): Promise<{ orders: number }> => { runs += 1; return { orders: runs } }
    expect(await node.ctx.networkAuthority.consume(permit, { expected: expectation(input, b) }, run)).toEqual({ orders: 1 })
    const again = JSON.parse(JSON.stringify(permit)) as typeof permit
    expect(await node.ctx.networkAuthority.consume(again, { expected: expectation(input, b) }, run)).toEqual({ orders: 1 })
    vi.setSystemTime(NOW + PERMIT_MAX_LIFETIME_MS)
    expect(await node.ctx.networkAuthority.consume(permit, { expected: expectation(input, b) }, run)).toEqual({ orders: 1 })
    expect(runs).toBe(1)
    const ctx = await restart(node.ctx)
    expect(await ctx.networkAuthority.consume(permit, { expected: expectation(input, b) }, run)).toEqual({ orders: 1 })
    expect(runs).toBe(1)
  })

  it('refuses a permit at another executor, for another request, once it expired, and once a path admission closed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const { rig, a, b, node } = await callerAndExecutor()
    const input = rest(a)
    const permit = await permitFor(rig, input, b)
    const run = async (): Promise<string> => 'ran'
    const consumeAt = (executor: Context, expected: ConsumeExpectation) => executor.networkAuthority.consume(permit, { expected }, run)
    await expect(consumeAt(node.ctx, { ...expectation(input, b), executorId: a.nodeId })).rejects.toMatchObject({ reason: 'DENIED' })
    await expect(consumeAt(node.ctx, { ...expectation(input, b), actorId: b.nodeId })).rejects.toMatchObject({ reason: 'DENIED' })
    await expect(consumeAt(node.ctx, { ...expectation(input, b), resourceDigest: digestOf({ path: '/orders/2' }) })).rejects.toMatchObject({ reason: 'DENIED' })
    await expect(consumeAt(rig.ctx, expectation(input, b))).rejects.toMatchObject({ reason: 'DENIED' })
    await expect(node.ctx.networkAuthority.consume({ ...permit, signature: 'AAAA' }, { expected: expectation(input, b) }, run)).rejects.toMatchObject({ reason: 'INVALID_PROOF' })
    const expiring = await permitFor(rig, input, b)
    vi.setSystemTime(NOW + PERMIT_MAX_LIFETIME_MS)
    const late = node.ctx.networkAuthority.consume(expiring, { expected: expectation(input, b) }, run)
    await expect(late).rejects.toMatchObject({ reason: 'EXPIRED' })
    vi.setSystemTime(NOW)
    const revoked = await permitFor(rig, input, b)
    await commit(rig, rig.root, withdraw(await admissionOf(rig, b)))
    await sync(node.ctx, rig)
    await expect(node.ctx.networkAuthority.consume(revoked, { expected: expectation(input, b) }, run)).rejects.toMatchObject({ reason: 'DENIED' })
    expect(accepted(await node.ctx.networkAuthority.topology({ proof: proofOf(b, 'network/topology', {}) }))).toMatchObject({ asOfRevision: 4 })
    expect(await rig.ctx.networkAuthority.authorize(input, { executorId: b.nodeId })).toMatchObject({ kind: 'rejected', rejection: { reason: 'DENIED' } })
  })

  it('names the root itself as the executor when a caller does not', async () => {
    const rig = await rooted({ authority: { offlineLeaseMaxMs: 10_000 } })
    await ruleFor(rig, rig.root, ['rest.call'])
    const issued = await rig.ctx.networkAuthority.authorize(rest(rig.root))
    if (issued.kind !== 'permit') throw new Error(issued.rejection.detail)
    expect(issued.permit.executorId).toBe(rig.root.nodeId)
    const leased = await rig.ctx.networkAuthority.lease(rest(rig.root))
    if (!('lease' in leased)) throw new Error(leased.rejection.detail)
    expect(leased.lease.executorId).toBe(rig.root.nodeId)
    expect(await rig.ctx.networkAuthority.consume(issued.permit, { expected: expectation(rest(rig.root), rig.root) }, async () => 'ran here')).toBe('ran here')
  })

  it('answers a permit whose operation failed with the recorded failure and never runs it again', async () => {
    const { rig, a, b, node } = await callerAndExecutor()
    const input = rest(a)
    const failing = async (): Promise<never> => { throw new Error('remote hung up') }
    const permit = await permitFor(rig, input, b)
    await expect(node.ctx.networkAuthority.consume(permit, { expected: expectation(input, b) }, failing)).rejects.toThrow('remote hung up')
    await expect(node.ctx.networkAuthority.consume(permit, { expected: expectation(input, b) }, failing)).rejects.toMatchObject({ reason: 'OUTCOME_UNKNOWN' })
    const shared = await permitFor(rig, input, b)
    let runs = 0
    const counted = async (): Promise<number> => { runs += 1; return runs }
    const spend = () => node.ctx.networkAuthority.consume(shared, { expected: expectation(input, b) }, counted)
    const both = await Promise.all([1, 2].map(spend))
    expect(both).toEqual([1, 1])
    expect(runs).toBe(1)
  })

  it('issues an offline lease only for a configured term and honors it only while nothing newer arrived', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const untermmed = await callerAndExecutor()
    expect(await untermmed.rig.ctx.networkAuthority.lease(rest(untermmed.a), { executorId: untermmed.b.nodeId })).toMatchObject({ rejection: { reason: 'DENIED' } })
    const { rig, a, b, node } = await callerAndExecutor({ authority: { offlineLeaseMaxMs: 10_000 } })
    const input = rest(a)
    const issued = await rig.ctx.networkAuthority.lease(input, { executorId: b.nodeId })
    if (!('lease' in issued)) throw new Error(issued.rejection.detail)
    const run = async (): Promise<string> => 'ran offline'
    expect(await node.ctx.networkAuthority.consume(issued.lease, { expected: expectation(input, b) }, run)).toBe('ran offline')
    await expect(node.ctx.networkAuthority.consume(issued.lease, { expected: expectation(input, b), clock: { now: NOW + 5_000, trusted: false } }, run)).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    vi.setSystemTime(NOW + 10_000)
    await expect(node.ctx.networkAuthority.consume(issued.lease, { expected: expectation(input, b) }, run)).rejects.toMatchObject({ reason: 'EXPIRED' })
    vi.setSystemTime(NOW)
    const ctx = await restart(node.ctx)
    expect(await ctx.networkAuthority.consume(issued.lease, { expected: expectation(input, b) }, run)).toBe('ran offline')
    await commit(rig, rig.root, birth(rig.root.nodeId, identity()))
    await sync(ctx, rig)
    await expect(ctx.networkAuthority.consume(issued.lease, { expected: expectation(input, b) }, run)).rejects.toMatchObject({ reason: 'STALE_REVISION' })
    expect(await rig.ctx.networkAuthority.lease({ ...input, action: 'child.create' }, { executorId: b.nodeId })).toMatchObject({ rejection: { reason: 'DENIED' } })
  })
})

describe('a node', () => {
  it('binds a managed start to the network its host slot names, and leaves every other start unbound', async () => {
    const home = await temporary()
    const who = identity()
    await writeInstanceIdentity(home, {
      version: 1, instanceId: who.nodeId, displayName: 'managed-node', platform: 'test', arch: 'test', createdAt: new Date(0).toISOString(),
    })
    const slot = { networkId: brandString<NetworkId>(randomUUID()), rootId: brandString<NetworkNodeId>(randomUUID()), rootKey: 'AAAA' }
    const managed = await boot(home, { bind: ctx => ctx.provide('networkHost', { hostAccountId: 'uid:4242', launch: 'managed', slot }) })
    expect(await managed.networkAuthority.status()).toMatchObject({ mode: 'normal', networkId: slot.networkId, rootId: slot.rootId, revision: 0 })
    expect(managed.networkAuthority.self).toBe(who.nodeId)
    const free = await boot(await temporary(), { bind: ctx => ctx.provide('networkHost', { hostAccountId: 'uid:4242', launch: 'free', slot }) })
    expect((await free.networkAuthority.status()).mode).toBe('none')
  })

  it('binds only to an existing identity and projects only the root\'s own later records', async () => {
    const rig = await rooted()
    const { child } = await childOf(rig)
    const bare = await boot(await temporary('network-authority-node-'))
    const binding: NodeBinding = { networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: accountOf('2000') }
    await expect(bare.networkAuthority.bindNode(binding)).rejects.toThrow()
    const node = await nodeOf(rig, child)
    const authority = node.ctx.networkAuthority
    expect(await authority.status()).toMatchObject({ mode: 'normal', revision: 1, rootId: rig.root.nodeId })
    expect(authority.self).toBe(child.nodeId)
    await expect(authority.bindNode(binding)).rejects.toThrow(/already bound/)
    await childOf(rig)
    await childOf(rig)
    const [first, second, third] = (await pageOf(rig, rig.root)).decisions as [SignedDecision, SignedDecision, SignedDecision]
    const later = 'is not a later decision signed by this network\'s root'
    const refused = (revision: number) => ({ reason: 'INVALID_PROOF', detail: `record ${String(revision)} ${later}` })
    // A forged signature is no record of the root, and a record the node already holds is not a later one.
    await expect(authority.ingest([{ ...first, signature: 'AAAA' }])).rejects.toMatchObject(refused(1))
    await expect(authority.ingest([first])).rejects.toMatchObject(refused(1))
    // Another network's record is not this network's, whatever revision it carries.
    const abroad = await rooted()
    await childOf(abroad)
    await childOf(abroad)
    const foreign = (await pageOf(abroad, abroad.root)).decisions[1]
    if (foreign === undefined) throw new Error('the other network committed no second record')
    await expect(authority.ingest([foreign])).rejects.toMatchObject(refused(2))
    expect(authority.revision).toBe(1)
    // A node reads only what its read domain shows, so a later record may skip the revisions it hid.
    expect(await authority.ingest([third])).toEqual({ throughRevision: 3 })
    expect(authority.revision).toBe(3)
    expect(authority.recordAt(3)).toEqual(third)
    expect(authority.recordAt(2)).toBeUndefined()
    // The record it skipped lies behind it now: it is not a later decision.
    await expect(authority.ingest([second])).rejects.toMatchObject(refused(2))
    expect(authority.revision).toBe(3)
    // A record beyond the cursor it was handed with is refused, and nothing reaches the projection.
    await childOf(rig)
    const [fourth] = (await pageOf(rig, rig.root, 3)).decisions
    if (fourth === undefined) throw new Error('the root committed no fourth record')
    await expect(authority.ingest([fourth], 3)).rejects.toMatchObject({ reason: 'INVALID_PROOF', detail: 'record 4 lies beyond the cursor the root reported' })
    expect(authority.recordAt(4)).toBeUndefined()
    expect(authority.revision).toBe(3)
    const restarted = await restart(node.ctx)
    expect(restarted.networkAuthority.revision).toBe(3)
    expect(restarted.networkAuthority.recordAt(3)).toEqual(third)
    expect(restarted.networkAuthority.recordAt(2)).toBeUndefined()
    expect(await restarted.networkAuthority.ingest([fourth])).toEqual({ throughRevision: 4 })
    await expect(bare.networkAuthority.ingest([third])).rejects.toMatchObject({ reason: 'DENIED' })
  })
})

/** The stored unit of one home, as the JSON backend writes it. */
interface StoredUnit {
  global: unknown
  tables: { decisions: Record<string, { signature?: string }> }
}

/** Replace the root's signature of one stored decision with a forged one. */
function forge(revision: string): (document: StoredUnit) => void {
  return (document) => {
    const record = document.tables.decisions[revision] as { signature?: string }
    document.tables.decisions[revision] = { ...record, signature: 'AAAA' }
  }
}

/** Rewrite the stored unit of one home through a mutation of its parsed document. */
async function damage(home: string, mutate: (document: StoredUnit) => void): Promise<void> {
  const path = join(home, 'storages', 'network_authority.json')
  const document = JSON.parse(await readFile(path, 'utf8')) as StoredUnit
  mutate(document)
  await writeFile(path, JSON.stringify(document, null, 2))
}

describe('a medium that cannot be trusted', () => {
  it('serves the valid prefix read-only when a stored record is damaged or missing', async () => {
    const rig = await rooted()
    await childOf(rig)
    await childOf(rig)
    await rig.ctx.fiber.dispose()
    let ctx: Context
    await damage(rig.home, forge('2'))
    ctx = await boot(rig.home)
    expect(await ctx.networkAuthority.status()).toMatchObject({ mode: 'read-only', revision: 1, recovery: { reason: 'STATE_CORRUPT' } })
    expect(refused(await ctx.networkAuthority.apply({ envelope: envelope(rig.networkId, 1, rig.root, birth(rig.root.nodeId, identity())) }))).toMatchObject({ reason: 'STATE_CORRUPT', retry: 'never' })
    const at = { throughRevision: 1 }
    expect(refused(await ctx.networkAuthority.ack({ proof: proofOf(rig.root, 'network/ack', at), ...at })).reason).toBe('STATE_CORRUPT')
    expect(accepted(await ctx.networkAuthority.topology({ proof: proofOf(rig.root, 'network/topology', {}) }))).toMatchObject({ asOfRevision: 1, recovery: { reason: 'STATE_CORRUPT' } })
    await ctx.fiber.dispose()
    await damage(rig.home, (document) => { delete document.tables.decisions['1'] })
    ctx = await boot(rig.home)
    expect(await ctx.networkAuthority.status()).toMatchObject({ mode: 'read-only', revision: 0 })
    await ctx.fiber.dispose()
    await damage(rig.home, (document) => { document.global = { kind: 'none' } })
    ctx = await boot(rig.home)
    expect(await ctx.networkAuthority.status()).toMatchObject({ mode: 'read-only', recovery: { reason: 'STATE_CORRUPT' } })
    await expect(ctx.networkAuthority.create({})).rejects.toThrow(/STATE_CORRUPT/)
  })

  it('refuses to continue while the host has seen a revision the medium lost, until the host\'s memory is restored', async () => {
    const rig = await rooted()
    await childOf(rig)
    await childOf(rig)
    const memory = { highest: 3 }
    const remember = (ctx: Context) => ctx.provide('networkWatermark', { highestRevision: async () => memory.highest, observed: async () => {} })
    await rig.ctx.fiber.dispose()
    const behind = await boot(rig.home, { bind: remember })
    expect(await behind.networkAuthority.status()).toMatchObject({ mode: 'read-only', revision: 2, recovery: { reason: 'WATERMARK_BEHIND' } })
    memory.highest = 2
    await behind.fiber.dispose()
    expect(await (await boot(rig.home, { bind: remember })).networkAuthority.status()).toMatchObject({ mode: 'normal', revision: 2 })
  })

  it('stops, reopens the medium, and lets its records decide after a write of unknown outcome', async () => {
    const rig = await rooted({ faulty: true })
    const announced: unknown[] = []
    rig.ctx.on('network/decision', (record) => { announced.push(record) })
    const lost = envelope(rig.networkId, 0, rig.root, birth(rig.root.nodeId, identity()))
    process.env[FAULT_ENV] = 'fail-before'
    expect(refused(await rig.ctx.networkAuthority.apply({ envelope: lost }))).toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', retry: 'reconnect' })
    expect(rig.ctx.networkAuthority.revision).toBe(0)
    expect(announced).toHaveLength(0)
    expect(accepted(await rig.ctx.networkAuthority.operation({ proof: proofOf(rig.root, 'network/operation', { opId: lost.command.opId }), opId: lost.command.opId }))).toEqual({ ok: true, status: 'absent' })
    const child = identity()
    const cut = envelope(rig.networkId, 0, rig.root, birth(rig.root.nodeId, child))
    process.env[FAULT_ENV] = 'fail-after'
    const landed = accepted(await rig.ctx.networkAuthority.apply({ envelope: cut }))
    const record = rig.ctx.networkAuthority.recordAt(1)
    if (record === undefined) throw new Error('the write that reached the medium left no record')
    // The reopened records answer the write whose outcome was lost exactly as a clean commit is answered.
    expect(landed).toEqual({
      ok: true, replayed: false, receipt: { opId: cut.command.opId, revision: 1, affectedIds: record.decision.affectedIds }, record,
    })
    expect(announced).toEqual([record])
    const replayed = accepted(await rig.ctx.networkAuthority.apply({ envelope: cut }))
    expect(replayed).toEqual({ ok: true, replayed: true, receipt: landed.receipt, record })
    const next = await childOf(rig)
    expect((await rig.status()).revision).toBe(2)
    expect((await treeOf(rig)).nodes.map(node => node.nodeId)).toEqual([rig.root.nodeId, child.nodeId, next.child.nodeId])
  })
})

describe('an authority without a network', () => {
  it('mounts without any configuration over the standard home, issues nothing, and fails loud once closed', async () => {
    const home = await temporary()
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const ctx = await boot(home, { unconfigured: true })
      expect(await ctx.networkAuthority.status()).toMatchObject({ mode: 'none', revision: 0, offlineLeaseMaxMs: 0 })
      const actor = identity()
      const request = { expected: expectation(rest(actor), actor), run: async () => 'ran' }
      await expect(ctx.networkAuthority.authorize(rest(actor))).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
      await expect(ctx.networkAuthority.lease(rest(actor))).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
      await expect(ctx.networkAuthority.consume({ leaseId: 'x' }, { expected: request.expected }, request.run)).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
    const configured = await boot(await temporary(), { authority: { hostAccountId: 'uid:1000' } })
    const authority = configured.networkAuthority
    await configured.fiber.dispose()
    await expect(authority.create({})).rejects.toThrow(/medium is not open/)
  })

  it('binds a node only to canonical identifiers and never lets a node issue a permit', async () => {
    const rig = await rooted()
    const node = await nodeOf(rig, (await childOf(rig)).child)
    const foreign = { networkId: 'not-a-network', rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: accountOf('2000') } as unknown as NodeBinding
    await expect(node.ctx.networkAuthority.bindNode(foreign)).rejects.toMatchObject({ reason: 'DENIED' })
    const fresh = await boot(await temporary('network-authority-node-'))
    const binding = { networkId: 'not-a-network', rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: accountOf('2000') } as unknown as NodeBinding
    await expect(fresh.networkAuthority.bindNode(binding)).rejects.toMatchObject({ reason: 'INVALID_COMMAND' })
    // A node issues nothing itself: with no control channel to ask its root over, the answer is the unreachable authority.
    await expect(node.ctx.networkAuthority.authorize(rest(identity()))).resolves.toMatchObject({ kind: 'rejected', rejection: { reason: 'AUTHORITY_UNAVAILABLE', retry: 'reconnect' } })
  })
})

describe('faults around the records', () => {
  it('pages history without a named size and lets a failed acknowledgement surface as the medium\'s own error', async () => {
    const rig = await rooted({ faulty: true })
    const a = (await childOf(rig)).child
    const b = (await childOf(rig)).child
    expect((await rig.status()).revision).toBe(2)
    const page = accepted(await rig.ctx.networkAuthority.changes({ proof: proofOf(rig.root, 'network/changes', { afterRevision: 0, limit: 64 }), afterRevision: 0 }))
    expect(page.decisions).toHaveLength(2)
    for (const child of [a, b]) {
      const at = { throughRevision: 2 }
      accepted(await rig.ctx.networkAuthority.ack({ proof: proofOf(child, 'network/ack', at), ...at }))
    }
    expect((await rig.status()).acks.map(ack => ack.nodeId)).toEqual([a.nodeId, b.nodeId].sort())
    process.env[FAULT_ENV] = 'fail-ack'
    const again = { throughRevision: 1 }
    await expect(rig.ctx.networkAuthority.ack({ proof: proofOf(rig.root, 'network/ack', again), ...again })).rejects.toThrow(/scripted fault/)
  })

  it('refuses to continue when a failed write reopens onto a damaged medium, and issues nothing from there', async () => {
    const rig = await rooted({ faulty: true })
    await childOf(rig)
    await damage(rig.home, forge('1'))
    process.env[FAULT_ENV] = 'fail-before'
    expect(refused(await rig.ctx.networkAuthority.apply({ envelope: envelope(rig.networkId, 1, rig.root, birth(rig.root.nodeId, identity())) }))).toMatchObject({ reason: 'STATE_CORRUPT', retry: 'never' })
    await expect(rig.ctx.networkAuthority.authorize(rest(rig.root))).rejects.toMatchObject({ reason: 'STATE_CORRUPT' })
    await expect(rig.ctx.networkAuthority.lease(rest(rig.root))).rejects.toMatchObject({ reason: 'STATE_CORRUPT' })
  })

  it('reports an unknown outcome when a result could not be recorded, and never guesses it later', async () => {
    const { rig, a, b, node } = await callerAndExecutorFor()
    const input = rest(a)
    const permit = await permitFor(rig, input, b)
    let runs = 0
    const run = async (): Promise<string> => { runs += 1; return 'ran' }
    process.env[FAULT_ENV] = 'fail-ledger'
    await expect(node.ctx.networkAuthority.consume(permit, { expected: expectation(input, b) }, run)).rejects.toMatchObject({ reason: 'OUTCOME_UNKNOWN' })
    await expect(node.ctx.networkAuthority.consume(permit, { expected: expectation(input, b) }, run)).rejects.toMatchObject({ reason: 'OUTCOME_UNKNOWN', detail: /never recorded/ })
    expect(runs).toBe(1)
    const failing = await permitFor(rig, input, b)
    process.env[FAULT_ENV] = 'fail-ledger'
    await expect(node.ctx.networkAuthority.consume(failing, { expected: expectation(input, b) }, async () => { throw new Error('remote hung up') })).rejects.toThrow('remote hung up')
    await expect(node.ctx.networkAuthority.consume(failing, { expected: expectation(input, b) }, run)).rejects.toMatchObject({ reason: 'OUTCOME_UNKNOWN' })
    const silent = await permitFor(rig, input, b)
    const nothing = async (): Promise<null> => { return null }
    expect(await node.ctx.networkAuthority.consume(silent, { expected: expectation(input, b) }, nothing)).toBeNull()
    expect(await node.ctx.networkAuthority.consume(silent, { expected: expectation(input, b) }, run)).toBeNull()
    expect(runs).toBe(1)
  })

  it('refuses a malformed permit, lease, or record as a proof problem', async () => {
    const { a, b, node } = await callerAndExecutorFor()
    const expected = expectation(rest(a), b)
    const run = async (): Promise<string> => 'ran'
    await expect(node.ctx.networkAuthority.consume({ permitId: 'not-a-permit' }, { expected }, run)).rejects.toMatchObject({ reason: 'INVALID_PROOF' })
    await expect(node.ctx.networkAuthority.consume({ leaseId: 'not-a-lease' }, { expected }, run)).rejects.toMatchObject({ reason: 'INVALID_PROOF' })
    await expect(node.ctx.networkAuthority.ingest([{} as never])).rejects.toMatchObject({ reason: 'INVALID_PROOF' })
  })
})

async function callerAndExecutorFor() {
  const rig = await rooted({ faulty: true })
  const a = (await childOf(rig)).child
  await ruleFor(rig, a, ['rest.call'])
  const { child: b } = await childOf(rig)
  return { rig, a, b, node: await nodeOf(rig, b, { faulty: true }) }
}

it('accounts for no cursor on a node that holds no control channel', async () => {
  const rig = await rooted()
  const { child } = await childOf(rig)
  const node = await nodeOf(rig, child)
  await sync(node.ctx, rig)
  await expect(node.ctx.networkAuthority.ingest([], 1)).rejects.toMatchObject({
    reason: 'DENIED', detail: 'a node without a control channel accounts for no cursor',
  })
})
