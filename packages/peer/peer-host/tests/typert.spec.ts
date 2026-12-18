/** Strict Remote contract generation for the peer namespace. */

import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WorkspaceAnalyzer, FaceModelEmitter } from '@deepseek-ai/dsh-typert-generator'
import { expect, it } from 'vitest'

/** One generated descriptor: its wire name, its capability, and the executable schemas of its parameters and result. */
interface Descriptor {
  method: string
  requiredCapability: string
  parameters: Array<{ codec: { schema: { safeParse(value: unknown): { success: boolean } } } }>
  result: { schema: { safeParse(value: unknown): { success: boolean } } }
}

const initiator = {
  instanceId: '3f2a8f9e-1111-4222-8333-444455556666',
  displayName: 'Laptop',
  platform: 'darwin',
  arch: 'arm64',
  version: '1.0.0-rc.3',
}

it('generates one executable strict Remote schema for the peer namespace with its two capabilities', { timeout: 30_000 }, async () => {
  const root = resolve(import.meta.dirname, '../../../..')
  const temp = await mkdtemp(join(tmpdir(), 'peer-typert-'))
  try {
    const config = join(temp, 'host.json')
    await writeFile(config, JSON.stringify({
      extends: join(root, 'tsconfig.base.json'), files: [], include: [],
      references: ['packages/peer/peer-host', 'packages/peer/peer-protocol', 'packages/core/session', 'packages/typert/protocol']
        .map(path => ({ path: join(root, path, 'tsconfig.json') })),
    }))
    const workspace = new WorkspaceAnalyzer({
      root, hostConfig: config, faces: ['host'], packages: ['@deepseek-ai/dsh-peer-host'], checkDiagnostics: false,
    }).analyze()
    const face = workspace.faces[0]!
    const artifact = new FaceModelEmitter(face).emit('@deepseek-ai/dsh-peer-host')
    expect(artifact.remote, JSON.stringify(face.packages.map(pkg => ({ name: pkg.name, invocations: pkg.invocations })))).toBeDefined()
    // The emitted module imports `zod` bare; point it at the generator's copy by file URL instead of a node_modules
    // link, which Windows junction resolution does not honour from a temp directory.
    const zodDir = dirname(createRequire(join(root, 'packages/typert/generator/package.json')).resolve('zod/package.json'))
    const zod = pathToFileURL(join(zodDir, 'index.js')).href
    const source = artifact.remote!.js.replace(/from 'zod'/g, `from '${zod}'`)
    expect(source).toContain(zod)
    const module = join(temp, 'peer.mjs')
    await writeFile(module, source)
    const { TYPERT_REMOTE } = await import(/* @vite-ignore */ pathToFileURL(module).href) as {
      TYPERT_REMOTE: { descriptors: Descriptor[] }
    }
    const methods = TYPERT_REMOTE.descriptors
    expect(methods.map(method => method.method)).toEqual([
      'append', 'approveSurface', 'audit', 'cancel', 'challenge', 'delegate', 'download', 'followup', 'hello', 'list',
      'rejectSurface', 'removePeer', 'result', 'revoke', 'sessions', 'setBudget', 'setSurface', 'subscribe', 'surface', 'upload',
    ])
    // The peer wire keeps its closed capability; the owner admin surface, revocation included, sits behind administer.
    const peerWire = new Set(['append', 'cancel', 'challenge', 'delegate', 'download', 'followup', 'hello', 'result', 'sessions', 'subscribe', 'surface', 'upload'])
    expect(methods.filter(method => peerWire.has(method.method)).every(method => method.requiredCapability === 'harniverse.peer')).toBe(true)
    expect(methods.filter(method => !peerWire.has(method.method))).toHaveLength(8)
    expect(methods.filter(method => !peerWire.has(method.method)).every(method => method.requiredCapability === 'harniverse.administer')).toBe(true)

    const hello = methods.find(method => method.method === 'hello')!
    const schema = hello.parameters[0]!.codec.schema
    expect(schema.safeParse({
      challenge: 'nonce',
      identity: initiator,
      proof: { publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE', signature: 'MEUCIQD' },
    }).success).toBe(true)
    expect(schema.safeParse({ challenge: 'nonce' }).success).toBe(false)
    expect(schema.safeParse({ identity: { instanceId: 'nope' } }).success).toBe(false)
    // The optional link proposal rides the hello, and the optional countersignature rides its answer.
    const proof = { publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE', signature: 'MEUCIQD' }
    const consent = { instanceId: initiator.instanceId, publicKey: proof.publicKey, expiresAt: 1, signature: 'MEUC' }
    const proposed = { challenge: 'nonce', identity: initiator, proof, link: { linkId: '0f0e0d0c-0b0a-4908-8706-050403020100', consent } }
    expect(schema.safeParse(proposed).success).toBe(true)
    expect(schema.safeParse({ ...proposed, pairedVia: 'coordinator' }).success).toBe(true)
    expect(schema.safeParse({ ...proposed, link: { linkId: '0f0e0d0c-0b0a-4908-8706-050403020100', consent: { instanceId: initiator.instanceId } } }).success).toBe(false)
    expect(schema.safeParse({ ...proposed, link: 'none' }).success).toBe(false)
    const answer = { instanceId: '0f0e0d0c-0b0a-4908-8706-050403020100', displayName: 'Tower', platform: 'linux', arch: 'x64', version: '1',
      surface: { delegate: true, message: true, list: true, artifacts: true } }
    const countersign = { ...consent, instanceId: answer.instanceId }
    expect(hello.result.schema.safeParse(answer).success).toBe(true)
    expect(hello.result.schema.safeParse({ ...answer, link: countersign }).success).toBe(true)
    expect(hello.result.schema.safeParse({ ...answer, link: { instanceId: answer.instanceId } }).success).toBe(false)

    // Every business request carries the root's permit as one JSON object; a non-object permit never reaches the host.
    const request = { proof: { instanceId: initiator.instanceId, timestamp: 1, nonce: 'n', signature: 's' }, prompt: 'p' }
    const delegate = methods.find(method => method.method === 'delegate')!.parameters[0]!.codec.schema
    expect(delegate.safeParse(request).success).toBe(true)
    expect(delegate.safeParse({ ...request, permit: { permitId: 'p', pathAdmissionIds: [], nested: { ok: true, none: null } } }).success).toBe(true)
    expect(delegate.safeParse({ ...request, permit: 'not-an-object' }).success).toBe(false)
    const subscribe = methods.find(method => method.method === 'subscribe')!.parameters[0]!.codec.schema
    expect(subscribe.safeParse({ proof: request.proof }).success).toBe(true)
    expect(subscribe.safeParse({ ...request, permit: { leaseId: 'l' } }).success).toBe(true)
    expect(subscribe.safeParse({ ...request, permit: [] }).success).toBe(false)

    // The owner's revocation answers the closed record: a revoked status beside a closed link with both consents.
    const revoke = methods.find(method => method.method === 'revoke')!
    expect(revoke.parameters[0]!.codec.schema.safeParse({ instanceId: initiator.instanceId }).success).toBe(true)
    const record = { instanceId: initiator.instanceId, displayName: 'Laptop', platform: 'darwin', arch: 'arm64', version: '1.0.0-rc.3',
      surface: { delegate: true, message: true, list: true, artifacts: true }, pairedVia: 'invitation',
      firstSeenAt: '2026-11-18T08:00:00.000Z', lastSeenAt: '2026-11-18T08:00:00.000Z' }
    const link = { linkId: '0f0e0d0c-0b0a-4908-8706-050403020100', left: initiator.instanceId, right: answer.instanceId,
      consents: [consent, countersign], openedAt: '2026-11-18T08:00:00.000Z', state: 'closed', closedAt: '2026-11-19T08:00:00.000Z',
      closedBy: answer.instanceId }
    expect(revoke.result.schema.safeParse({ ...record, status: 'revoked', link }).success).toBe(true)
    expect(revoke.result.schema.safeParse({ ...record, status: 'revoked', link: { ...link, closedBy: undefined } }).success).toBe(true)
    expect(revoke.result.schema.safeParse({ ...record, status: 'revoked', link: { ...link, consents: [consent] } }).success).toBe(false)
    expect(revoke.result.schema.safeParse({ ...record, status: 'revoked', link: { ...link, state: 'half' } }).success).toBe(false)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
