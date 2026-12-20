/**
 * Shared fixtures of the network transfer suites: real Loader compositions over JSON storage where every home serves
 * the governance API, the business enrollment, and the transfer Remotes on its own loopback listener, the rules a
 * transfer needs, the addresses the authority's link dials, and durable reads.
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as AuthenticationLocal from '@deepseek-ai/dsh-authentication-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as Gateway from '@deepseek-ai/dsh-api-gateway'
import * as Authority from '@deepseek-ai/dsh-network-authority'
import type { AuthorityStatus, NetworkApplyResult } from '@deepseek-ai/dsh-network-authority'
import type { HostAccountId, NetworkAction, NetworkId, NetworkNodeId, NetworkOperation, NetworkRuleId, SignedDecision } from '@deepseek-ai/dsh-network-governance'
import * as Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Typert from '@deepseek-ai/dsh-typert-registry'
import { ensureIdentityKey } from '../../network-authority/src/keys.ts'
import type { Identity } from '../../network-governance/tests/harness.ts'
import { register as registerAuthority } from '../../network-authority/tests/harness.ts'
import { Seamed } from './support/service.ts'
import { releaseTransports } from './support/transport.ts'

import { nodeHome } from '../../network-authority/tests/harness.ts'

export { admit, commit, controlBinding, nodeHome, pageOf, proofOf } from '../../network-authority/tests/harness.ts'
export { birth, grant, readmit, withdraw } from '../../network-governance/tests/harness.ts'
export { identity, type Identity } from '../../network-governance/tests/harness.ts'

/** Every action a transfer asks the root for. */
export const TRANSFER_ACTIONS: readonly NetworkAction[] = ['file.export', 'file.import']

/** The harness clock of every suite: a fixed instant far from any real deadline. */
export const NOW = 1_800_000_000_000

/** A booted home: its context, the home, the network it belongs to, and the owner's view of the authority. */
export interface Rig {
  readonly ctx: Context
  readonly home: string
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
  status(): Promise<AuthorityStatus>
  /** The origin this home serves on. */
  readonly origin: string
  /** The home's signing identity. */
  readonly root: Identity
}

/** Options of one composition boot. */
export interface BootOptions {
  /** Configuration of the transfer row. */
  readonly transfer?: Record<string, unknown>
  /** Configuration of the authority row. */
  readonly authority?: Record<string, unknown>
  /**
   * How the serving stack authenticates a caller: `bypass`, the default, answers every enrollment with no Grant;
   * `authenticated` mints the Grant a caller then signs every business call with. The authority's link enrolls before
   * every call, and the public-key provider allows five enrollment requests per peer per minute by default, so an
   * authenticated home under a frozen clock raises that limit for the test deployment.
   */
  readonly serving?: 'bypass' | 'authenticated'
  /** Services bound before any row mounts. */
  readonly bind?: (ctx: Context) => void
}

/** The modules of the serving stack, by the row names that import them. */
const SERVING_MODULES: Record<string, unknown> = {
  authentication: AuthenticationLocal, webserver: WebServer, typert: Typert, gateway: Gateway, connection: Connection,
}

const contexts: Context[] = []
const homes: string[] = []
/** The origin each booted home last served on, so a restart can release the address it no longer serves. */
const origins = new Map<string, string>()

/** Create one temporary Harness home. */
export async function temporary(prefix = 'network-transfer-'): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix))
  homes.push(home)
  return home
}

/** Dispose every booted context, release every scripted transport, and remove every temporary home. */
export async function cleanup(): Promise<void> {
  while (contexts.length) await contexts.pop()?.fiber.dispose()
  releaseTransports()
  while (homes.length) await rm(homes.pop() as string, { recursive: true, force: true })
}

/** One YAML flow-style mapping. */
function flow(value: Record<string, unknown>): string {
  return `{ ${Object.entries(value).map(([key, member]) => `${key}: ${JSON.stringify(member)}`).join(', ')} }`
}

/** The owner Grant the public-key provider requires before it approves another; one stands per authenticated home. */
async function ownerGrant(home: string): Promise<void> {
  if ((await AuthenticationLocal.listAuthenticationGrants({ dshHome: home })).some(grant => grant.name === 'owner')) return
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  await AuthenticationLocal.createAuthenticationClientGrant({
    name: 'owner', publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    capabilities: ['harniverse.authorize'],
  }, { dshHome: home })
}

/**
 * Boot storage, the domain facility, the authority, the transfer, and the serving stack over one home through the real
 * Loader: the home answers the governance API, the business enrollment, and the transfer Remotes on one loopback port.
 * @param home - the home to boot.
 * @param options - the composition of the rows.
 * @returns the booted context.
 */
