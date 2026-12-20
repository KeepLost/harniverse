/**
 * Shared fixtures of the network queue suites: real Loader compositions over JSON storage, the root's queue rule,
 * rigs of several instances that reach one another over loopback through the authority's real link, and durable reads.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as AuthenticationLocal from '@deepseek-ai/dsh-authentication-local'
import { createAuthenticationClientGrant } from '@deepseek-ai/dsh-authentication-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as Gateway from '@deepseek-ai/dsh-api-gateway'
import * as Authority from '@deepseek-ai/dsh-network-authority'
import type { AuthorityStatus } from '@deepseek-ai/dsh-network-authority'
import {
  type HostAccountId, type NetworkAction, type NetworkId, type NetworkNodeId, type NetworkRuleId, type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import { ensureIdentityKey } from '../../network-authority/src/keys.ts'
import { identity, type Identity } from '../../network-governance/tests/harness.ts'
import { register as registerAuthority } from '../../network-authority/tests/harness.ts'
import { writeInstanceIdentity } from '../../../peer/peer-protocol/src/instance.ts'
import * as Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Typert from '@deepseek-ai/dsh-typert-registry'
import * as Queue from '../src/index.ts'
import { Carrier, stopStands } from './support/loopback.ts'

/** Every action the queue asks the root for. */
export const QUEUE_ACTIONS: readonly NetworkAction[] = ['queue.create', 'queue.publish', 'queue.read', 'queue.subscribe', 'queue.audit']

/** The harness clock of every suite: a fixed instant far from any real deadline. */
export const NOW = 1_800_000_000_000

/** The account a node home runs under. */
const NODE_ACCOUNT = 'uid:2000'

/** A booted home registered as a root: its context, the home, and the network its root registered. */
export interface Rig {
  readonly ctx: Context
  readonly home: string
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
  /** The owner's current view of the authority. */
  status(): Promise<AuthorityStatus>
  /** The origin this root serves on; absent where no web server is mounted. */
  readonly origin?: string
  /** The root's signing identity. */
  readonly root: Identity
}

/** One booted node of a rig: its home, its identity, and the carrier its registered address reaches it through. */
export interface NodeRig {
  readonly ctx: Context
  readonly home: string
  readonly who: Identity
  readonly carrier: Carrier
}

/** Options of one composition boot. */
export interface BootOptions {
  /** Configuration of the queue row. */
  readonly queue?: Record<string, unknown>
  /** Configuration of the authority row. */
  readonly authority?: Record<string, unknown>
  /** Mount the serving stack beside the authority and the queue, in `authenticated` mode unless `bypass` is named. */
  readonly serving?: 'authenticated' | 'bypass'
  /** Port the web server listens on; zero, the default, requests an OS-assigned port. */
  readonly webPort?: number
  /** Mount the queue over no authority row: a unit test then scripts the authority itself. */
  readonly alone?: boolean
  /** Register the harness host at a root `rooted` boots, so births can reserve; absent registers no host. */
  readonly births?: boolean
  /** Services provided before any row mounts. */
  readonly bind?: (ctx: Context) => void
  /** Further YAML rows appended after the queue row and the modules they import. */
  readonly extra?: { readonly rows: readonly string[]; readonly modules: Record<string, unknown> }
}

/** The modules of the serving stack, by the row names that import them. */
const SERVING_MODULES: Record<string, unknown> = {
  authentication: AuthenticationLocal, webserver: WebServer, typert: Typert, gateway: Gateway, connection: Connection,
}

/** The enrollment requests one peer address may make inside a window; the default of five would ration a rig. */
const ENROLLMENT_REQUESTS = 1_000_000

const contexts: Context[] = []
const homes: string[] = []

/** Create one temporary Harness home. */
export async function temporary(prefix = 'network-queue-'): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix))
  homes.push(home)
  return home
}

/** Dispose every booted context, stop every loopback stand, and remove every temporary home. */
export async function cleanup(): Promise<void> {
  while (contexts.length) await contexts.pop()?.fiber.dispose()
  await stopStands()
  while (homes.length) await rm(homes.pop() as string, { recursive: true, force: true })
}

/** One YAML flow-style mapping. */
function flow(value: Record<string, unknown>): string {
  return `{ ${Object.entries(value).map(([key, member]) => `${key}: ${JSON.stringify(member)}`).join(', ')} }`
}

