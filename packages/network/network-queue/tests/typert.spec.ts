/** Strict Remote contract generation for the networkQueue namespace. */

import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FaceModelEmitter, WorkspaceAnalyzer } from '@deepseek-ai/dsh-typert-generator'
import { expect, it } from 'vitest'

/** One executable schema: whether it accepts a value, and what it makes of it. */
interface Schema {
  safeParse(value: unknown): { readonly success: true; readonly data: unknown } | { readonly success: false }
}

/** One generated descriptor: its implementation, its capability, and the executable schemas of its parameters and result. */
interface Descriptor {
  readonly method: string
  readonly implementation?: string
  readonly requiredCapability: string
  readonly parameters: readonly { readonly codec: { readonly schema: Schema } }[]
  readonly result: { readonly schema: Schema }
}

const ROOT = '3f2a8f9e-1111-4222-8333-444455556666'
const NODE = '0f0e0d0c-0b0a-4908-8706-050403020100'
const NETWORK = '1f1e1d1c-1b1a-4918-8717-060504030201'
const NOW = 1_800_000_000_000

/** The root's permit as the authority issues it on the wire: branded ids as plain strings. */
const permit = {
  permitId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  actorId: NODE,
  audience: NETWORK,
  executorId: ROOT,
  action: 'queue.read',
  resourceDigest: 'xHbFJ3_J4cidzeOnWY1JlNMk6PqzsGQvIOAkwnRieQA',
  pathAdmissionIds: [ROOT],
  revision: 7,
  expiresAt: NOW + 5000,
  signature: 'MEUCIQDxyz',
}

/** What one schema makes of a wire value; throws naming the value when the boundary refuses it. */
function accepted(schema: Schema, value: unknown): unknown {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new Error(`the boundary refused ${JSON.stringify(value)}`)
  return parsed.data
}

