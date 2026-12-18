/** Shared fixtures of the authority suites: a real Loader composition over JSON storage, signed envelopes, and read proofs. */
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  commandDigest,
  commandMessage,
  readRequestMessage,
  reservationMessage,
  resourceDigestOf,
  signMessage,
  type BirthOperation,
  type CanonicalValue,
  type ChangePage,
  type HostReservation,
  type NetworkCommand,
  type NetworkEnvelope,
  type NetworkId,
  type NetworkNode,
  type NetworkNodeId,
  type NetworkOpId,
  type NetworkOperation,
  type NetworkReadProof,
  type ReservationTicket,
  type TopologyView,
} from '@deepseek-ai/dsh-network-governance'
import * as Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import type { AuthorityStatus, NetworkRefusal } from '../src/types.ts'
import * as Authority from '../src/index.ts'
import { ensureIdentityKey } from '../src/keys.ts'
import { BIRTH_ACCOUNT, admissionHost, type Identity } from '../../network-governance/tests/harness.ts'
import Faulty from './support/faulty-json.ts'

/** A running root: its context, home, signing identity, and the owner's view of it. */
export interface Rig {
  readonly ctx: Context
  readonly home: string
  readonly root: Identity
  /** The owner's current view of the authority. */
  status(): Promise<AuthorityStatus>
  /** The network id the root registered. */
  readonly networkId: NetworkId
}

const homes: string[] = []
const contexts: Context[] = []

/** Create one temporary Harness home. */
export async function temporary(prefix = 'network-authority-'): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix))
  homes.push(home)
  return home
}

/** Options of one composition boot. */
export interface BootOptions {
  /** Configuration of the authority row. */
  readonly authority?: Record<string, unknown>
  /** Mount the truncating backend instead of the plain JSON one. */
  readonly faulty?: boolean
  /** Services bound before any row mounts. */
  readonly bind?: (ctx: Context) => void
  /** Mount the authority row without any configuration, as a home resolves it through `$DSH_HOME` alone. */
  readonly unconfigured?: boolean
  /** Further YAML rows appended after the authority row and the modules they import. */
  readonly extra?: { readonly rows: readonly string[]; readonly modules: Record<string, unknown> }
}

