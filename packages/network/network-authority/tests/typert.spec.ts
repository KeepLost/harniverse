/** Strict Remote contract generation for the network namespace. */
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FaceModelEmitter, WorkspaceAnalyzer, type WorkspaceAnalyzerOptions } from '@deepseek-ai/dsh-typert-generator'
import { expect, it } from 'vitest'
import { commandMessage, signMessage } from '@deepseek-ai/dsh-network-governance'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { NetworkAdmissionId, NetworkEdgeId, NetworkOpId } from '@deepseek-ai/dsh-network-governance'
import { birth, fullTree, identity, network } from '../../network-governance/tests/harness.ts'

interface Method {
  readonly method: string
  readonly requiredCapability: string
  readonly parameters: readonly { readonly codec: { readonly schema: { safeParse(value: unknown): { success: boolean } } } }[]
  readonly result: { readonly schema: { safeParse(value: unknown): { success: boolean } } }
}

it('generates one executable strict Remote schema for the network namespace with its two capabilities', { timeout: 60_000 }, async () => {
  const root = resolve(import.meta.dirname, '../../../..')
  const temp = await mkdtemp(join(tmpdir(), 'network-typert-'))
  try {
    const config = join(temp, 'host.json')
    await writeFile(config, JSON.stringify({
      extends: join(root, 'tsconfig.base.json'), files: [], include: [],
      references: [
        'packages/network/network-authority',
        'packages/network/network-governance',
        'packages/peer/peer-protocol',
        'packages/typert/protocol',
        'packages/storage/storage-domain',
        'packages/util/home-paths',
        'packages/runtime-diagnostics/invariants',
        'packages/sdk/client',
        'packages/core/agent',
        'packages/host/webserver',
        'packages/client/connection/tsconfig.host.json',
        'packages/auth/authentication',
      ].map(path => ({ path: join(root, path, path.endsWith('.json') ? '' : 'tsconfig.json') })),
    }))
    const options: WorkspaceAnalyzerOptions = { root, hostConfig: config, faces: ['host'], packages: ['@deepseek-ai/dsh-network-authority'], checkDiagnostics: false }
    const workspace = new WorkspaceAnalyzer(options).analyze()
    const face = workspace.faces[0]
    if (face === undefined) throw new Error('the host face is missing')
    const artifact = new FaceModelEmitter(face).emit('@deepseek-ai/dsh-network-authority')
    if (artifact.remote === undefined) {
      throw new Error(JSON.stringify(face.packages.map(pkg => ({ name: pkg.name, invocations: pkg.invocations }))))
    }
    // The emitted module imports `zod` bare; point it at the generator's copy by file URL instead of a node_modules
    // link, which Windows junction resolution does not honour from a temp directory.
    const zodDir = dirname(createRequire(join(root, 'packages/typert/generator/package.json')).resolve('zod/package.json'))
    const source = artifact.remote.js.replace(/from 'zod'/g, `from '${pathToFileURL(join(zodDir, 'index.js')).href}'`)
    const module = join(temp, 'network.mjs')
    await writeFile(module, source)
    const generated = await import(/* @vite-ignore */ pathToFileURL(module).href) as { TYPERT_REMOTE: { descriptors: readonly Method[] } }
    const { TYPERT_REMOTE } = generated
    const methods = TYPERT_REMOTE.descriptors
    expect(methods.map(method => method.method)).toEqual([
      'ack', 'apply', 'audit', 'authorize', 'changes', 'create', 'operation', 'overview', 'relation', 'status', 'topology',
    ])
    // The network wire sits behind its own entry capability; registering and inspecting the root stay owner business.
    const wire = new Set(['ack', 'apply', 'authorize', 'changes', 'operation', 'topology'])
    expect(methods.filter(method => wire.has(method.method)).every(method => method.requiredCapability === 'harniverse.network')).toBe(true)
    expect(methods.filter(method => !wire.has(method.method)).every(method => method.requiredCapability === 'harniverse.administer')).toBe(true)
    const schema = methods.find(method => method.method === 'apply')?.parameters[0]?.codec.schema
    if (schema === undefined) throw new Error('network/apply has no request codec')
    const rootActor = identity()
    const child = identity()
    const state = network(rootActor)
    const command = {
      v: 1 as const, networkId: state.network.networkId, opId: brandString<NetworkOpId>('00000000-0000-4000-8000-000000000001'), expectedRevision: 0,
      actorId: rootActor.nodeId, audience: state.network.networkId, initiation: { entry: 'caller' as const }, operation: birth(rootActor.nodeId, child),
    }
    const proof = { signature: signMessage(rootActor.privateKeyPem, commandMessage(command)) }
    expect(schema.safeParse({ envelope: { command, proof } }).success).toBe(true)
    expect(schema.safeParse({ envelope: { command, proof: { signature: 1 } } }).success).toBe(false)
    expect(schema.safeParse({ envelope: { command: { ...command, v: 2 }, proof } }).success).toBe(false)
    expect(schema.safeParse({}).success).toBe(false)
    // A node asks only with its proof and the request it signed; the executor and the lease flag ride beside them.
    const authorize = methods.find(method => method.method === 'authorize')?.parameters[0]?.codec.schema
    if (authorize === undefined) throw new Error('network/authorize has no request codec')
    const request = {
      actorId: child.nodeId, action: 'rest.call', targets: [{ kind: 'node', id: child.nodeId }],
      resource: { origin: 'https://orders.example', method: 'GET', path: '/orders/1' }, approvals: [],
    }
    const read = { viewerId: rootActor.nodeId, timestamp: 1, nonce: 'n', signature: 'AAAA' }
    expect(authorize.safeParse({ proof: read, input: request }).success).toBe(true)
    expect(authorize.safeParse({ proof: read, input: request, executorId: rootActor.nodeId, lease: true }).success).toBe(true)
    // The codec judges the declared fields; the exact request shape is judged where it is rebuilt, at the root.
    expect(authorize.safeParse({ proof: read, input: { ...request, targets: [{ kind: 'node' }] } }).success).toBe(false)
    expect(authorize.safeParse({ proof: read }).success).toBe(false)
    expect(authorize.safeParse({ proof: { viewerId: read.viewerId, timestamp: 1, nonce: 'n' }, input: request }).success).toBe(false)
    expect(authorize.safeParse({ proof: read, input: request, lease: 'yes' }).success).toBe(false)
    // A committed operation answers with its signed record beside the receipt; a page may carry the serving mode.
    const record = { decision: fullTree().decisions[0], signature: 'AAAA' }
    const receipt = { opId: command.opId, revision: 1, affectedIds: [child.nodeId] }
    const operation = methods.find(method => method.method === 'operation')!.result.schema
    expect(operation.safeParse({ ok: true, status: 'committed', receipt, record }).success).toBe(true)
    expect(operation.safeParse({ ok: true, status: 'committed', receipt }).success).toBe(false)
    // A committed submission, fresh or replayed, answers the same way over the wire; a refusal keeps its shape.
    const apply = methods.find(method => method.method === 'apply')!.result.schema
    expect(apply.safeParse({ ok: true, replayed: false, receipt, record }).success).toBe(true)
    expect(apply.safeParse({ ok: true, replayed: true, receipt, record }).success).toBe(true)
    expect(apply.safeParse({ ok: true, replayed: true, receipt }).success).toBe(false)
    expect(apply.safeParse({ ok: false, rejection: { reason: 'DENIED', retry: 'never', detail: 'no rule allows this action' } }).success).toBe(true)
    const authorizeResult = methods.find(method => method.method === 'authorize')!.result.schema
    expect(authorizeResult.safeParse({ kind: 'rejected', rejection: { reason: 'DENIED', retry: 'never', detail: 'no rule allows this action' } }).success).toBe(true)
    expect(authorizeResult.safeParse({ ok: false, rejection: { reason: 'DENIED', retry: 'never', detail: 'no rule allows this action' } }).success).toBe(true)
    expect(authorizeResult.safeParse({ kind: 'lease' }).success).toBe(false)
    expect(authorizeResult.safeParse({ ok: true }).success).toBe(false)
    // The management plane reads the tree and submits relations as an owner; its request names one operation and only the fields it reads.
    const relation = methods.find(method => method.method === 'relation')!.parameters[0]!.codec.schema
    expect(relation.safeParse({ operation: 'admission.withdraw', admissionId: 'a', reason: 'retired' }).success).toBe(true)
    expect(relation.safeParse({ operation: 'endpoint.register', endpointId: 'https://api.example' }).success).toBe(true)
    expect(relation.safeParse({ operation: 'admission.changeMode' }).success).toBe(false)
    expect(relation.safeParse({ operation: 'rule.delegate', basis: 'root', rule: { holder: 'n', actions: ['queue.read'], mode: 'delegated', validUntil: 1, redelegable: false } }).success).toBe(true)
    expect(relation.safeParse({ operation: 'rule.delegate', basis: 'root', rule: { holder: 'n', actions: ['queue.read'], targets: [{ kind: 'node', id: 'n' }], mode: 'individual', maxChildren: 1, validUntil: 1, redelegable: true } }).success).toBe(true)
    expect(relation.safeParse({ operation: 'rule.delegate', basis: 'root', rule: { holder: 'n', actions: 'queue.read', mode: 'delegated', validUntil: 1, redelegable: false } }).success).toBe(false)
    expect(relation.safeParse({ operation: 'rule.revoke', ruleId: 'r', reason: 'retired' }).success).toBe(true)
    expect(relation.safeParse({ operation: 'node.destroy', nodeId: 'n', reason: 7 }).success).toBe(false)
    expect(relation.safeParse({}).success).toBe(false)
    const relationResult = methods.find(method => method.method === 'relation')!.result.schema
    expect(relationResult.safeParse({ ok: true, replayed: false, receipt }).success).toBe(true)
    expect(relationResult.safeParse({ ok: false, rejection: { reason: 'NOT_DECIDER', retry: 'never', detail: 'another instance decides' } }).success).toBe(true)
    const overview = methods.find(method => method.method === 'overview')!.result.schema
    const acks = [{ nodeId: child.nodeId, throughRevision: 1, at: 1 }]
    const node = {
      nodeId: child.nodeId, identityKey: 'AAAA', hostAccountId: 'uid:9000', life: 'live', relation: 'attached', unconfirmed: 1,
      edge: { edgeId: brandString<NetworkEdgeId>('11111111-2222-4333-8444-555555555555'), parentId: rootActor.nodeId, kind: 'born' },
      admission: { admissionId: brandString<NetworkAdmissionId>('99999999-8888-4777-8666-555544443333'), deciderId: rootActor.nodeId },
    }
    expect(overview.safeParse({ status: { mode: 'normal', revision: 1, offlineLeaseMaxMs: 0, acks }, nodes: [node], endpoints: [], registrations: [], peerLinks: [], rules: [], entryGaps: [] }).success).toBe(true)
    expect(overview.safeParse({
      status: { mode: 'read-only', revision: 1, offlineLeaseMaxMs: 0, acks }, nodes: [{ ...node, relation: 'withdrawn', acknowledged: { throughRevision: 1, at: 1 } }],
      endpoints: [], registrations: [], peerLinks: [], rules: [], entryGaps: [{ from: 1, to: 2, cause: 'damaged', detail: 'lost' }],
      host: { watermark: 1, applied: true },
      queue: { queues: [], inboxPending: 0, inboxEntries: 0, retentionGaps: 0, keptBytes: 0, diskBudgetBytes: 1 },
      transfer: {
        authorized: 0, copying: 0, committed: 0, cancelled: 0, failed: 0, stagingBytes: 0, expiredStagingBytes: 0, pins: 0, stagingTtlMs: 1,
      },
    }).success).toBe(true)
    expect(overview.safeParse({ status: { mode: 'none', revision: 0, offlineLeaseMaxMs: 0, acks }, nodes: [{ ...node, relation: 'loose' }], endpoints: [], registrations: [], peerLinks: [], rules: [], entryGaps: [] }).success).toBe(false)
    const audit = methods.find(method => method.method === 'audit')!
    expect(audit.parameters[0]!.codec.schema.safeParse({ brokerId: child.nodeId, queueId: 'orders', fromOffset: 0, reason: 'reconcile' }).success).toBe(true)
    expect(audit.parameters[0]!.codec.schema.safeParse({ brokerId: child.nodeId, queueId: 'orders', fromOffset: 0, toOffset: 3, reason: 'reconcile' }).success).toBe(true)
    expect(audit.parameters[0]!.codec.schema.safeParse({ brokerId: child.nodeId, queueId: 'orders', reason: 'reconcile' }).success).toBe(false)
    expect(audit.result.schema.safeParse({
      entries: [{ offset: 0, sender: child.nodeId, messageId: 'm', target: 'subscribers', body: 'b', acceptedAt: 1, deliverUntil: 2 }],
      audit: { caller: child.nodeId, reason: 'reconcile', at: 3, fromOffset: 0, toOffset: 0, count: 1 },
    }).success).toBe(true)
    expect(audit.result.schema.safeParse({ entries: [] }).success).toBe(false)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
