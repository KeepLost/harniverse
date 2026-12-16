/** Shared fixtures of the pairing-service suites: a real accepting stack and a scripted coordinator. */

import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as Authentication from '@deepseek-ai/dsh-authentication-local'
import * as WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Gateway from '@deepseek-ai/dsh-api-gateway'
import * as Typert from '@deepseek-ai/dsh-typert-registry'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import { createAuthenticationClientGrant, listAuthenticationGrants } from '@deepseek-ai/dsh-authentication-local'
import { ensureInstanceIdentity } from '@deepseek-ai/dsh-peer-protocol'
import type { PeerRecord } from '@deepseek-ai/dsh-peer-protocol'
import * as PeerHost from '@deepseek-ai/dsh-peer-host'
import { RemoteHostsError, remoteHostId } from '@deepseek-ai/dsh-remote-hosts'
import type { GrantBootstrapInput, RemoteHostView, SshConfigHost, UpsertHostInput, VerifyHostInput } from '@deepseek-ai/dsh-remote-hosts'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import RemotePeers from '../src/index.ts'

export const directories: string[] = []
export const contexts: Context[] = []

export const HOST = remoteHostId('84fbdabb-7814-4d13-a19a-5afeb7b1eb50')
export const OTHER = remoteHostId('99999999-1111-4222-8333-444455556666')
export const STALE = '3f2a8f9e-1111-4222-8333-444455556666'
export const KEPT = '7c1d2e3f-4444-5555-8666-777788889999'
export const THIRD = remoteHostId('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')

export async function temporary(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  directories.push(path)
  return path
}

/** Boot the accepting stack — authentication, web server, gateway, connection, peer-host — through the Loader. */
export async function serving(): Promise<{ origin: string; home: string }> {
  const home = await temporary('remote-peers-target-')
  await ensureInstanceIdentity(home)
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(home).href + '/'
  const config = join(home, 'cordis.yml')
  await writeFile(config, JSON.stringify([
    { id: 'authentication', name: 'authentication', config: { dshHome: home, watch: false } },
    { id: 'webserver', name: 'webserver', inject: ['authentication'], config: { host: '127.0.0.1', port: 0 } },
    { id: 'peer-host', name: 'peer-host', config: { dshHome: home } },
    { id: 'typert', name: 'typert' },
    { id: 'gateway', name: 'gateway' },
    { id: 'connection', name: 'connection' },
  ]))
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.internal = { version: 'v2', async import(specifier: string) {
    const modules: Record<string, object> = {
      authentication: Authentication, webserver: WebServer, 'peer-host': PeerHost, typert: Typert, gateway: Gateway, connection: Connection,
    }
    const module = modules[specifier]
    if (!module) throw new Error(`unknown fixture module ${specifier}`)
    return module
  } } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(config).href } })
  await ctx.loader.await()
  const origin = `http://127.0.0.1:${String(ctx.webServer.port)}`
  const publicKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  await createAuthenticationClientGrant({ name: 'owner', publicKey, capabilities: ['harniverse.authorize'] }, { dshHome: home })
  return { origin, home }
}

/** One coordinator view of a configured host, as the remote-hosts coordinator reports it. */
export function hostView(overrides: Partial<RemoteHostView> = {}): RemoteHostView {
  return {
    id: HOST, name: 'Build workstation', host: 'build.example.org', port: 22, username: 'runner',
    fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', platform: 'linux', architecture: 'x64',
    authentication: { kind: 'password' }, reverseMappings: [], state: 'offline', ...overrides,
  }
}

/** One stored remote-host target of the fixture host, paired earlier under the given runtime identity. */
export function earlierTarget(targetInstanceId: string, host = HOST) {
  return {
    targetInstanceId, displayName: 'Build workstation', transport: { kind: 'remote-host', host },
    grantName: `peer-${targetInstanceId}`, grantId: 'earlier-grant', status: 'active', addedAt: '2026-12-01T00:00:00.000Z',
  }
}

