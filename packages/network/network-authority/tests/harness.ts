/** Shared fixtures of the authority suites: a real Loader composition over JSON storage, signed envelopes, and read proofs. */
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as Gateway from '@deepseek-ai/dsh-api-gateway'
import * as AuthenticationLocal from '@deepseek-ai/dsh-authentication-local'
import {
  createAuthenticationClientGrant,
  listAuthenticationGrants,
} from '@deepseek-ai/dsh-authentication-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import {
  commandDigest,
  commandMessage,
  readRequestMessage,
  reservationMessage,
  resourceDigestOf,
  signMessage,
  type AuthorizationInput,
  type BirthOperation,
  type CanonicalValue,
  type ChangePage,
  type HostAccountId,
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
  type SignedDecision,
  type TopologyView,
} from '@deepseek-ai/dsh-network-governance'
import { writeInstanceIdentity } from '@deepseek-ai/dsh-peer-protocol'
import * as Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Typert from '@deepseek-ai/dsh-typert-registry'
import type { AuthorityStatus, NetworkRefusal, NodeBinding } from '../src/types.ts'
import * as Authority from '../src/index.ts'
import { ensureIdentityKey } from '../src/keys.ts'
import { BIRTH_ACCOUNT, admissionHost, birth, identity, type BirthInit, type Identity } from '../../network-governance/tests/harness.ts'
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
  /** The origin this root serves on; absent where no web server is mounted. */
  readonly origin?: string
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
  /**
   * Mount the serving stack beside the authority: the public-key Grant provider, the web server, the Typert registry,
   * the gateway, and the connection, in `authenticated` mode unless `bypass` is named.
   */
  readonly serving?: 'authenticated' | 'bypass'
  /** Configuration of the connection row of the serving stack, such as the authorities its trust fence admits. */
  readonly connection?: Record<string, unknown>
  /** Further YAML rows appended after the authority row and the modules they import. */
  readonly extra?: { readonly rows: readonly string[]; readonly modules: Record<string, unknown> }
}

/** The modules of the serving stack, by the row names that import them. */
const SERVING_MODULES: Record<string, unknown> = {
  authentication: AuthenticationLocal, webserver: WebServer, typert: Typert, gateway: Gateway, connection: Connection,
}

/** One YAML flow-style mapping. */
function flow(value: Record<string, unknown>): string {
  return `{ ${Object.entries(value).map(([key, member]) => `${key}: ${JSON.stringify(member)}`).join(', ')} }`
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
    ...(options.serving === undefined ? [] : [
      `- { id: authentication, name: authentication, config: ${flow({ dshHome: home, watch: false, ...(options.serving === 'bypass' ? { mode: 'bypass' } : {}) })} }`,
      '- { id: webserver, name: webserver, inject: [authentication], config: { host: 127.0.0.1, port: 0 } }',
      '- { id: typert, name: typert }',
      '- { id: gateway, name: gateway }',
      `- { id: connection, name: connection${options.connection === undefined ? '' : `, config: ${flow(options.connection)}`} }`,
    ]),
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
    ...(options.serving === undefined ? {} : SERVING_MODULES),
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
  return await registered(home, ctx)
}

/** The rig of one booted home: register its root; the origin it serves on is read from its web server. */
export async function registered(home: string, ctx: Context): Promise<Rig> {
  const status = await register(home, ctx)
  if (status.rootId === undefined || status.networkId === undefined) throw new Error('registering the root left no network')
  const key = await ensureIdentityKey(home)
  const root: Identity = {
    nodeId: status.rootId,
    publicKey: key.publicKey,
    privateKeyPem: readFileSync(join(home, 'peers', 'identity.pem'), 'utf8'),
  }
  const webServer = ctx.get('webServer')
  return {
    ctx,
    home,
    root,
    networkId: status.networkId,
    status: async () => await ctx.networkAuthority.status(),
    ...(webServer === undefined ? {} : { origin: `http://127.0.0.1:${String(webServer.port)}` }),
  }
}

/**
 * Boot a fresh home whose root mints control Grants: the real public-key Grant provider behind the web server.
 * In `authenticated` mode an owner Grant stands beside the root, as the local provider requires before it approves another.
 * @param options - the composition; `serving` defaults to `authenticated`.
 * @returns the running rig, its origin included.
 */
export async function granting(options: BootOptions = {}): Promise<Rig> {
  const home = await temporary()
  const serving = options.serving ?? 'authenticated'
  const ctx = await boot(home, { ...options, serving, authority: { hostAccountId: 'uid:1000', ...options.authority } })
  if (serving === 'authenticated') {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    await createAuthenticationClientGrant({
      name: 'owner', publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      capabilities: ['harniverse.authorize'],
    }, { dshHome: home })
  }
  return await registered(home, ctx)
}

