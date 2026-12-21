/**
 * A node over the real control channel: it enrols for a Grant, pulls what its root commits and accounts for what its
 * read domain hides, asks and commands as itself, and falls back on its leases.
 */
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentRegistry, type Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AuthorizationInput, HostAccountId, NetworkId, NetworkOpId, NetworkPermit, SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { SessionId } from '@deepseek-ai/dsh-session'
import { admissionHost, NOW, grant } from '../../network-governance/tests/harness.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { controlGrantName } from '../src/enroll.ts'
import {
  accepted, admit, boot, cleanup, commit, controlBinding, digestOf, envelope, grantsOf, granting, nodeHome, pageOf, proofOf, rest, rooted,
  storedGlobal, storedTables, temporary, type Rig,
} from './harness.ts'

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

/** Boot the home of one admitted child as a node of the rig with the sync timer off, bound to the rig's own origin. */
async function controlled(
  rig: Rig, admitted: Awaited<ReturnType<typeof admit>>, bind?: (ctx: Context) => void,
): Promise<{ ctx: Context; home: string }> {
  const home = await nodeHome(admitted.child)
  const ctx = await boot(home, { authority: { syncIntervalMs: 0 }, ...(bind === undefined ? {} : { bind }) })
  await ctx.networkAuthority.bindNode(controlBinding(rig, admitted.child, admitted.decision, { controlOrigin: rig.origin as string }))
  return { ctx, home }
}

/** Stop one booted context and boot its home again, as a restart would. */
async function restart(ctx: Context, bind?: (ctx: Context) => void): Promise<Context> {
  const home = fileURLToPath(ctx.baseUrl as string)
  await ctx.fiber.dispose()
  return await boot(home, bind === undefined ? {} : { bind })
}

/** Bind one more account to the harness host service: a decision at the next revision that the root alone reads. */
function bindHost(rig: Rig): Promise<SignedDecision> {
  return commit(rig, { type: 'host.bind', hostAccountId: brandString<HostAccountId>('uid:4242'), hostKey: admissionHost().publicKey })
}

/** Rewrite the stored unit of one home, closed by its context, through a mutation of its parsed document. */
async function rewrite(home: string, mutate: (document: { global: Record<string, unknown> }) => void): Promise<void> {
  const path = join(home, 'storages', 'network_authority.json')
  const document = JSON.parse(await readFile(path, 'utf8')) as { global: Record<string, unknown> }
  mutate(document)
  await writeFile(path, JSON.stringify(document, null, 2))
}

/** What the executor of one request is asked to run. */
function expectationOf(input: AuthorizationInput, executor: NetworkPermit['executorId']) {
  return { executorId: executor, actorId: input.actorId, action: input.action, resourceDigest: digestOf(input.resource) }
}