/** Boot storage, the domain facility, and the authority over one home through the real Loader. */
export async function boot(home: string, options: BootOptions = {}): Promise<Context> {
  const config = join(home, 'cordis.yml')
  await writeFile(config, [
    "- name: '@deepseek-ai/dsh-storage'",
    `- name: ${JSON.stringify(options.faulty === true ? 'faulty-json' : '@deepseek-ai/dsh-storage-json')}`,
    '  config:',
    `    root: ${JSON.stringify(join(home, 'storages'))}`,
    "- name: '@deepseek-ai/dsh-storage-domain'",
    '  config:',
    `    backend: ${options.faulty === true ? 'faulty' : 'json'}`,
    "- name: '@deepseek-ai/dsh-network-authority'",
    ...(options.unconfigured === true ? [] : ['  config:']),
    ...options.unconfigured === true ? [] : Object.entries({ dshHome: home, ...options.authority }).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`),
    ...(options.extra?.rows ?? []),
  ].join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(home).href + '/'
  options.bind?.(ctx)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules: Record<string, unknown> = {
    '@deepseek-ai/dsh-storage': Storage,
    '@deepseek-ai/dsh-storage-json': StorageJson,
    '@deepseek-ai/dsh-storage-domain': StorageDomain,
    '@deepseek-ai/dsh-network-authority': Authority,
    'faulty-json': Faulty,
    ...options.extra?.modules,
  }
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      const module = modules[specifier]
      if (module === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
      return module
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(config).href } })
  await ctx.loader.await()
  for (const row of ctx.loader.entries()) {
    if (!row.disabled && row.fiber !== undefined && row.fiber.state === FiberState.FAILED) await row.fiber.await()
  }
  if (ctx.get('networkAuthority') === undefined) throw new Error('the authority row did not mount')
  return ctx
}

/** Dispose every booted context and remove every temporary home. */
export async function cleanup(): Promise<void> {
  while (contexts.length) await contexts.pop()?.fiber.dispose()
  while (homes.length) await rm(homes.pop() as string, { recursive: true, force: true })
}

/** The root key of every network the harness created, which each reservation names. */
const rootKeys = new Map<NetworkId, { readonly nodeId: NetworkNodeId; readonly publicKey: string }>()

/** Register the root of one home with the harness host bound to the default birth account, so its births reserve against it. */
export async function register(home: string, ctx: Context): Promise<AuthorityStatus> {
  const status = await ctx.networkAuthority.create({ hosts: [{ hostAccountId: BIRTH_ACCOUNT, hostKey: admissionHost().publicKey }] })
  if (status.rootId === undefined || status.networkId === undefined) throw new Error('registering the root left no network')
  rootKeys.set(status.networkId, { nodeId: status.rootId, publicKey: (await ensureIdentityKey(home)).publicKey })
  return status
}

/** Note the root key of a network its test created another way, so births in it can still reserve. */
export function rememberRoot(networkId: NetworkId, nodeId: NetworkNodeId, publicKey: string): void {
  rootKeys.set(networkId, { nodeId, publicKey })
}

/** Boot a fresh home, register its root, and return the running rig. */
export async function rooted(options: BootOptions = {}): Promise<Rig> {
  const home = await temporary()
  const ctx = await boot(home, { ...options, authority: { hostAccountId: 'uid:1000', ...options.authority } })
  const status = await register(home, ctx)
  if (status.rootId === undefined || status.networkId === undefined) throw new Error('registering the root left no network')
  const key = await ensureIdentityKey(home)
  const root: Identity = {
    nodeId: status.rootId,
    publicKey: key.publicKey,
    privateKeyPem: readFileSync(join(home, 'peers', 'identity.pem'), 'utf8'),
  }
  return {
    ctx,
    home,
    root,
    networkId: status.networkId,
    status: async () => await ctx.networkAuthority.status(),
  }
}

/** Unwrap an accepted Remote answer; throws naming a typed refusal. */
export function accepted<T extends object>(answer: T | NetworkRefusal): T {
  if ('ok' in answer && ! answer.ok) throw new Error(`the authority refused: ${answer.rejection.reason} (${answer.rejection.detail})`)
  return answer as T
}

/** The typed refusal of a Remote answer; throws when it was accepted. */
export function refused(answer: object | undefined): NetworkRefusal['rejection'] {
  if (answer === undefined || !('ok' in answer) ||  (answer as NetworkRefusal).ok) throw new Error('expected the authority to refuse')
  return (answer as NetworkRefusal).rejection
}

/** Author and sign one command against a revision the author read. */
export function envelope(
  networkId: NetworkId, revision: number, actor: Identity, operation: NetworkOperation,
  init: { opId?: NetworkOpId; expectedRevision?: number } = {},
): NetworkEnvelope {
  const command: NetworkCommand = {
    v: 1,
    networkId,
    opId: init.opId ?? newOperationId(),
    expectedRevision: init.expectedRevision ?? revision,
    actorId: actor.nodeId,
    audience: networkId,
    initiation: { entry: 'caller' },
    operation,
  }
  const proof = { signature: signMessage(actor.privateKeyPem, commandMessage(command)) }
  // A birth carries the harness host's reservation of its account, exactly as the service signs it.
  return operation.type === 'child.create' ? { command, proof, reservation: reserved(command, operation, actor.publicKey) } : { command, proof }
}

/** The harness host's reservation of the account one birth names. */
function reserved(command: NetworkCommand, op: BirthOperation, parentKey: string): ReservationTicket {
  const root = rootKeys.get(command.networkId)
  if (root === undefined) throw new Error('this network was not created by the harness')
  const reservation: HostReservation = {
    reservationId: newOperationId(),
    networkId: command.networkId,
    opId: command.opId,
    actorId: command.actorId,
    parentKey,
    rootId: root.nodeId,
    rootKey: root.publicKey,
    commandDigest: commandDigest(command),
    childId: op.child,
    childKey: op.childKey,
    hostAccountId: op.hostAccountId,
    canonicalHome: '/srv/agents/managed',
    runningSetDigest: 'AAAA',
    hostGeneration: 'boot-1',
    expiresAt: Date.now() + 3_600_000,
  }
  return { reservation, signature: signMessage(admissionHost().privateKeyPem, reservationMessage(reservation)) }
}

let operationCounter = 0

/** An operation id that is unique inside one test process. */
function newOperationId(): NetworkOpId {
  operationCounter += 1
  return brandString<NetworkOpId>(`00000000-0000-4000-8000-${String(operationCounter).padStart(12, '0')}`)
}


/** Sign one read request for a registered viewer against the wall clock. */
export function proofOf(viewer: Identity, method: string, params: CanonicalValue, timestamp = Date.now()): NetworkReadProof {
  const nonce = newOperationId()
  const message = readRequestMessage(viewer.nodeId, method, params, timestamp, nonce)
  return { viewerId: viewer.nodeId, timestamp, nonce, signature: signMessage(viewer.privateKeyPem, message) }
}

/** The whole committed tree as the root may read it. */
export async function treeOf(rig: Rig, ctx: Context = rig.ctx): Promise<TopologyView & { nodes: NetworkNode[] }> {
  const params = {}
  const answer = await ctx.networkAuthority.topology({ proof: proofOf(rig.root, 'network/topology', params) })
  return accepted(answer) as TopologyView & { nodes: NetworkNode[] }
}

/** One page of the history as the given viewer may read it. */
export async function pageOf(
  rig: Rig, viewer: Identity, afterRevision = 0, limit = 256, ctx: Context = rig.ctx,
): Promise<ChangePage> {
  const params = { afterRevision, limit }
  const answer = await ctx.networkAuthority.changes({ proof: proofOf(viewer, 'network/changes', params), afterRevision, limit })
  return accepted(answer)
}

/** Digest of one canonical resource description. */
export function digestOf(resource: CanonicalValue): string {
  return resourceDigestOf(resource)
}
