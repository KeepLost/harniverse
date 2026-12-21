/** Strict Remote contract generation for the networkTransfer namespace. */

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

const ID = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-8888-4777-8666-555555555555'
const NETWORK = '1f1e1d1c-1b1a-4918-8717-060504030201'
const SHA = 'xHbFJ3_J4cidzeOnWY1JlNMk6PqzsGQvIOAkwnRieQA'
const KEY = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE'
const NOW = 1_800_000_000_000

/** The root's permit as the authority issues it on the wire: branded ids as plain strings. */
const permit = {
  permitId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  actorId: OTHER,
  audience: NETWORK,
  executorId: ID,
  action: 'file.export',
  resourceDigest: SHA,
  pathAdmissionIds: [ID],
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

it('generates one executable strict Remote schema for the networkTransfer namespace that every wire value it carries passes', { timeout: 60_000 }, async () => {
  const root = resolve(import.meta.dirname, '../../../..')
  const temp = await mkdtemp(join(tmpdir(), 'network-transfer-typert-'))
  try {
    const config = join(temp, 'host.json')
    await writeFile(config, JSON.stringify({
      extends: join(root, 'tsconfig.base.json'), files: [], include: [],
      references: [
        'packages/network/network-transfer',
        'packages/network/network-authority',
        'packages/network/network-governance',
        'packages/peer/peer-protocol',
        'packages/host/webserver',
        'packages/storage/storage-domain',
        'packages/typert/protocol',
        'packages/util/atomic-write',
        'packages/util/brand',
        'packages/util/home-paths',
        'packages/runtime-diagnostics/invariants',
      ].map(path => ({ path: join(root, path, 'tsconfig.json') })),
    }))
    const workspace = new WorkspaceAnalyzer({
      root, hostConfig: config, faces: ['host'], packages: ['@deepseek-ai/dsh-network-transfer'], checkDiagnostics: false,
    }).analyze()
    const face = workspace.faces[0]
    if (face === undefined) throw new Error('the host face is missing')
    const artifact = new FaceModelEmitter(face).emit('@deepseek-ai/dsh-network-transfer')
    expect(artifact.remote, JSON.stringify(face.packages.map(pkg => ({ name: pkg.name, invocations: pkg.invocations })))).toBeDefined()
    // The emitted module imports `zod` bare; point it at the generator's copy by file URL instead of a node_modules
    // link, which Windows junction resolution does not honour from a temp directory.
    const zodDir = dirname(createRequire(join(root, 'packages/typert/generator/package.json')).resolve('zod/package.json'))
    const source = artifact.remote!.js.replace(/from 'zod'/g, `from '${pathToFileURL(join(zodDir, 'index.js')).href}'`)
    const module = join(temp, 'network-transfer.mjs')
    await writeFile(module, source)
    const { TYPERT_REMOTE } = await import(/* @vite-ignore */ pathToFileURL(module).href) as {
      TYPERT_REMOTE: { descriptors: readonly Descriptor[] }
    }
    const methods = TYPERT_REMOTE.descriptors
    // The wire name is the implementation's own unless the Remote exports another; every Remote sits behind the network capability.
    const implementationOf = (descriptor: Descriptor): string => descriptor.implementation ?? descriptor.method
    expect(methods.map(implementationOf)).toEqual(['authorizeOverLink', 'prepare', 'reserve', 'settle'])
    expect(methods.every(method => method.requiredCapability === 'harniverse.network')).toBe(true)
    const descriptorOf = (implementation: string): Descriptor => {
      const descriptor = methods.find(candidate => implementationOf(candidate) === implementation)
      if (descriptor === undefined) throw new Error(`networkTransfer has no Remote implemented by ${implementation}`)
      return descriptor
    }
    const parameterOf = (implementation: string): Schema => {
      const schema = descriptorOf(implementation).parameters[0]?.codec.schema
      if (schema === undefined) throw new Error(`the Remote ${implementation} implements has no parameter codec`)
      return schema
    }
    const resultOf = (implementation: string): Schema => descriptorOf(implementation).result.schema

    // Every parameter object crosses as it is written: the permit the root issued, the coordinator's signed ticket
    // with its nested object, export reference, and admission paths, and the receipt an end reports.
    const object = { objectId: OTHER, size: 5000, sha256: SHA }
    const exportRef = { collection: 'exports', path: 'dir/file.bin' }
    const ticket = {
      transferId: ID,
      coordinatorId: OTHER,
      coordinatorKey: KEY,
      sourceId: OTHER,
      sourceKey: KEY,
      destId: ID,
      destKey: KEY,
      object,
      chunkBytes: 4096,
      exportRef,
      importCollection: 'incoming',
      name: 'file.bin',
      pathAdmissionIds: { source: [ID], dest: [] },
      revision: 7,
      expiresAt: NOW + 600_000,
      signature: 'c2ln',
    }
    const receipt = { transferId: ID, sourceId: OTHER, destId: ID, state: 'copying', object, size: 5000, sha256: SHA, at: NOW }
    const parameters = {
      prepare: { token: permit, transferId: ID, exportRef },
      reserve: { token: { ...permit, action: 'file.import' }, transferId: ID, object, importCollection: 'incoming', name: 'file.bin' },
      authorizeOverLink: { ticket },
      settle: { ticket, receipt },
    }
    for (const [implementation, value] of Object.entries(parameters)) expect(accepted(parameterOf(implementation), value)).toEqual(value)
    const failed = { ...receipt, state: 'failed', terminal: { reason: 'no-space', at: NOW, detail: 'the staging is full' } }
    expect(accepted(parameterOf('settle'), { ticket, receipt: failed })).toEqual({ ticket, receipt: failed })
    const paused = { ...receipt, state: 'authorized', paused: { reason: 'ticket-expired', at: NOW, detail: 'the ticket has expired' } }
    expect(accepted(parameterOf('settle'), { ticket, receipt: paused })).toEqual({ ticket, receipt: paused })

    // A key the ticket does not name never reaches the end: the boundary drops it rather than refusing the call,
    // while a value that is no ticket, or a receipt outside its states, is refused before the end judges it.
    expect(accepted(parameterOf('authorizeOverLink'), { ticket: { ...ticket, stray: 'x' } })).toEqual({ ticket })
    expect(parameterOf('authorizeOverLink').safeParse({ ticket: 1 }).success).toBe(false)
    expect(parameterOf('authorizeOverLink').safeParse({ ticket: { transferId: ID } }).success).toBe(false)
    expect(parameterOf('settle').safeParse({ ticket, receipt: {} }).success).toBe(false)
    expect(parameterOf('settle').safeParse({ ticket, receipt: { ...receipt, state: 'finished' } }).success).toBe(false)

    // The answers ride back under the same contract: the pinned object, the status of a recorded transfer, and a receipt.
    expect(accepted(resultOf('prepare'), { object, chunkBytes: 4096 })).toEqual({ object, chunkBytes: 4096 })
    const record = {
      transferId: ID, state: 'authorized', coordinatorId: OTHER, sourceId: OTHER, destId: ID, exportRef, importCollection: 'incoming', name: 'file.bin',
      object, chunkBytes: 4096, ticket, createdAt: NOW, updatedAt: NOW,
    }
    expect(accepted(resultOf('authorizeOverLink'), { state: 'authorized', receivedBytes: 0, transfer: record })).toEqual({ state: 'authorized', receivedBytes: 0, transfer: record })
    const ended = { ...record, state: 'failed', receipt: failed }
    const status = { state: 'failed', receivedBytes: 0, transfer: ended, terminal: failed.terminal }
    expect(accepted(resultOf('authorizeOverLink'), status)).toEqual(status)
    expect(resultOf('authorizeOverLink').safeParse({ ...status, state: 'finished' }).success).toBe(false)
    expect(accepted(resultOf('settle'), failed)).toEqual(failed)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