/** The Grants the root's provider holds. */
export async function grantsOf(home: string): Promise<Awaited<ReturnType<typeof listAuthenticationGrants>>> {
  return [...await listAuthenticationGrants({ dshHome: home })]
}

/** Create one child through a committed birth; the decision that admitted it is the child's enrollment credential. */
export async function admit(
  rig: Rig, parent: Identity = rig.root, init: BirthInit = {},
): Promise<{ child: Identity; decision: SignedDecision }> {
  const child = identity()
  const status = await rig.status()
  const answer = accepted(await rig.ctx.networkAuthority.apply({
    envelope: envelope(rig.networkId, status.revision, parent, birth(parent.nodeId, child, init)),
  }))
  const decision = rig.ctx.networkAuthority.recordAt(answer.receipt.revision)
  if (decision === undefined) throw new Error('the birth left no record')
  return { child, decision }
}

/** A fresh home carrying `who`'s registered identity and key: what a birth or a join leaves in a managed home. */
export async function nodeHome(who: Identity): Promise<string> {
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
  return home
}

/**
 * The binding of one admitted child to a control channel.
 * @param rig - the network's root.
 * @param who - the admitted child.
 * @param decision - the decision that admitted it: its enrollment credential.
 * @param control - the origin it reaches the root on, and the Grant the root already minted when one was handed directly.
 * @returns the binding.
 */
export function controlBinding(
  rig: Rig, _who: Identity, decision: SignedDecision, control: { readonly controlOrigin: string; readonly grantId?: string },
): NodeBinding {
  return {
    networkId: rig.networkId,
    rootId: rig.root.nodeId,
    rootKey: rig.root.publicKey,
    hostAccountId: brandString<HostAccountId>('uid:2000'),
    controlOrigin: control.controlOrigin,
    admission: decision,
    ...(control.grantId === undefined ? {} : { grantId: control.grantId }),
  }
}

/** Commit one operation at the root and return the record it committed. */
export async function commit(rig: Rig, operation: NetworkOperation, actor: Identity = rig.root): Promise<SignedDecision> {
  const revision = (await rig.status()).revision
  const answer = accepted(await rig.ctx.networkAuthority.apply({ envelope: envelope(rig.networkId, revision, actor, operation) }))
  const record = rig.ctx.networkAuthority.recordAt(answer.receipt.revision)
  if (record === undefined) throw new Error('the commit left no record')
  return record
}

/** The stored tables of one home, as the JSON backend wrote them. */
export async function storedTables(home: string): Promise<Record<string, Record<string, { [key: string]: unknown }>>> {
  const document = JSON.parse(await readFile(join(home, 'storages', 'network_authority.json'), 'utf8')) as {
    tables: Record<string, Record<string, { [key: string]: unknown }>>
  }
  return document.tables
}

/** The stored record of one home, as the JSON backend wrote it. */
export async function storedGlobal(home: string): Promise<Record<string, unknown>> {
  const document = JSON.parse(await readFile(join(home, 'storages', 'network_authority.json'), 'utf8')) as { global: Record<string, unknown> }
  return document.global
}

/** The body of one wire answer as the connection bridge writes it. */
export interface WireBody {
  readonly type?: string
  readonly rpcId?: string
  readonly result?: {
    readonly ok?: boolean
    readonly value?: unknown
    readonly error?: { readonly code?: string; readonly message?: string; readonly details?: { readonly reason?: string } }
  }
}

/** One Connection RPC over HTTP as a caller sends it, with an optional bearer token. */
export async function rpc(
  origin: string, token: string | undefined, method: string, input: unknown,
): Promise<{ status: number; body: WireBody; text: string }> {
  const authorization = token === undefined ? {} : { authorization: `Bearer ${token}` }
  const response = await fetch(`${origin}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authorization },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: { input } } }),
  })
  const text = await response.text()
  let body: WireBody = {}
  try {
    body = JSON.parse(text) as WireBody
  } catch {
    // A refused request answers with a plain word, not a result envelope.
  }
  return { status: response.status, body, text }
}

/** One data request `actor` may run under a rule on its own node. */
export function rest(actor: Identity, path = '/orders/1'): AuthorizationInput {
  return {
    actorId: actor.nodeId,
    action: 'rest.call',
    targets: [{ kind: 'node', id: actor.nodeId }],
    resource: { origin: 'https://orders.example', method: 'GET', path },
    approvals: [],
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