/** Boot storage, the domain facility, the authority, the queue, and the serving stack asked for over one home through the real Loader. */
export async function boot(home: string, options: BootOptions = {}): Promise<Context> {
  const config = join(home, 'cordis.yml')
  const modules: Record<string, unknown> = {
    '@deepseek-ai/dsh-storage': Storage,
    '@deepseek-ai/dsh-storage-json': StorageJson,
    '@deepseek-ai/dsh-storage-domain': StorageDomain,
    '@deepseek-ai/dsh-network-authority': Authority,
    '@deepseek-ai/dsh-network-queue': Queue,
    ...(options.serving === undefined ? {} : SERVING_MODULES),
    ...options.extra?.modules,
  }
  const authentication = { dshHome: home, watch: false, enrollmentRequestLimit: ENROLLMENT_REQUESTS, ...(options.serving === 'bypass' ? { mode: 'bypass' } : {}) }
  await writeFile(config, [
    "- name: '@deepseek-ai/dsh-storage'",
    "- name: '@deepseek-ai/dsh-storage-json'",
    '  config:',
    `    root: ${JSON.stringify(join(home, 'storages'))}`,
    "- name: '@deepseek-ai/dsh-storage-domain'",
    '  config:',
    '    backend: json',
    ...(options.alone === true ? [] : [
      "- name: '@deepseek-ai/dsh-network-authority'",
      '  config:',
      ...Object.entries({ dshHome: home, hostAccountId: 'uid:1000', ...options.authority }).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`),
    ]),
    "- name: '@deepseek-ai/dsh-network-queue'",
    '  config:',
    ...Object.entries({ deliverIntervalMs: 0, ...options.queue }).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`),
    ...(options.serving === undefined ? [] : [
      `- { id: authentication, name: authentication, config: ${flow(authentication)} }`,
      `- { id: webserver, name: webserver, inject: [authentication], config: { host: 127.0.0.1, port: ${String(options.webPort ?? 0)} } }`,
      '- { id: typert, name: typert }',
      '- { id: gateway, name: gateway }',
      '- { id: connection, name: connection }',
    ]),
    ...(options.extra?.rows ?? []),
  ].join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(home).href + '/'
  options.bind?.(ctx)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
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
  if (options.alone !== true && ctx.get('networkAuthority') === undefined) throw new Error('the authority row did not mount')
  if (ctx.get('networkQueue') === undefined) throw new Error('the queue row did not mount')
  return ctx
}

// ---- Rigs ----

/** One child the root admitted: its identity and the decision that admitted it. */
export interface Admitted {
  readonly child: Identity
  readonly decision: SignedDecision
}

/** Issue one rule the root delegates to `holder` over the given actions on itself. */
export async function grantRule(
  ctx: Context, holder: NetworkNodeId, actions: readonly NetworkAction[] = QUEUE_ACTIONS,
): Promise<NetworkRuleId> {
  const ruleId = brandString<NetworkRuleId>(randomUUID())
  const answer = await ctx.networkAuthority.command({
    type: 'rule.delegate',
    basis: 'root',
    rule: {
      ruleId,
      holder,
      effect: 'allow',
      scope: { actions: [...actions], targets: [{ kind: 'node', id: holder }] },
      mode: 'delegated',
      limits: {},
      validUntil: NOW + 10 * 365 * 86_400_000,
      redelegable: false,
    },
  })
  if (!answer.ok) throw new Error(`the rule did not commit: ${answer.rejection.reason} ${answer.rejection.detail}`)
  return ruleId
}

/** The rig of one booted home once its root is registered. */
export async function registered(home: string, ctx: Context): Promise<Rig> {
  const status = await ctx.networkAuthority.status()
  const key = await ensureIdentityKey(home)
  const webServer = ctx.get('webServer')
  return {
    ctx,
    home,
    networkId: status.networkId as NetworkId,
    rootId: status.rootId as NetworkNodeId,
    status: async () => await ctx.networkAuthority.status(),
    root: { nodeId: status.rootId as NetworkNodeId, publicKey: key.publicKey, privateKeyPem: readFileSync(join(home, 'peers', 'identity.pem'), 'utf8') },
    ...(webServer === undefined ? {} : { origin: `http://127.0.0.1:${String(webServer.port)}` }),
  }
}

/**
 * Boot a fresh home, register its root (with the harness host when births must reserve), and grant the root every
 * queue action on itself: the owner's standing act that lets the default broker work.
 */
export async function rooted(options: BootOptions = {}): Promise<Rig> {
  const home = await temporary()
  const ctx = await boot(home, options)
  const status = options.births === true ? await registerAuthority(home, ctx) : await ctx.networkAuthority.create({ hosts: [] })
  if (status.rootId === undefined || status.networkId === undefined) throw new Error('registering the root left no network')
  await grantRule(ctx, status.rootId)
  return await registered(home, ctx)
}

/**
 * Boot a fresh serving home whose root mints control and business Grants: the serving stack behind the web server,
 * an owner Grant beside the root, and the harness host so births reserve.
 */
export async function granting(options: BootOptions = {}): Promise<Rig> {
  const home = await temporary()
  const serving = options.serving ?? 'authenticated'
  const ctx = await boot(home, { ...options, serving })
  if (serving === 'authenticated') {
    const { publicKey } = identity()
    await createAuthenticationClientGrant({ name: 'owner', publicKey, capabilities: ['harniverse.authorize'] }, { dshHome: home })
  }
  const status = await registerAuthority(home, ctx)
  await grantRule(ctx, status.rootId as NetworkNodeId)
  return await registered(home, ctx)
}

/** A serving root that knows its own origin before it boots, as a node binding its control channel to it needs. */
export async function serving(options: BootOptions = {}): Promise<Rig> {
  const port = await unusedPort()
  return await granting({
    ...options, webPort: port, authority: { controlOrigin: `http://127.0.0.1:${String(port)}`, ...options.authority },
  })
}

/** A port nothing listens on: the address of an instance that cannot be reached. */
export async function unusedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as { port: number }
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  return port
}

/**
 * Make `address` the one registered address that reaches `member` of the rig, the root registering it on the node's
 * behalf and releasing the address the member held before.
 * @param rig - the network's root.
 * @param member - the node the address reaches.
 * @param address - the origin to register.
 */
export async function addressOf(rig: Rig, member: NetworkNodeId, address: string): Promise<void> {
  const authority = rig.ctx.networkAuthority
  const held = authority.snapshot()?.endpoints.find(endpoint => endpoint.instanceId === member && endpoint.releasedRevision === undefined)
  if (held !== undefined) {
    const released = await authority.command({ type: 'endpoint.release', endpointId: held.endpointId, reason: 'moved' })
    if (!released.ok) throw new Error(`releasing the node's address failed: ${released.rejection.reason} (${released.rejection.detail})`)
  }
  const registered = await authority.command({ type: 'endpoint.register', endpointId: address, instanceId: member })
  if (!registered.ok) throw new Error(`registering the node's address failed: ${registered.rejection.reason} (${registered.rejection.detail})`)
}

/** A fresh home carrying `who`'s registered identity and key: what a birth leaves in a managed home. */
async function nodeHome(who: Identity): Promise<string> {
  const home = await temporary('network-queue-node-')
  await mkdir(join(home, 'peers'), { recursive: true, mode: 0o700 })
  await writeFile(join(home, 'peers', 'identity.pem'), who.privateKeyPem, { mode: 0o600 })
  await writeInstanceIdentity(home, {
    version: 1,
    instanceId: who.nodeId,
    displayName: 'network-queue-node',
    platform: 'test',
    arch: 'test',
    createdAt: new Date(0).toISOString(),
  })
  return home
}

// ---- Nodes, restarts, and durable reads ----

/**
 * Boot the home of one admitted child as a node of the rig, reached through a carrier: the home holds an owner Grant,
 * so its provider mints the business Grants other instances enroll for; it binds its control channel to the root,
 * pulls what the root committed, and registers the carrier's origin as its own address.
 * @param rig - the network's serving root.
 * @param admitted - the child and the decision that admitted it.
 * @param options - configuration of the node's queue row.
 * @returns the node's context, home, identity, and carrier.
 */
export async function node(
  rig: Rig, admitted: Admitted, options: { readonly queue?: Record<string, unknown> } = {},
): Promise<NodeRig> {
  const home = await nodeHome(admitted.child)
  const { publicKey } = identity()
  await createAuthenticationClientGrant({ name: 'owner', publicKey, capabilities: ['harniverse.authorize'] }, { dshHome: home })
  const ctx = await boot(home, {
    serving: 'authenticated', authority: { syncIntervalMs: 0 }, ...(options.queue === undefined ? {} : { queue: options.queue }),
  })
  const webServer = ctx.get('webServer')
  const controlOrigin = rig.origin
  if (webServer === undefined || controlOrigin === undefined) throw new Error('a node and its root must both serve')
  const carrier = await Carrier.start(`http://127.0.0.1:${String(webServer.port)}`)
  await ctx.networkAuthority.bindNode({
    networkId: rig.networkId, rootId: rig.rootId, rootKey: rig.root.publicKey, hostAccountId: brandString<HostAccountId>(NODE_ACCOUNT),
    controlOrigin, admission: admitted.decision,
  })
  await ctx.networkAuthority.sync()
  const address = await ctx.networkAuthority.command({ type: 'endpoint.register', endpointId: carrier.origin })
  if (!address.ok) throw new Error(`registering the node's address failed: ${address.rejection.reason} (${address.rejection.detail})`)
  return { ctx, home, who: admitted.child, carrier }
}

/** Stop one booted context and boot its home again, as a restart would. */
export async function restart(home: string, options: BootOptions = {}): Promise<Context> {
  const index = contexts.findIndex(ctx => ctx.baseUrl === pathToFileURL(home).href + '/')
  if (index >= 0) await contexts.splice(index, 1)[0]?.fiber.dispose()
  return await boot(home, options)
}

/** The stored document of one home's network queue domain, as the JSON backend wrote it. */
export interface StoredDocument {
  readonly global: unknown
  readonly tables: Record<string, Record<string, unknown>>
}

export async function stored(home: string): Promise<StoredDocument> {
  return JSON.parse(await readFile(join(home, 'storages', 'network_queue.json'), 'utf8')) as {
    readonly global: unknown
    readonly tables: Record<string, Record<string, unknown>>
  }
}