/** A scripted remote-hosts coordinator recording what the service asks of it; Grants land in the real target registry. */
export function coordinator(target: { home: string; origin: string }, views: RemoteHostView[], aliases: SshConfigHost[]) {
  const calls = {
    connects: [] as string[],
    disconnects: [] as string[],
    grants: [] as Array<{ id: string; input: GrantBootstrapInput }>,
    companions: [] as Array<{ id: string; names: readonly string[] }>,
    verifies: [] as VerifyHostInput[],
    upserts: [] as UpsertHostInput[],
  }
  let origin = target.origin
  const state = {
    views,
    fail: undefined as { op: 'connect' | 'origin' | 'grant' | 'disconnect'; error: Error } | undefined,
    /** When set, every Grant answers with an identity the runtime's registry never held. */
    bogusGrant: false,
  }
  const provider = {
    async list(): Promise<RemoteHostView[]> { return state.views.map(view => ({ ...view })) },
    async connect({ id }: { id: string }): Promise<RemoteHostView> {
      calls.connects.push(id)
      if (state.fail?.op === 'connect') throw state.fail.error
      state.views = state.views.map(view => view.id === id ? { ...view, state: 'connected' as const } : view)
      const view = state.views.find(entry => entry.id === id)
      if (view === undefined) throw new RemoteHostsError('HOST_NOT_FOUND')
      return view
    },
    async disconnect(id: string): Promise<void> {
      calls.disconnects.push(id)
      if (state.fail?.op === 'disconnect') throw state.fail.error
      state.views = state.views.map(view => view.id === id ? { ...view, state: 'offline' as const } : view)
    },
    async origin(id: string): Promise<string> {
      if (state.fail?.op === 'origin') throw state.fail.error
      if (!state.views.some(view => view.id === id && view.state === 'connected')) throw new RemoteHostsError('NOT_CONNECTED')
      return origin
    },
    async grant(id: string, input: GrantBootstrapInput): Promise<string> {
      calls.grants.push({ id, input })
      if (state.fail?.op === 'grant') throw state.fail.error
      let grant = (await listAuthenticationGrants({ dshHome: target.home })).find(entry => entry.name === input.name)
      if (grant === undefined) {
        grant = await createAuthenticationClientGrant(
          { name: input.name, publicKey: input.publicKey, capabilities: input.capabilities as ['harniverse.peer'] }, { dshHome: target.home })
      }
      return state.bogusGrant ? 'a-grant-the-runtime-never-held' : grant.id
    },
    companions(id: string, names: readonly string[]): void {
      // The coordinator refuses a name its authentication registry could not hold.
      if (names.some(name => !/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(name) || name.length > 64)) throw new RemoteHostsError('INVALID_INPUT')
      calls.companions.push({ id, names })
    },
    async listSshConfigHosts(): Promise<SshConfigHost[]> { return aliases },
    async verify(input: VerifyHostInput) {
      calls.verifies.push(input)
      return { fingerprint: hostView().fingerprint, platform: 'darwin', architecture: 'arm64' }
    },
    async upsert(input: UpsertHostInput): Promise<RemoteHostView> {
      calls.upserts.push(input)
      const view = hostView({ ...input, id: OTHER, state: 'offline' })
      state.views = [...state.views, view]
      return view
    },
  }
  return {
    calls,
    state,
    provider,
    /** Move the session origin, as a reconnected forward does. */
    reorigin(value: string): void { origin = value },
  }
}

export interface RigOptions {
  /** Coordinator views the scripted coordinator reports; one offline host by default. */
  views?: RemoteHostView[]
  /** Aliases of the scripted OpenSSH client configuration. */
  aliases?: SshConfigHost[]
  /** Target records written into the home's store before the service mounts. */
  records?: unknown[]
  /** Whether adoption is enabled. */
  allowAdopt?: boolean
  /** Whether the context also mounts the tool registry and system prompt, so the service registers its tool. */
  tools?: boolean
  /** Whether a coordinator is provided at all. */
  coordinator?: boolean
  /** Further service configuration. */
  config?: Record<string, unknown>
  /** Whether the service itself registers the tool at host scope. */
  registerTool?: boolean
}

/** Mount the service over a scripted coordinator and a fresh home carrying the given target records. */
export async function rig(options: RigOptions = {}) {
  const target = await serving()
  const scripted = coordinator(target, options.views ?? [hostView()], options.aliases ?? [])
  const home = await temporary('remote-peers-home-')
  if (options.records !== undefined) await writeFile(join(home, 'peer-targets.json'), JSON.stringify({ version: 1, targets: options.records }))
  const ctx = new Context()
  contexts.push(ctx)
  if (options.coordinator !== false) ctx.provide('remoteHosts', scripted.provider)
  if (options.tools === true) {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
  }
  const fiber = await ctx.plugin(RemotePeers, {
    dshHome: home, pairTimeoutMs: 10_000, allowAdopt: options.allowAdopt ?? false,
    registerTool: options.registerTool ?? false, ...options.config,
  })
  return { targetHome: target.home, origin: target.origin, home, scripted, service: ctx.remotePeers, ctx, fiber }
}

/** Execute one model-facing tool call through the context's real registry. */
export async function call(ctx: Context, args: Record<string, unknown>, name = 'remote_host') {
  const result = await ctx.tools.execute({
    signal: new AbortController().signal, callId: CallId(`call-${String(args.action)}`), name, arguments: args,
  })
  return {
    isError: result.isError,
    text: result.content.filter(block => block.type === 'text').map(block => (block as { text: string }).text).join(''),
  }
}

/** Read the accepting target's stored peer records; a target that admitted nobody has none. */
export async function recordsOf(home: string): Promise<PeerRecord[]> {
  const text = await readFile(join(home, 'peers.json'), 'utf8').catch(() => '{"peers":[]}')
  return (JSON.parse(text) as { peers: PeerRecord[] }).peers
}
