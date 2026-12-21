/**
 * The management plane's Remotes: the overview with each node's confirmation, the relation operations the owner
 * submits, and the audit body read.
 */
import { randomUUID } from 'node:crypto'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as ApiGateway from '@deepseek-ai/dsh-api-gateway'
import * as WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Typert from '@deepseek-ai/dsh-typert-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Admission, NetworkNodeId, NetworkRuleId } from '@deepseek-ai/dsh-network-governance'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { identity, join } from '../../network-governance/tests/harness.ts'
import * as Queue from '../../network-queue/src/index.ts'
import { nodeRowsOf, relationOf } from '../src/admin.ts'
import type { NetworkNodeRow, QueueOverview, TransferOverview } from '../src/types.ts'
import {
  accepted, admit, boot, cleanup, commit, proofOf, rooted, temporary, type Rig,
} from './harness.ts'
import FakeAuthentication from './support/fake-authentication.ts'
import { ENTRY_FAULT_ENV } from './support/faulty-json.ts'

afterEach(async () => {
  process.env[ENTRY_FAULT_ENV] = ''
  await cleanup()
})

/** The serving stack over a token authentication whose three tokens carry one capability each. */
const SERVING = {
  rows: [
    '- { id: authentication, name: fake-authentication }',
    '- { id: webserver, name: webserver, inject: [authentication], config: { host: 127.0.0.1, port: 0 } }',
    '- { id: typert, name: typert }',
    '- { id: gateway, name: gateway }',
    '- { id: connection, name: connection }',
  ],
  modules: { 'fake-authentication': FakeAuthentication, webserver: WebServer, typert: Typert, gateway: ApiGateway, connection: Connection },
}

interface WireBody {
  readonly result?: {
    readonly ok?: boolean
    readonly value?: unknown
    readonly error?: { readonly code?: string; details?: { readonly reason?: string } }
  }
}