describe('a node over the real control channel', () => {
  it('enrols for one control Grant, then pulls, acknowledges, publishes, and reports what it holds', async () => {
    const rig = await granting()
    const first = await admit(rig)
    const observed: unknown[][] = []
    const watermark = {
      highestRevision: async () => 0,
      observed: async (networkId: NetworkId, revision: number) => { observed.push([networkId, revision]) },
    }
    const { ctx, home } = await controlled(rig, first, (bound) => { bound.provide('networkWatermark', watermark) })
    const seen: SignedDecision[] = []
    ctx.on('network/decision', (record: SignedDecision) => { seen.push(record) })
    const control = (await storedGlobal(home)).control as { origin: string; grantId: string }
    expect(control.origin).toBe(rig.origin)
    const minted = (await grantsOf(rig.home)).filter(grant => grant.name === controlGrantName(first.child.nodeId))
    expect(minted).toEqual([expect.objectContaining({ id: control.grantId, publicKey: first.child.publicKey, capabilities: ['harniverse.network'] })])
    expect(await ctx.networkAuthority.sync()).toEqual({ throughRevision: 1 })
    expect(seen).toEqual([first.decision])
    await commit(rig, grant(first.child.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: first.child.nodeId }] }))
    // A sibling's birth is a decision this node reads too.
    await admit(rig)
    expect(await ctx.networkAuthority.sync()).toEqual({ throughRevision: 3 })
    expect(seen.map(record => record.decision.revision)).toEqual([1, 2, 3])
    expect(observed).toEqual([[rig.networkId, 1], [rig.networkId, 3]])
    expect(await rig.status()).toMatchObject({ acks: [{ nodeId: first.child.nodeId, throughRevision: 3 }] })
    // The Grant and the cursor survive a restart, and the node enrols nothing a second time.
    const again = await restart(ctx, (bound) => { bound.provide('networkWatermark', watermark) })
    expect((await storedGlobal(home)).control).toEqual({ ...control, throughRevision: 3 })
    expect(again.networkAuthority.revision).toBe(3)
    expect(await again.networkAuthority.sync()).toEqual({ throughRevision: 3 })
    expect((await grantsOf(rig.home)).filter(grant => grant.name === controlGrantName(first.child.nodeId))).toHaveLength(1)
    expect(observed).toEqual([[rig.networkId, 1], [rig.networkId, 3], [rig.networkId, 3]])
  })

  it('syncs past a decision its read domain hides, and keeps pulling from the cursor a restart restored', async () => {
    const rig = await granting()
    const first = await admit(rig)
    const { ctx, home } = await controlled(rig, first)
    const authority = ctx.networkAuthority
    const seen: SignedDecision[] = []
    ctx.on('network/decision', (record: SignedDecision) => { seen.push(record) })
    expect(await authority.sync()).toEqual({ throughRevision: 1 })
    // A host binding reaches the root only; a rule issued to the node names it among its recipients.
    const scope = { actions: ['rest.call' as const], targets: [{ kind: 'node' as const, id: first.child.nodeId }] }
    await bindHost(rig)
    const ruled = await commit(rig, grant(first.child.nodeId, { ...scope, redelegable: true }))
    // The root's page for the node shows nothing of the second revision, and its cursor still runs past it.
    expect((await pageOf(rig, first.child, 1)).decisions.map(record => record.decision.revision)).toEqual([3])
    expect(await authority.sync()).toEqual({ throughRevision: 3 })
    expect(authority.revision).toBe(3)
    // Exactly the record the node read is published: its projection holds the admission and the rule, nothing of the host binding.
    expect(seen).toEqual([first.decision, ruled])
    expect(authority.recordAt(3)).toEqual(ruled)
    expect(authority.recordAt(2)).toBeUndefined()
    const opened = first.decision.decision.delta
    const issued = ruled.decision.delta
    if (opened.kind !== 'admission.opened' || issued.kind !== 'rule.issued') throw new Error('the records are not an admission and a rule')
    const own = await authority.topology({ proof: proofOf(first.child, 'network/topology', {}) })
    expect(accepted(own)).toMatchObject({
      asOfRevision: 3, nodes: [{ nodeId: rig.root.nodeId }, { nodeId: first.child.nodeId }],
      admissions: [opened.admission], rules: [issued.rule],
    })
    expect((await storedGlobal(home)).control).toMatchObject({ throughRevision: 3 })
    // Nothing new: the pull is a no-op that reports the cursor again and publishes nothing.
    expect(await authority.sync()).toEqual({ throughRevision: 3 })
    expect(seen).toEqual([first.decision, ruled])
    // The cursor is durable: a restart restores it, and a later decision the node reads syncs normally from there.
    const again = await restart(ctx)
    expect(again.networkAuthority.revision).toBe(3)
    const later: SignedDecision[] = []
    again.on('network/decision', (record: SignedDecision) => { later.push(record) })
    const sibling = await admit(rig)
    expect(await again.networkAuthority.sync()).toEqual({ throughRevision: 4 })
    expect(later).toEqual([sibling.decision])
    expect(await rig.status()).toMatchObject({ acks: [{ nodeId: first.child.nodeId, throughRevision: 4 }] })
    // A command is signed against that cursor too, and the root commits it.
    const delegated = await again.networkAuthority.command(grant(first.child.nodeId, { ...scope, basis: issued.rule.ruleId }))
    expect(delegated).toMatchObject({ ok: true, replayed: false, receipt: { revision: 5 }, record: rig.ctx.networkAuthority.recordAt(5) })
  })

  it('serves read-only when the cursor it stored lies behind a record it holds', async () => {
    const rig = await granting()
    const first = await admit(rig)
    const { ctx, home } = await controlled(rig, first)
    expect(await ctx.networkAuthority.sync()).toEqual({ throughRevision: 1 })
    await bindHost(rig)
    await commit(rig, grant(first.child.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: first.child.nodeId }] }))
    expect(await ctx.networkAuthority.sync()).toEqual({ throughRevision: 3 })
    await ctx.fiber.dispose()
    // A stored cursor behind a record the node holds is a medium that cannot be trusted: the node starts read-only, as a
    // damaged history leaves it, instead of failing to start or trusting either the cursor or the records.
    await rewrite(home, (document) => {
      (document.global.control as { throughRevision: number }).throughRevision = 1
    })
    const damaged = await boot(home)
    expect(damaged.networkAuthority.view()).toMatchObject({ mode: 'read-only', networkId: rig.networkId, recovery: { reason: 'STATE_CORRUPT' } })
  })

  it('asks its root for a permit through the link, and the executor consumes it', async () => {
    const rig = await granting()
    const first = await admit(rig)
    const sibling = await admit(rig)
    // A sibling's birth is a decision this node reads too.
    await admit(rig)
    const { ctx, home } = await controlled(rig, first)
    await commit(rig, grant(first.child.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: first.child.nodeId }] }))
    await ctx.networkAuthority.sync()
    const authority = ctx.networkAuthority
    const input = rest(first.child)
    const issued = await authority.authorize(input)
    if (issued.kind !== 'permit') throw new Error(issued.rejection.detail)
    expect(issued.permit).toMatchObject({ actorId: first.child.nodeId, executorId: first.child.nodeId, action: 'rest.call', resourceDigest: digestOf(input.resource) })
    // The root wrote the permit to its ledger as it does for a local request; the node keeps none until it spends one.
    expect(Object.keys((await storedTables(rig.home)).permits ?? {})).toEqual([issued.permit.permitId])
    expect((await storedTables(home)).permits ?? {}).toEqual({})
    let runs = 0
    const run = async (): Promise<string> => { runs += 1; return 'ran' }
    expect(await authority.consume(issued.permit, { expected: expectationOf(input, first.child.nodeId) }, run)).toBe('ran')
    expect(runs).toBe(1)
    expect(await storedTables(home)).toMatchObject({ permits: { [issued.permit.permitId]: { settlement: { kind: 'consumed' } } } })
    // The executor may be another node.
    const forOther = await authority.authorize(input, { executorId: sibling.child.nodeId })
    if (forOther.kind !== 'permit') throw new Error(forOther.rejection.detail)
    expect(forOther.permit.executorId).toBe(sibling.child.nodeId)
    // A node asks only for itself, under a rule that allows the action, with a request the root can rebuild.
    const rejected = { retry: 'never' }
    expect(await authority.authorize(rest(sibling.child))).toEqual({ kind: 'rejected', rejection: { ...rejected, reason: 'INVALID_PROOF', detail: 'a node asks only for itself' } })
    expect(await authority.authorize({ ...input, action: 'file.export' })).toMatchObject({ kind: 'rejected', rejection: { reason: 'DENIED' } })
    expect(await authority.authorize({ ...input, extra: 1 } as never)).toMatchObject({ kind: 'rejected', rejection: { reason: 'INVALID_COMMAND' } })
  })

  it('keeps a lease with its original deadline and falls back on it while its root is unreachable', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await granting({ authority: { offlineLeaseMaxMs: 10_000 } })
    const first = await admit(rig)
    const other = (await admit(rig)).child
    const { ctx, home } = await controlled(rig, first)
    await commit(rig, grant(first.child.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: first.child.nodeId }] }))
    await ctx.networkAuthority.sync()
    const authority = ctx.networkAuthority
    const input = rest(first.child)
    const issued = await authority.lease(input)
    if (!('lease' in issued)) throw new Error(issued.rejection.detail)
    const { lease } = issued
    expect(lease).toMatchObject({ holder: first.child.nodeId, executorId: first.child.nodeId, expiresAt: NOW + 10_000 })
    // A later lease of the same request is kept beside the first, each with the deadline its root signed.
    vi.setSystemTime(NOW + 1_000)
    const renewed = await authority.lease(input)
    if (!('lease' in renewed)) throw new Error(renewed.rejection.detail)
    vi.setSystemTime(NOW)
    expect(renewed.lease.expiresAt).toBe(NOW + 11_000)
    vi.setSystemTime(NOW + 500)
    const earlier = await authority.lease(input)
    if (!('lease' in earlier)) throw new Error(earlier.rejection.detail)
    vi.setSystemTime(NOW)
    expect(await storedTables(home)).toMatchObject({
      leases: {
        [lease.leaseId]: { lease, issuedAt: lease.issuedAt },
        [renewed.lease.leaseId]: { lease: renewed.lease, issuedAt: renewed.lease.issuedAt },
      },
    })
    expect(await authority.lease({ ...input, action: 'child.create' })).toMatchObject({ rejection: { reason: 'DENIED' } })
    // The root goes away.
    await rig.ctx.fiber.dispose()
    const unavailable = { reason: 'AUTHORITY_UNAVAILABLE', retry: 'reconnect', detail: `the root at ${rig.origin as string} could not be reached` }
    await expect(authority.authorize(input)).resolves.toEqual({ kind: 'rejected', rejection: unavailable })
    await expect(authority.lease(input)).resolves.toEqual({ rejection: unavailable })
    await expect(authority.sync()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    await expect(authority.command(grant(first.child.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: first.child.nodeId }] })))
      .rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    // The stored lease still carries the deadline the root signed, and only the executor judges it.
    const expected = { executorId: first.child.nodeId, actorId: first.child.nodeId, action: 'rest.call' as const, resourceDigest: digestOf(input.resource) }
    // The newest lease of the request is the one a gate falls back on.
    expect(authority.heldLease(expected, NOW + 5_000)).toEqual(renewed.lease)
    expect(authority.heldLease({ ...expected, executorId: other.nodeId }, NOW)).toBeUndefined()
    expect(authority.heldLease({ ...expected, actorId: other.nodeId }, NOW)).toBeUndefined()
    expect(authority.heldLease({ ...expected, action: 'file.export' }, NOW)).toBeUndefined()
    expect(authority.heldLease({ ...expected, resourceDigest: digestOf({ path: '/orders/2' }) }, NOW)).toBeUndefined()
    expect(authority.heldLease(expected, NOW + 11_000)).toBeUndefined()
    vi.setSystemTime(NOW + 5_000)
    expect(await authority.consume(lease, { expected }, async () => 'ran offline')).toBe('ran offline')
    // A restart keeps each lease and extends none.
    const again = (await restart(ctx)).networkAuthority
    expect(again.heldLease(expected, NOW + 5_000)).toEqual(renewed.lease)
    vi.setSystemTime(NOW + 10_000)
    expect(again.heldLease(expected, NOW + 10_000)).toEqual(renewed.lease)
    await expect(again.consume(lease, { expected }, async () => 'never')).rejects.toMatchObject({ reason: 'EXPIRED' })
    vi.setSystemTime(NOW + 11_000)
    expect(again.heldLease(expected, NOW + 11_000)).toBeUndefined()
    await expect(again.consume(renewed.lease, { expected }, async () => 'never')).rejects.toMatchObject({ reason: 'EXPIRED' })
  })

  it('commands as the node, retries once on a stale revision, and signs the initiation of its caller or its run', async () => {
    const rig = await granting()
    const first = await admit(rig)
    const { ctx } = await controlled(rig, first)
    const authority = ctx.networkAuthority
    const scope = { actions: ['rest.call' as const], targets: [{ kind: 'node' as const, id: first.child.nodeId }] }
    const parent = await commit(rig, grant(first.child.nodeId, { ...scope, redelegable: true }))
    const { delta } = parent.decision
    if (delta.kind !== 'rule.issued') throw new Error('the root issued no rule')
    await authority.sync()
    // Outside any run the command carries the caller entry, and the root records the node as the actor.
    const delegated = await authority.command(grant(first.child.nodeId, { ...scope, basis: delta.rule.ruleId }))
    const record = rig.ctx.networkAuthority.recordAt(3)
    if (record === undefined) throw new Error('the delegation left no record')
    // The root's answer rides the link unchanged: the record it committed beside the receipt.
    expect(delegated).toEqual({
      ok: true, replayed: false, receipt: { opId: record.decision.opId, revision: 3, affectedIds: record.decision.affectedIds }, record,
    })
    expect(record.decision).toMatchObject({ actor: first.child.nodeId, initiation: { entry: 'caller' }, operation: 'rule.delegate' })
    const issued = record.decision.delta
    if (issued.kind !== 'rule.issued') throw new Error('the delegation issued no rule')
    // Inside an agent run the command carries the session and the position of its log at signing.
    await ctx.plugin(AgentRegistry)
    const run = { id: SessionId('run-1'), session: { id: SessionId('session-1'), seq: 7 } } as unknown as Agent
    const revoked = await ctx.agents.withInitiator(run, () => authority.command({ type: 'rule.revoke', ruleId: issued.rule.ruleId, reason: 'audit' }))
    expect(revoked).toMatchObject({ ok: true, receipt: { revision: 4 }, record: rig.ctx.networkAuthority.recordAt(4) })
    expect(rig.ctx.networkAuthority.recordAt(4)?.decision.initiation).toEqual({ entry: 'session', session: { id: 'session-1', seq: 7 } })
    // An in-process caller that already holds an initiation keeps it.
    const explicit = { entry: 'session' as const, session: { id: 'held-before', seq: 1 } }
    await authority.sync()
    const again = grant(first.child.nodeId, { ...scope, basis: delta.rule.ruleId })
    const kept = await ctx.agents.withInitiator(run, () => authority.command(again, explicit))
    expect(kept).toMatchObject({ ok: true, receipt: { revision: 5 }, record: rig.ctx.networkAuthority.recordAt(5) })
    expect(rig.ctx.networkAuthority.recordAt(5)?.decision.initiation).toEqual(explicit)
    // A revision the node read before the root committed again is stale once: the node syncs and submits afresh.
    await admit(rig)
    const stale = await authority.command(grant(first.child.nodeId, { ...scope, basis: delta.rule.ruleId }))
    expect(stale).toMatchObject({ ok: true, replayed: false, receipt: { revision: 7 }, record: rig.ctx.networkAuthority.recordAt(7) })
    expect(authority.revision).toBe(6)
    expect((await rig.status()).revision).toBe(7)
    // Any other refusal is the root's answer as it came.
    expect(await authority.command({ type: 'rule.revoke', ruleId: issued.rule.ruleId, reason: 'twice' })).toMatchObject({ ok: false, rejection: { reason: 'DENIED' } })
  })

  it('ports a root to its own committer, and fails loud once closed', async () => {
    const rig = await granting()
    const authority = rig.ctx.networkAuthority
    const port = authority.rootPort()
    const command = envelope(rig.networkId, 0, rig.root, grant(rig.root.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: rig.root.nodeId }] }))
    const first = await port.apply(command)
    expect(first).toMatchObject({ ok: true, replayed: false, receipt: { revision: 1 } })
    expect((first as { record: SignedDecision }).record).toEqual(authority.recordAt(1))
    expect(await port.apply(command)).toMatchObject({ ok: true, replayed: true, receipt: { revision: 1 }, record: authority.recordAt(1) })
    expect(await port.committed(command.command.opId)).toEqual(authority.recordAt(1))
    expect(await port.committed(brandString<NetworkOpId>(randomUUID()))).toBeUndefined()
    expect(await port.apply(envelope(rig.networkId, 0, rig.root, grant(rig.root.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: rig.root.nodeId }] }))))
      .toMatchObject({ ok: false, rejection: { reason: 'STALE_REVISION', observedRevision: 1 } })
    // A root commits through its own port as a caller outside any run, and is answered the same way.
    expect(await authority.command(grant(rig.root.nodeId, { actions: ['queue.read'], targets: [{ kind: 'node', id: rig.root.nodeId }] })))
      .toMatchObject({ ok: true, replayed: false, receipt: { revision: 2 }, record: authority.recordAt(2) })
    expect(authority.recordAt(2)?.decision.initiation).toEqual({ entry: 'caller' })
    const observed: number[] = []
    const bound = await rooted({ bind: (ctx) => { ctx.provide('networkWatermark', { highestRevision: async () => 0, observed: async (_networkId: NetworkId, revision: number) => { observed.push(revision) } }) } })
    await commit(bound, grant(bound.root.nodeId, { actions: ['queue.read'], targets: [{ kind: 'node', id: bound.root.nodeId }] }))
    expect(await bound.ctx.networkAuthority.sync()).toEqual({ throughRevision: 1 })
    expect(observed).toEqual([1])
    await bound.ctx.fiber.dispose()
    await rig.ctx.fiber.dispose()
    // Closed, the medium holds no entry either: the local entry is refused before anything is signed for it.
    await expect(authority.command(grant(rig.root.nodeId, { actions: ['queue.read'], targets: [{ kind: 'node', id: rig.root.nodeId }] })))
      .rejects.toMatchObject({ reason: 'ENTRY_LOG_UNAVAILABLE', detail: 'network-authority: the medium is not open' })
  })

  it('refuses at construction a control origin that is not a bare origin', async () => {
    await expect(boot(await temporary(), { authority: { controlOrigin: 'https://root.example/path' } })).rejects.toMatchObject({ reason: 'INVALID_COMMAND' })
    await expect(boot(await temporary(), { authority: { controlOrigin: 'ftp://root.example' } })).rejects.toMatchObject({ reason: 'INVALID_COMMAND' })
  })
})