export async function boot(home: string, options: BootOptions = {}): Promise<Context> {
  const mode = options.serving ?? 'bypass'
  if (mode === 'authenticated') await ownerGrant(home)
  const config = join(home, 'cordis.yml')
  const modules: Record<string, unknown> = {
    '@deepseek-ai/dsh-storage': Storage,
    '@deepseek-ai/dsh-storage-json': StorageJson,
    '@deepseek-ai/dsh-storage-domain': StorageDomain,
    '@deepseek-ai/dsh-network-authority': Authority,
    '@deepseek-ai/dsh-network-transfer': Seamed,
    ...SERVING_MODULES,
  }
  const authentication = flow({ dshHome: home, watch: false, enrollmentRequestLimit: 10_000, ...(mode === 'bypass' ? { mode: 'bypass' } : {}) })
  await writeFile(config, [
    "- name: '@deepseek-ai/dsh-storage'",
    "- name: '@deepseek-ai/dsh-storage-json'",
    '  config:',
    `    root: ${JSON.stringify(join(home, 'storages'))}`,
    "- name: '@deepseek-ai/dsh-storage-domain'",
    '  config:',
    '    backend: json',
    "- name: '@deepseek-ai/dsh-network-authority'",
    '  config:',
    ...Object.entries({ dshHome: home, hostAccountId: 'uid:1000', syncIntervalMs: 0, ...options.authority }).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`),
    "- name: '@deepseek-ai/dsh-network-transfer'",
    '  config:',
    `    dshHome: ${JSON.stringify(home)}`,
    ...Object.entries(options.transfer ?? {}).map(([key, value]) => `    ${key}: ${value === undefined ? '' : JSON.stringify(value)}`),
    `- { id: authentication, name: authentication, config: ${authentication} }`,
    '- { id: webserver, name: webserver, inject: [authentication], config: { host: 127.0.0.1, port: 0 } }',
    '- { id: typert, name: typert }',
    '- { id: gateway, name: gateway }',
    '- { id: connection, name: connection }',
  ].join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(home).href + '/'
  options.bind?.(ctx)
  try {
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
    if (ctx.get('networkAuthority') === undefined) throw new Error('the authority row did not mount')
    if (ctx.get('networkTransfer') === undefined) throw new Error('the transfer row did not mount')
    origins.set(home, originOf(ctx))
    return ctx
  } catch (error) {
    // A home that did not mount is disposed here: its storage must not stay open under the next boot of the same files.
    contexts.splice(contexts.indexOf(ctx), 1)
    await ctx.fiber.dispose()
    throw error
  }
}

/** The origin one booted home serves on. */
export function originOf(ctx: Context): string {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) throw new Error('the web server row did not mount')
  return `http://127.0.0.1:${String(webServer.port)}`
}

/** Commit one command as the home speaks it, over its authority; throws naming a refusal. */
export async function command(ctx: Context, operation: NetworkOperation): Promise<Extract<NetworkApplyResult, { ok: true }>> {
  const answer = await ctx.networkAuthority.command(operation)
  if (!answer.ok) throw new Error(`the authority refused ${operation.type}: ${answer.rejection.reason} (${answer.rejection.detail})`)
  return answer
}

/**
 * Register the address one node home serves on, as a node does once it boots: the authority's link dials a node on
 * the address it registered. A home that restarted on another port releases the address it no longer serves first.
 * @param ctx - the booted node.
 * @param previous - the origin the home served on before a restart.
 * @returns the origin it serves on now.
 */
export async function address(ctx: Context, previous?: string): Promise<string> {
  const origin = originOf(ctx)
  if (previous !== undefined && previous !== origin) {
    await command(ctx, { type: 'endpoint.release', endpointId: previous, reason: 'the instance restarted on another port' })
  }
  if (previous !== origin) await command(ctx, { type: 'endpoint.register', endpointId: origin })
  return origin
}

/** Issue one rule the root delegates to `holder` over the given actions on itself. */
export async function grantRule(
  ctx: Context, holder: NetworkNodeId, actions: readonly NetworkAction[] = TRANSFER_ACTIONS,
): Promise<NetworkRuleId> {
  const ruleId = brandString<NetworkRuleId>(randomUUID())
  await command(ctx, {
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
  return ruleId
}

/** The rig of one booted home once its root is registered. */
export async function registered(home: string, ctx: Context): Promise<Rig> {
  const status = await ctx.networkAuthority.status()
  const key = await ensureIdentityKey(home)
  return {
    ctx,
    home,
    networkId: status.networkId as NetworkId,
    rootId: status.rootId as NetworkNodeId,
    status: async () => await ctx.networkAuthority.status(),
    origin: originOf(ctx),
    root: { nodeId: status.rootId as NetworkNodeId, publicKey: key.publicKey, privateKeyPem: readFileSync(join(home, 'peers', 'identity.pem'), 'utf8') },
  }
}

/**
 * Boot a fresh home, register its root with the harness host so births reserve, and grant the root every transfer
 * action on itself: the owner's standing act that lets the default coordinator work.
 * @param options - the composition of the root's home.
 * @returns the running root.
 */
export async function rooted(options: BootOptions = {}): Promise<Rig> {
  const home = await temporary()
  const ctx = await boot(home, options)
  const status = await registerAuthority(home, ctx)
  if (status.rootId === undefined || status.networkId === undefined) throw new Error('registering the root left no network')
  await grantRule(ctx, status.rootId)
  return await registered(home, ctx)
}

/**
 * Boot a fresh home and register its root with the harness host, granting nothing: the owner's first act before any
 * rule stands.
 * @param options - the composition of the root's home.
 * @returns the running root.
 */
export async function ungranted(options: BootOptions = {}): Promise<Rig> {
  const home = await temporary()
  const ctx = await boot(home, options)
  await registerAuthority(home, ctx)
  return await registered(home, ctx)
}

/**
 * Stop one booted context and boot its home again, as a restart would. A node home that comes back on another port
 * releases the address it no longer serves and registers the one it does.
 * @param home - the home to restart.
 * @param options - the composition to boot it with.
 * @returns the booted context.
 */
export async function restart(home: string, options: BootOptions = {}): Promise<Context> {
  const index = contexts.findIndex(ctx => ctx.baseUrl === pathToFileURL(home).href + '/')
  if (index >= 0) await contexts.splice(index, 1)[0]?.fiber.dispose()
  const previous = origins.get(home)
  const ctx = await boot(home, options)
  // A root is reached on its control origin; every other home is reached on the address it registers.
  if (previous !== undefined && !ctx.networkAuthority.isRoot) await address(ctx, previous)
  return ctx
}

/** A booted node home bound to the rig's root over the rig's control channel. */
export interface NodeRig {
  readonly ctx: Context
  readonly home: string
  readonly who: Identity
  /** The origin the node serves on and registered. */
  readonly origin: string
  /** The composition the node was booted with, for a restart. */
  readonly options: BootOptions
}

/**
 * Boot the home of one admitted child as a node of the rig's network, reaching the root's governance API on the
 * rig's web server, and register the address it serves on; the node holds the sync timer off, so a test pulls when it
 * chooses.
 * @param rig - the network's root.
 * @param who - the admitted child.
 * @param decision - the decision that admitted it: its enrollment credential.
 * @param options - the composition of the node's home.
 * @returns the booted node.
 */
export async function node(rig: Rig, who: Identity, decision: SignedDecision, options: BootOptions = {}): Promise<NodeRig> {
  const home = await nodeHome(who)
  const ctx = await boot(home, options)
  await ctx.networkAuthority.bindNode({
    networkId: rig.networkId,
    rootId: rig.rootId,
    rootKey: rig.root.publicKey,
    hostAccountId: brandString<HostAccountId>('uid:2000'),
    controlOrigin: rig.origin,
    admission: decision,
  })
  return { ctx, home, who, origin: await address(ctx), options }
}

/** Pull every decision of the rig's root into one node's projection. */
export async function sync(target: Context): Promise<void> {
  await target.networkAuthority.sync()
}

/**
 * Count the file descriptors this process holds open on one file, through `/proc/self/fd`.
 * @param path - the canonical path of the file.
 * @returns how many descriptors point at it; zero when the platform publishes no descriptor table.
 */
export async function handlesOn(path: string): Promise<number> {
  let entries: string[]
  try {
    entries = await readdir('/proc/self/fd')
  } catch {
    // Swallows the platform's own refusal only: a host without the table holds nothing it can count.
    return 0
  }
  let count = 0
  for (const entry of entries) {
    const target = await readlink(join('/proc/self/fd', entry)).catch(() => '')
    if (target === path) count += 1
  }
  return count
}

/** The stored document of one home's network transfer domain, as the JSON backend wrote it. */
export interface StoredDocument {
  readonly global: unknown
  readonly tables: Record<string, Record<string, unknown>>
}

export async function stored(home: string): Promise<StoredDocument> {
  try {
    return JSON.parse(await readFile(join(home, 'storages', 'network_transfer.json'), 'utf8')) as StoredDocument
  } catch (error) {
    // A home whose transfer domain nothing ever wrote holds no document at all.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { global: null, tables: {} }
    throw error
  }
}