/** One Connection RPC over HTTP, as the browser's Remote client sends it. */
async function call(
  origin: string, token: string | undefined, method: string, args: Record<string, unknown>,
): Promise<{ status: number; body: WireBody }> {
  const response = await fetch(`${origin}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }),
  })
  const text = await response.text()
  let body: WireBody = {}
  try {
    body = JSON.parse(text) as WireBody
  } catch {
    // A refused request answers with a plain word, not a result envelope.
  }
  return { status: response.status, body }
}

/** A root behind the token-authenticated serving stack, with the real queue service mounted where asked. */
async function serving(options: { queue?: boolean } = {}): Promise<Rig & { origin: string }> {
  const rig = await rooted({
    extra: {
      rows: [...SERVING.rows, ...(options.queue === true ? ["- name: '@deepseek-ai/dsh-network-queue'", '  config: { deliverIntervalMs: 0 }'] : [])],
      modules: { ...SERVING.modules, ...(options.queue === true ? { '@deepseek-ai/dsh-network-queue': Queue } : {}) },
    },
  })
  if (rig.origin === undefined) throw new Error('the web server did not mount')
  return { ...rig, origin: rig.origin }
}

/** The one admission the root decides over: the birth it approved. */
function admittedAdmissionOf(rig: Rig): Admission {
  const admission = rig.ctx.networkAuthority.snapshot()?.admissions.find(entry => entry.deciderId === rig.root.nodeId)
  if (admission === undefined) throw new Error('the birth opened no admission the root decides')
  return admission
}

/** The figures a scripted queue or transfer service answers. */
const QUEUE: QueueOverview = {
  queues: [{ queueId: 'orders', nextOffset: 3, pendingDeliveries: 1, redeliveries: 2, skipped: { expired: 0, unsubscribed: 0, pathClosed: 1 } }],
  inboxPending: 1, inboxEntries: 4, retentionGaps: 1, keptBytes: 120, diskBudgetBytes: 4096,
}
const TRANSFER: TransferOverview = {
  authorized: 1, copying: 0, committed: 2, cancelled: 0, failed: 1,
  stagingBytes: 512, expiredStagingBytes: 0, pins: 1, stagingTtlMs: 86_400_000,
}

describe('the management plane over the network Remote', () => {
  it('reaches only an owner, through the gateway, on every one of its three Remotes', async () => {
    const { origin, root } = await serving()
    const input = { operation: 'node.destroy', nodeId: root.nodeId, reason: 'retired' }
    const audit = { brokerId: root.nodeId, queueId: 'orders', fromOffset: 0, reason: 'reconcile' }
    for (const method of ['network/overview', 'network/relation', 'network/audit']) {
      expect((await call(origin, undefined, method, { input })).status, method).toBe(401)
    }
    expect((await call(origin, 'network', 'network/overview', {})).status).toBe(403)
    expect((await call(origin, 'observer', 'network/relation', { input })).status).toBe(403)
    expect((await call(origin, 'network', 'network/audit', { input: audit })).status).toBe(403)
    const overview = (await call(origin, 'owner', 'network/overview', {})).body.result
    expect(overview?.ok).toBe(true)
    expect(overview?.value).toMatchObject({ status: { mode: 'normal', networkId: expect.any(String) as string }, nodes: [{ relation: 'root' }] })
    const refused = (await call(origin, 'owner', 'network/audit', { input: audit })).body.result
    expect(refused).toMatchObject({ ok: false, error: { code: 'network-failed', details: { reason: 'DENIED' } } })
  })

  it('shows an unbound home as no network, with no node, no host memory, and no operational fact', async () => {
    const ctx = await boot(await temporary('network-authority-admin-'))
    expect(await ctx.networkAuthority.overview()).toEqual({
      status: { mode: 'none', revision: 0, offlineLeaseMaxMs: 0, acks: [] },
      nodes: [], endpoints: [], registrations: [], peerLinks: [], rules: [], entryGaps: [],
    })
    expect(nodeRowsOf(undefined, [])).toEqual([])
    await expect(ctx.networkAuthority.relation({ operation: 'node.destroy', nodeId: brandString<NetworkNodeId>(randomUUID()), reason: 'r' }))
      .rejects.toMatchObject({ code: 'network-failed', details: { reason: 'AUTHORITY_UNAVAILABLE' } })
    await expect(ctx.networkAuthority.audit({ brokerId: 'b', queueId: 'orders', fromOffset: 0, reason: 'r' }))
      .rejects.toMatchObject({ code: 'network-failed', details: { reason: 'AUTHORITY_UNAVAILABLE' } })
  })

  it('lists every node with the relation it stands under, the decisions it has not confirmed, and its last acknowledgement', async () => {
    const rig = await rooted()
    const { child } = await admit(rig)
    const overview = await rig.ctx.networkAuthority.overview()
    expect(overview).not.toHaveProperty('host')
    expect(overview).not.toHaveProperty('queue')
    expect(overview).not.toHaveProperty('transfer')
    expect(overview.entryGaps).toEqual([])
    expect(overview.rules).toEqual([])
    expect(overview.nodes.map(row => row.nodeId)).toEqual([rig.root.nodeId, child.nodeId].sort())
    const rootRow = overview.nodes.find(row => row.nodeId === rig.root.nodeId)
    const childRow = overview.nodes.find(row => row.nodeId === child.nodeId)
    expect(rootRow).toMatchObject({ relation: 'root', unconfirmed: 0, life: 'live', hostAccountId: 'uid:1000' })
    expect(rootRow).not.toHaveProperty('acknowledged')
    expect(rootRow).not.toHaveProperty('edge')
    expect(childRow).toMatchObject({
      identityKey: child.publicKey, relation: 'attached', life: 'live', hostAccountId: 'uid:9000',
      edge: { parentId: rig.root.nodeId, kind: 'born' }, admission: { admissionId: expect.any(String) as string, deciderId: rig.root.nodeId },
    })
    // The birth decision is addressed to the child, and the child has acknowledged nothing yet.
    expect(childRow?.unconfirmed).toBe(1)
    expect(childRow).not.toHaveProperty('acknowledged')
    const { throughRevision } = accepted(await rig.ctx.networkAuthority.ack({
      proof: proofOf(child, 'network/ack', { throughRevision: overview.status.revision }), throughRevision: overview.status.revision,
    }))
    const confirmed = (await rig.ctx.networkAuthority.overview()).nodes.find(row => row.nodeId === child.nodeId)
    expect(confirmed).toMatchObject({ unconfirmed: 0, acknowledged: { throughRevision, at: expect.any(Number) as number } })
  })

  it('keeps a withdrawn node in the tree under its edge with no open admission, and lists a detached one as ended', async () => {
    const rig = await rooted()
    const { child } = await admit(rig)
    const admission = admittedAdmissionOf(rig)
    accepted(await rig.ctx.networkAuthority.relation({ operation: 'admission.withdraw', admissionId: admission.admissionId, reason: 'test retired' }))
    const rowOf = async (): Promise<NetworkNodeRow | undefined> =>
      (await rig.ctx.networkAuthority.overview()).nodes.find(row => row.nodeId === child.nodeId)
    const withdrawn = await rowOf()
    expect(withdrawn).toMatchObject({ relation: 'withdrawn', edge: { parentId: rig.root.nodeId, kind: 'born' }, unconfirmed: 2 })
    expect(withdrawn).not.toHaveProperty('admission')
    accepted(await rig.ctx.networkAuthority.relation({ operation: 'admission.readmit', edgeId: admission.edgeId, basis: 'root' }))
    const readmitted = await rowOf()
    expect(readmitted).toMatchObject({ relation: 'attached', admission: { deciderId: rig.root.nodeId }, unconfirmed: 3 })
    expect(readmitted?.admission?.admissionId).not.toBe(admission.admissionId)
    const joiner = join(rig.ctx.networkAuthority.snapshot()!, rig.root, rig.root, identity())
    await commit(rig, joiner)
    accepted(await rig.ctx.networkAuthority.relation({ operation: 'edge.detach', edgeId: joiner.edgeId, reason: 'left on its own terms' }))
    const ended = (await rig.ctx.networkAuthority.overview()).nodes.find(row => row.nodeId === joiner.child)
    expect(ended).toMatchObject({ relation: 'ended', unconfirmed: 2 })
    expect(ended).not.toHaveProperty('edge')
    expect(ended).not.toHaveProperty('admission')
  })

  it('shows the host\'s revision memory against the committed revision and the operational facts of the services mounted', async () => {
    let watermark = 0
    const rig = await rooted({ bind: (ctx) => {
      ctx.provide('networkWatermark', { highestRevision: async () => watermark, observed: async () => {} })
      ctx.provide('networkQueue', { overview: async () => QUEUE })
      ctx.provide('networkTransfer', { overview: async () => TRANSFER })
    } })
    expect(await rig.ctx.networkAuthority.overview())
      .toMatchObject({ host: { watermark: 0, applied: true }, queue: QUEUE, transfer: TRANSFER, entryGaps: [] })
    await commit(rig, { type: 'endpoint.register', endpointId: 'https://api.example' })
    const behind = await rig.ctx.networkAuthority.overview()
    expect(behind.host).toEqual({ watermark: 0, applied: false })
    expect(behind.endpoints.map(endpoint => endpoint.endpointId)).toEqual(['https://api.example'])
    watermark = behind.status.revision
    expect((await rig.ctx.networkAuthority.overview()).host).toEqual({ watermark: behind.status.revision, applied: true })
  })

  it('submits each relation operation as this home, records the entry before it signs, and returns the root\'s receipt or refusal', async () => {
    const rig = await serving()
    const { child } = await admit(rig)
    const admission = admittedAdmissionOf(rig)
    const withdraw = { operation: 'admission.withdraw', admissionId: admission.admissionId, reason: 'retired' }
    const first = (await call(rig.origin, 'owner', 'network/relation', { input: withdraw })).body.result
    expect(first).toMatchObject({ ok: true, value: { ok: true, replayed: false, receipt: { affectedIds: [admission.admissionId] } } })
    const revision = (first?.value as { receipt: { revision: number } }).receipt.revision
    const again = (await call(rig.origin, 'owner', 'network/relation', { input: withdraw })).body.result
    expect(again).toMatchObject({ ok: true, value: { ok: false, rejection: { reason: 'ADMISSION_CLOSED', retry: 'never' } } })
    const registered = accepted(await rig.ctx.networkAuthority.relation({ operation: 'endpoint.register', endpointId: 'https://api.example', instanceId: child.nodeId }))
    expect(registered).toEqual({ ok: true, replayed: false, receipt: { opId: expect.any(String) as string, revision: revision + 1, affectedIds: ['https://api.example'] } })
    accepted(await rig.ctx.networkAuthority.relation({ operation: 'endpoint.release', endpointId: 'https://api.example', reason: 'retired' }))
    accepted(await rig.ctx.networkAuthority.relation({ operation: 'node.destroy', nodeId: child.nodeId, reason: 'decommissioned' }))
    expect((await rig.ctx.networkAuthority.overview()).nodes.find(row => row.nodeId === child.nodeId)).toMatchObject({ life: 'destroyed', relation: 'ended' })
    // A released address keeps its record and carries the revision that released it.
    expect((await rig.ctx.networkAuthority.overview()).endpoints).toMatchObject([{ endpointId: 'https://api.example', instanceId: child.nodeId, releasedRevision: expect.any(Number) as number }])
    // Every submission is one local entry the log holds before anything was signed for it, under the Remote and its capability.
    const entries = rig.ctx.networkAuthority.entries().entries
    expect(entries.map(entry => [entry.request.type, entry.principal, entry.auth])).toEqual([
      ['admission.withdraw', 'remote:network/relation', 'grant:harniverse.administer'],
      ['admission.withdraw', 'remote:network/relation', 'grant:harniverse.administer'],
      ['endpoint.register', 'remote:network/relation', 'grant:harniverse.administer'],
      ['endpoint.release', 'remote:network/relation', 'grant:harniverse.administer'],
      ['node.destroy', 'remote:network/relation', 'grant:harniverse.administer'],
    ])
    expect(entries[0]?.request.ids).toEqual({ admissionId: admission.admissionId })
    expect(entries[2]?.request.ids).toEqual({ endpointId: 'https://api.example', instanceId: child.nodeId })
  })

  it('issues a rule to a node, lists it with its issuer and basis, and revokes it', async () => {
    const rig = await serving()
    const { child } = await admit(rig)
    const basis = 'root'
    const issued = accepted(await rig.ctx.networkAuthority.relation({
      operation: 'rule.delegate', basis,
      rule: { holder: child.nodeId, actions: ['queue.publish', 'queue.read'], mode: 'delegated', validUntil: 1_800_003_600_000, redelegable: false },
    }))
    const rule = (await rig.ctx.networkAuthority.overview()).rules[0]
    expect(rule).toMatchObject({
      holder: child.nodeId, issuer: rig.root.nodeId, basis, effect: 'allow', mode: 'delegated', validUntil: 1_800_003_600_000, redelegable: false,
      scope: { actions: ['queue.publish', 'queue.read'], targets: [{ kind: 'node', id: child.nodeId }] },
    })
    expect(rule?.ruleId).toBeDefined()
    expect(issued.receipt.affectedIds).toEqual([rule?.ruleId])
    const named = accepted(await rig.ctx.networkAuthority.relation({
      operation: 'rule.delegate', basis,
      rule: {
        ruleId: '77777777-6666-4555-8444-333333333333', holder: child.nodeId, actions: ['file.import'], targets: [{ kind: 'subtree', id: child.nodeId }],
        mode: 'individual', maxChildren: 2, validUntil: 1_800_003_600_000, redelegable: true,
      },
    }))
    expect(named.receipt.affectedIds).toEqual(['77777777-6666-4555-8444-333333333333'])
    expect((await rig.ctx.networkAuthority.overview()).rules[1]).toMatchObject({
      ruleId: '77777777-6666-4555-8444-333333333333', scope: { targets: [{ kind: 'subtree', id: child.nodeId }] }, mode: 'individual', limits: { maxChildren: 2 }, redelegable: true,
    })
    accepted(await rig.ctx.networkAuthority.relation({ operation: 'rule.revoke', ruleId: rule?.ruleId ?? '', reason: 'no longer needed' }))
    const [revoked] = (await rig.ctx.networkAuthority.overview()).rules
    expect(revoked).toMatchObject({ ruleId: rule?.ruleId, revokedAt: expect.any(Number) as number })
    expect(rig.ctx.networkAuthority.entries().entries.map(entry => entry.request.type)).toEqual(['rule.delegate', 'rule.delegate', 'rule.revoke'])
    await expect(rig.ctx.networkAuthority.relation({ operation: 'rule.delegate', basis, rule: { actions: ['queue.read'], mode: 'delegated', validUntil: 1, redelegable: false } as never }))
      .rejects.toMatchObject({ code: 'network-failed', details: { reason: 'INVALID_COMMAND' }, message: 'network: INVALID_COMMAND (rule.delegate needs rule.holder)' })
    await expect(rig.ctx.networkAuthority.relation({ operation: 'rule.delegate', basis }))
      .rejects.toMatchObject({ details: { reason: 'INVALID_COMMAND' }, message: 'network: INVALID_COMMAND (rule.delegate needs rule)' })
    await expect(rig.ctx.networkAuthority.relation({ operation: 'rule.revoke', reason: 'r' }))
      .rejects.toMatchObject({ details: { reason: 'INVALID_COMMAND' }, message: 'network: INVALID_COMMAND (rule.revoke needs ruleId)' })
  })

  it('carries a refusal of the root back as it stands, and an incomplete operation as a network failure that signed nothing', async () => {
    const rig = await serving()
    await admit(rig)
    const admission = admittedAdmissionOf(rig)
    expect(await rig.ctx.networkAuthority.relation({ operation: 'edge.detach', edgeId: admission.edgeId, reason: 'born relations do not end' }))
      .toMatchObject({ ok: false, rejection: { reason: 'BIRTH_IMMUTABLE', retry: 'never' } })
    expect(await rig.ctx.networkAuthority.relation({ operation: 'admission.withdraw', admissionId: brandString(randomUUID()), reason: 'r' }))
      .toMatchObject({ ok: false, rejection: { reason: expect.stringMatching(/^(NOT_FOUND|DENIED)$/u) as string } })
    const incomplete = (await call(rig.origin, 'owner', 'network/relation', { input: { operation: 'admission.withdraw' } })).body.result
    expect(incomplete).toMatchObject({ ok: false, error: { code: 'network-failed', details: { reason: 'INVALID_COMMAND' } } })
    // The two refusals the root judged were entries like any submission; the incomplete request never became a command.
    expect(rig.ctx.networkAuthority.entries().entries.map(entry => entry.request.type)).toEqual(['edge.detach', 'admission.withdraw'])
  })

  it('refuses a submission while the entry log cannot hold it, and shows the gap afterwards', async () => {
    process.env[ENTRY_FAULT_ENV] = 'all'
    const rig = await rooted({ faulty: true })
    await expect(rig.ctx.networkAuthority.relation({ operation: 'endpoint.register', endpointId: 'https://api.example' }))
      .rejects.toMatchObject({ code: 'network-failed', details: { reason: 'ENTRY_LOG_UNAVAILABLE' } })
    expect(rig.ctx.networkAuthority.snapshot()?.endpoints).toEqual([])
    expect((await rig.ctx.networkAuthority.overview()).entryGaps.map(gap => gap.cause)).toEqual(['append-failed'])
  })

  it('reads one queue\'s audit body through the queue service, or refuses where none is mounted', async () => {
    const page = {
      entries: [{ offset: 4, sender: brandString<NetworkNodeId>(randomUUID()), messageId: 'm-1', target: 'subscribers' as const, body: 'order O-1', acceptedAt: 1, deliverUntil: 2 }],
      audit: { caller: brandString<NetworkNodeId>(randomUUID()), reason: 'reconcile', at: 3, fromOffset: 4, toOffset: 4, count: 1 },
    }
    const auditRead = vi.fn(async () => page)
    const rig = await serving()
    rig.ctx.provide('networkQueue', { auditRead })
    const input = { brokerId: rig.root.nodeId, queueId: 'orders', fromOffset: 4, reason: 'reconcile' }
    expect(await rig.ctx.networkAuthority.audit(input)).toEqual(page)
    expect(await rig.ctx.networkAuthority.audit({ ...input, toOffset: 9 })).toEqual(page)
    expect(auditRead.mock.calls).toEqual([
      [{ networkId: rig.networkId, brokerId: rig.root.nodeId, queueId: 'orders' }, { fromOffset: 4, reason: 'reconcile' }],
      [{ networkId: rig.networkId, brokerId: rig.root.nodeId, queueId: 'orders' }, { fromOffset: 4, toOffset: 9, reason: 'reconcile' }],
    ])
    const bare = await serving()
    await expect(bare.ctx.networkAuthority.audit(input)).rejects.toMatchObject({
      code: 'network-failed', details: { reason: 'DENIED' }, message: 'network: DENIED (this composition mounts no network queue service)',
    })
  })

  it('answers the audit of a queue the real queue service keeps, under the rule this instance holds', async () => {
    const rig = await serving({ queue: true })
    const queue = rig.ctx.get('networkQueue') as { createQueue(queueId: string): Promise<{ queueId: string; brokerId: NetworkNodeId }>; publish(ref: unknown, message: unknown): Promise<unknown> }
    await commit(rig, {
      type: 'rule.delegate', basis: 'root',
      rule: {
        ruleId: brandString<NetworkRuleId>(randomUUID()), holder: rig.root.nodeId, effect: 'allow',
        scope: { actions: ['queue.create', 'queue.publish', 'queue.audit'], targets: [{ kind: 'node', id: rig.root.nodeId }] },
        mode: 'delegated', limits: {}, validUntil: 1_800_003_600_000, redelegable: false,
      },
    })
    const ref = await queue.createQueue('orders')
    await queue.publish(ref, { messageId: 'm-1', body: 'order O-1' })
    expect(await rig.ctx.networkAuthority.audit({ brokerId: ref.brokerId, queueId: 'orders', fromOffset: 0, reason: 'reconcile' })).toMatchObject({
      entries: [{ offset: 0, messageId: 'm-1', body: 'order O-1', sender: rig.root.nodeId }],
      audit: { caller: rig.root.nodeId, reason: 'reconcile', count: 1, toOffset: 0 },
    })
    expect(await rig.ctx.networkAuthority.overview()).toMatchObject({ queue: { queues: [{ queueId: 'orders', nextOffset: 1 }], keptBytes: 9 } })
  })
})

describe('the relation builder', () => {
  it('builds each operation from the fields it reads and mints the admission a re-admission opens', () => {
    const edgeId = '11111111-2222-4333-8444-555555555555'
    const readmit = relationOf({ operation: 'admission.readmit', edgeId, basis: 'root' })
    expect(readmit).toMatchObject({ type: 'admission.readmit', edgeId, basis: 'root', approvals: [] })
    expect(readmit.type === 'admission.readmit' ? readmit.admissionId : '').toMatch(/^[0-9a-f-]{36}$/u)
    expect(relationOf({ operation: 'node.destroy', nodeId: 'n', reason: 'r' })).toEqual({ type: 'node.destroy', nodeId: 'n', reason: 'r' })
    expect(relationOf({ operation: 'endpoint.register', endpointId: 'https://a.example' })).toEqual({ type: 'endpoint.register', endpointId: 'https://a.example' })
    expect(relationOf({ operation: 'endpoint.release', endpointId: 'https://a.example', reason: 'r' })).toEqual({ type: 'endpoint.release', endpointId: 'https://a.example', reason: 'r' })
  })

  it('refuses an operation the request left incomplete, naming the field it lacks', () => {
    const edgeId = '11111111-2222-4333-8444-555555555555'
    for (const [input, field] of [
      [{ operation: 'admission.withdraw', reason: 'r' }, 'admissionId'],
      [{ operation: 'admission.withdraw', admissionId: '', reason: 'r' }, 'admissionId'],
      [{ operation: 'edge.detach', edgeId }, 'reason'],
      [{ operation: 'node.destroy', nodeId: 'n' }, 'reason'],
      [{ operation: 'endpoint.register' }, 'endpointId'],
      [{ operation: 'endpoint.release', endpointId: 'https://a.example' }, 'reason'],
    ] as const) {
      expect(() => relationOf(input)).toThrow(new RegExp(`needs ${field}`, 'u'))
    }
    expect(() => relationOf({ operation: 'node.destroy', nodeId: 7 as never, reason: 'r' })).toThrow('node.destroy needs nodeId')
  })
})