it('generates one executable strict Remote schema for the networkQueue namespace that every wire value it carries passes', { timeout: 60_000 }, async () => {
  const root = resolve(import.meta.dirname, '../../../..')
  const temp = await mkdtemp(join(tmpdir(), 'network-queue-typert-'))
  try {
    const config = join(temp, 'host.json')
    await writeFile(config, JSON.stringify({
      extends: join(root, 'tsconfig.base.json'), files: [], include: [],
      references: [
        'packages/network/network-queue',
        'packages/network/network-authority',
        'packages/network/network-governance',
        'packages/queue/queue',
        'packages/storage/storage-domain',
        'packages/typert/protocol',
        'packages/util/brand',
        'packages/runtime-diagnostics/invariants',
      ].map(path => ({ path: join(root, path, 'tsconfig.json') })),
    }))
    const workspace = new WorkspaceAnalyzer({
      root, hostConfig: config, faces: ['host'], packages: ['@deepseek-ai/dsh-network-queue'], checkDiagnostics: false,
    }).analyze()
    const face = workspace.faces[0]
    if (face === undefined) throw new Error('the host face is missing')
    const artifact = new FaceModelEmitter(face).emit('@deepseek-ai/dsh-network-queue')
    expect(artifact.remote, JSON.stringify(face.packages.map(pkg => ({ name: pkg.name, invocations: pkg.invocations })))).toBeDefined()
    // The emitted module imports `zod` bare; point it at the generator's copy by file URL instead of a node_modules
    // link, which Windows junction resolution does not honour from a temp directory.
    const zodDir = dirname(createRequire(join(root, 'packages/typert/generator/package.json')).resolve('zod/package.json'))
    const source = artifact.remote!.js.replace(/from 'zod'/g, `from '${pathToFileURL(join(zodDir, 'index.js')).href}'`)
    const module = join(temp, 'network-queue.mjs')
    await writeFile(module, source)
    const { TYPERT_REMOTE } = await import(/* @vite-ignore */ pathToFileURL(module).href) as {
      TYPERT_REMOTE: { descriptors: readonly Descriptor[] }
    }
    const methods = TYPERT_REMOTE.descriptors
    // The wire name is the implementation's own unless the Remote exports another; every Remote sits behind the network capability.
    const implementationOf = (descriptor: Descriptor): string => descriptor.implementation ?? descriptor.method
    expect(methods.map(implementationOf)).toEqual(['ackOverLink', 'auditOverLink', 'deliver', 'publishOverLink', 'pullOverLink', 'subscribeOverLink', 'unsubscribeOverLink'])
    expect(methods.every(method => method.requiredCapability === 'harniverse.network')).toBe(true)
    const descriptorOf = (implementation: string): Descriptor => {
      const descriptor = methods.find(candidate => implementationOf(candidate) === implementation)
      if (descriptor === undefined) throw new Error(`networkQueue has no Remote implemented by ${implementation}`)
      return descriptor
    }
    const parameterOf = (implementation: string): Schema => {
      const schema = descriptorOf(implementation).parameters[0]?.codec.schema
      if (schema === undefined) throw new Error(`the Remote ${implementation} implements has no parameter codec`)
      return schema
    }
    const resultOf = (implementation: string): Schema => descriptorOf(implementation).result.schema

    // Every parameter object crosses as it is written: the permit the root issued, branded ids and all.
    const queueRef = { networkId: NETWORK, brokerId: ROOT, queueId: 'orders' }
    const envelope = { queueRef, messageId: 'm1', sender: NODE, target: 'subscribers', body: 'once only', deliverUntil: NOW + 86_400_000 }
    const paths = { sender: [ROOT], recipient: [ROOT, NODE] }
    const parameters = {
      publishOverLink: { token: permit, envelope },
      deliver: { token: permit, envelope, offset: 3, paths },
      pullOverLink: { token: permit, queueRef, after: 0 },
      ackOverLink: { token: permit, queueRef, through: 4 },
      subscribeOverLink: { token: permit, queueRef },
      unsubscribeOverLink: { token: permit, queueRef },
      auditOverLink: { token: permit, queueRef, fromOffset: 0, toOffset: 3, reason: 'reconcile' },
    }
    for (const [implementation, value] of Object.entries(parameters)) expect(accepted(parameterOf(implementation), value)).toEqual(value)
    // The broker's own sender needs no permit, and an instance named as the target is one object, not the broadcast string.
    expect(accepted(parameterOf('publishOverLink'), { envelope })).toEqual({ envelope })
    const aimed = { ...envelope, target: { kind: 'instance', id: NODE } }
    expect(accepted(parameterOf('publishOverLink'), { token: permit, envelope: aimed })).toEqual({ token: permit, envelope: aimed })

    // A key the permit does not name never reaches the broker: the boundary drops it rather than refusing the call,
    // while a token that is no permit at all is refused before the authority judges it.
    const pull = parameters.pullOverLink
    expect(accepted(parameterOf('pullOverLink'), { ...pull, token: { ...permit, stray: 'x' } })).toEqual(pull)
    expect(parameterOf('pullOverLink').safeParse({ ...pull, token: 'not-a-permit' }).success).toBe(false)
    expect(parameterOf('pullOverLink').safeParse({ ...pull, token: { permitId: permit.permitId } }).success).toBe(false)

    // The answers ride back under the same contract.
    const audit = { caller: NODE, reason: 'reconcile', at: NOW, fromOffset: 0, toOffset: 2, count: 3 }
    const entry = { offset: 0, sender: NODE, messageId: 'm1', target: 'subscribers', body: 'once only', acceptedAt: NOW, deliverUntil: NOW + 86_400_000 }
    expect(accepted(resultOf('auditOverLink'), { entries: [entry], audit })).toEqual({ entries: [entry], audit })
    const page = { entries: [{ envelope, offset: 3, paths }], through: 4 }
    expect(accepted(resultOf('pullOverLink'), page)).toEqual(page)
    expect(resultOf('deliver').safeParse({ state: 'pending' }).success).toBe(true)
    expect(resultOf('deliver').safeParse({ state: 'skipped', skipReason: 'expired' }).success).toBe(true)
    expect(resultOf('deliver').safeParse({ state: 'skipped' }).success).toBe(false)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
