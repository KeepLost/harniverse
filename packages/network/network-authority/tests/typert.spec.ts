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
import type { NetworkOpId } from '@deepseek-ai/dsh-network-governance'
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
    expect(methods.map(method => method.method)).toEqual(['ack', 'apply', 'authorize', 'changes', 'create', 'operation', 'status', 'topology'])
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
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
