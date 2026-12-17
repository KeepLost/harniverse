import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import * as Settings from '@deepseek-ai/dsh-settings-file'
import * as Authentication from '@deepseek-ai/dsh-authentication-local'
import * as WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Gateway from '@deepseek-ai/dsh-api-gateway'
import * as Typert from '@deepseek-ai/dsh-typert-registry'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as Agents from '@deepseek-ai/dsh-agent'
import * as Encrypted from '@deepseek-ai/dsh-credentials-encrypted'
import * as Runtime from '@deepseek-ai/dsh-remote-runtime'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { exec as childExec } from 'node:child_process'
import type { RemoteHostSshAuthentication, RemoteHostSshConnection, RemoteHostSshConfig, RemoteHostSshExecResult, RemoteHostSshProvider } from '@deepseek-ai/dsh-remote-hosts-ssh'
import * as Hosts from '../src/index.ts'
import type { Endpoint } from '../src/transport.ts'

const fixturePlatform: 'linux' | 'darwin' = process.platform === 'darwin' ? 'darwin' : 'linux'
const fixtureArchitecture: 'x64' | 'arm64' = process.arch === 'arm64' ? 'arm64' : 'x64'
export { fixtureArchitecture, fixturePlatform }
export const hostInput = { name: 'Fixture', host: 'fixture.invalid', port: 22, username: 'runner',
  fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', platform: fixturePlatform,
  architecture: fixtureArchitecture, authentication: { kind: 'password' as const } }

export async function load(ctx: Context, home: string, modules: Record<string, object>, rows: object[]): Promise<void> {
  ctx.baseUrl = pathToFileURL(home).href + '/'
  const config = join(home, 'cordis.yml')
  await writeFile(config, JSON.stringify(rows))
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.internal = { version: 'v2', async import(specifier: string) {
    const module = modules[specifier]
    if (!module) throw new Error('unknown fixture module')
    return module
  } } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(config).href } })
  await ctx.loader.await()
}

export async function artifact(root: string, platform = fixturePlatform, architecture = fixtureArchitecture): Promise<string> {
  const dir = join(root, `${platform}-${architecture}`)
  await mkdir(join(dir, 'app/lib'), { recursive: true })
  await copyFile(process.execPath, join(dir, 'node'))
  await writeFile(join(dir, 'app/lib/bin.js'), 'throw new Error("fixture must reuse live remote runtime")\n')
  const files = []
  for (const path of ['node', 'app/lib/bin.js']) {
    const bytes = await readFile(join(dir, path))
    files.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
  }
  const manifest = JSON.stringify({ formatVersion: 1, package: '@deepseek-ai/dsh-remote-server', version: 'test',
    node: { platform, arch: architecture, version: process.version, modules: process.versions.modules },
    launch: { executable: 'node', args: ['app/lib/bin.js', '--port', '0'] }, files })
  await writeFile(join(dir, 'manifest.json'), manifest)
  const digest = createHash('sha256').update(manifest).digest('hex')
  await writeFile(join(dir, 'manifest.sha256'), `${digest}  manifest.json\n`)
  return digest
}

export interface FixtureOptions {
  ownerlessExitMs?: number
  heartbeatIntervalMs?: number
  /** Release digest the remote runtime reports; `artifact` makes it the fixture artifact's own digest. */
  remoteRelease?: string
  /** Reconnect schedule of the local coordinator; the default spans minutes. */
  reconnectDelaysMs?: number[]
  /** Startup budget of the local coordinator; the default of a minute hides slow fixtures. */
  startupTimeoutMs?: number
  /** Extra rows of the remote composition, and modules replacing its defaults, for compositions layered on the fixture runtime. */
  remote?: { modules?: Record<string, object>; rows?: object[] | ((remoteHome: string) => object[]) }
  /** Answers one remote command itself; a command it answers with `undefined` takes the fixture's own path. */
  answer?: (command: string, input: string | undefined) => Promise<RemoteHostSshExecResult | undefined>
  /** A stand-in the local composition binds as `networkAuthority`; absent composes no authority. */
  authority?: unknown
}

export async function fixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'remote-hosts-'))
  const local = join(root, 'local')
  const remote = join(root, 'remote home\'s')
  await mkdir(local, { mode: 0o700 })
  await mkdir(remote, { mode: 0o700 })
  const remoteCtx = new Context()
  const ctx = new Context()
  type Verification = { config: { host: string; port?: number; username: string }; auth: RemoteHostSshAuthentication; command: string }
  const observations = { verifications: [] as Verification[],
    opens: [] as Array<{ config: RemoteHostSshConfig; auth: RemoteHostSshAuthentication }>,
    commands: [] as string[], stdin: [] as string[], uploads: 0, starts: 0, disposals: 0, forwards: 0,
    reverses: [] as Array<{ localHost: string; localPort: number }>, pinFail: false, holdOpen: false,
    /** Ends a held `open` without an abort; a test sets it before relying on it. */
    releaseOpen: undefined as (() => void) | undefined,
    verifyFail: false, verifyOutput: undefined as string | undefined,
    pickAnswer: undefined as string | null | undefined, pickRequests: [] as Array<{ title?: string; defaultDirectory?: string }>,
    pickerKind: 'native' as 'native' | 'browse',
    forwardFail: false, reverseFail: false, discoveryFail: false, endpointMismatchOnStart: false,
    discoveryMissesAfterStart: 0, failedForwards: 0,
    deadProcessProbes: 0, restartOnStart: false,
    forwardOptions: [] as Array<{ bridge?: string }>, processDead: false, shutdowns: 0, pinFailOnce: false,
    /** Live process answers a stop still receives before the endpoint process reports gone. */
    stopDelay: 0, stopHangs: false, tlsOnStart: false, abortOnForward: false, transportUnavailable: false }
  const controllers: AbortController[] = []
  // The remote composition is loaded after the artifact so a runtime can report the artifact's own release.
  await mkdir(join(root, 'artifacts'), { recursive: true })
  const artifactDigest = await artifact(join(root, 'artifacts'))
  try {
    await load(remoteCtx, remote, { credentials: Encrypted, settings: Settings, authentication: Authentication,
      webserver: WebServer, agents: Agents, runtime: Runtime, gateway: Gateway, typert: Typert, connection: Connection,
      ...options.remote?.modules }, [
      { id: 'credentials', name: 'credentials', config: { dshHome: remote } },
      { id: 'settings', name: 'settings', config: { dshHome: remote, watch: false } },
      { id: 'authentication', name: 'authentication', config: { dshHome: remote, watch: false } },
      { id: 'webserver', name: 'webserver', inject: ['authentication'], config: { host: '127.0.0.1', port: 0 } },
      { id: 'agents', name: 'agents' }, { id: 'runtime', name: 'runtime', config: { dshHome: remote,
        ...(options.ownerlessExitMs === undefined ? {} : { ownerlessExitMs: options.ownerlessExitMs }),
        ...(options.remoteRelease === undefined ? {} : { release: options.remoteRelease === 'artifact' ? artifactDigest : options.remoteRelease }) } },
      { id: 'typert', name: 'typert' }, { id: 'gateway', name: 'gateway' }, { id: 'connection', name: 'connection' },
      ...(typeof options.remote?.rows === 'function' ? options.remote.rows(remote) : options.remote?.rows ?? []),
    ])
    const endpoint = JSON.parse(await readFile(join(remote, 'server/endpoint.json'), 'utf8')) as Endpoint
    // The fixture's remote runtime keeps running; a shutdown only makes its endpoint process look gone.
    remoteCtx.on('remote-runtime/shutdown', () => { observations.shutdowns++; observations.processDead = true })
    const provider: RemoteHostSshProvider = {
      async verify(config, auth, command) {
        observations.verifications.push({ config, auth, command })
        if (observations.verifyFail) throw new Error('secret verification failure')
        if (observations.verifyOutput !== undefined) return { fingerprint: hostInput.fingerprint, output: observations.verifyOutput }
        return { fingerprint: hostInput.fingerprint,
          output: `${fixturePlatform === 'darwin' ? 'Darwin' : 'Linux'}\n${fixtureArchitecture === 'arm64' ? 'aarch64' : 'x86_64'}\n` }
      },
      async open(config, auth, signal) {
        observations.opens.push({ config, auth })
        if (observations.pinFailOnce) { observations.pinFailOnce = false; throw new Error('secret upstream password rejection') }
        if (observations.pinFail) throw new Error('secret upstream password rejection')
        if (observations.transportUnavailable) throw Object.assign(new Error('secret client absence'), { name: 'RemoteHostSshError', code: 'TRANSPORT_UNAVAILABLE' })
        if (observations.holdOpen) {
          await new Promise<void>((resolve, reject) => {
            const cancel = (): void => { reject(new Error('cancelled')) }
            observations.releaseOpen = (): void => {
              signal?.removeEventListener('abort', cancel)
              resolve()
            }
            if (signal?.aborted) cancel()
            else signal?.addEventListener('abort', cancel, { once: true })
          })
        }
        const controller = new AbortController()
        controllers.push(controller)
        let close!: () => void
        const closed = new Promise<void>((resolve) => { close = resolve })
        const connection: RemoteHostSshConnection = {
          signal: controller.signal, closed,
          async exec(cmd, input) {
            observations.commands.push(cmd)
            if (input !== undefined) observations.stdin.push(input.toString())
            const answered = await options.answer?.(cmd, input?.toString())
            if (answered !== undefined) return answered
            if (cmd.includes('server/endpoint.json') && observations.discoveryFail) {
              return { stdout: Buffer.alloc(0), stderr: Buffer.from('discovery failed'), exitCode: 1, signal: null }
            }
            if (cmd.includes('server/endpoint.json') && observations.starts > 0 && observations.discoveryMissesAfterStart > 0) {
              observations.discoveryMissesAfterStart--
              return { stdout: Buffer.from('{}'), stderr: Buffer.alloc(0), exitCode: 0, signal: null }
            }
            if (cmd.includes('listAuthenticationGrants')) {
              const grantInput = JSON.parse(input!.toString()) as Parameters<typeof Authentication.createAuthenticationClientGrant>[0]
              let grant = (await Authentication.listAuthenticationGrants({ dshHome: remote })).find(g => g.name === grantInput.name)
              if (grant && grant.publicKey !== grantInput.publicKey) throw new Error('grant conflict')
              grant ??= await Authentication.createAuthenticationClientGrant(grantInput, { dshHome: remote })
              return { stdout: Buffer.from(JSON.stringify({ id: grant.id })), stderr: Buffer.alloc(0), exitCode: 0, signal: null }
            }
            if (/process\.kill\(\d+,'SIGTERM'\)/u.test(cmd)) {
              return { stdout: Buffer.from('signaled'), stderr: Buffer.alloc(0), exitCode: 0, signal: null }
            }
            if (cmd.includes('process.kill')) {
              const stopping = observations.processDead && !observations.stopHangs
              const state = stopping && observations.stopDelay > 0 ? (observations.stopDelay--, 'live')
                : stopping || observations.deadProcessProbes > 0 ? (observations.deadProcessProbes--, 'dead') : 'live'
              return { stdout: Buffer.from(state), stderr: Buffer.alloc(0), exitCode: 0, signal: null }
            }
            if (cmd.includes('nohup')) {
              observations.starts++
              observations.processDead = false
              if (observations.restartOnStart) await writeFile(join(remote, 'server/endpoint.json'), JSON.stringify({
                ...endpoint, pid: process.pid, ...(observations.endpointMismatchOnStart ? { bootId: 'ecaf46e5-b82a-40af-9b56-0a119053d7c8' } : {}),
                ...(observations.tlsOnStart ? { protocol: 'https:' } : {}),
              }))
              return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, signal: null }
            }
            // Execute deployment, native hashing, and discovery against isolated local paths.
            const child = childExec(cmd, { maxBuffer: 2 * 1024 * 1024 }, () => {})
            child.stdin?.end(input)
            const result = await new Promise<{
              stdout: Buffer
              stderr: Buffer
              exitCode: number | null
              signal: string | null
            }>((resolve, reject) => {
              const stdout: Buffer[] = []; const stderr: Buffer[] = []
              child.stdout?.on('data', (chunk: Buffer) => stdout.push(Buffer.from(chunk)))
              child.stderr?.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)))
              child.once('error', reject)
              child.once('close', (exitCode, signal) => {
                resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode, signal })
              })
            })
            return result
          },
          async realpath() { return remote }, async readFile(path) { return readFile(path) },
          async mkdir(path) { await mkdir(path, { mode: 0o700 }) },
          async upload(source, target) { observations.uploads++; await copyFile(source, target) },
          async forward(host, port, _signal, forwardOptions) {
            if (forwardOptions !== undefined) observations.forwardOptions.push(forwardOptions)
            if (observations.abortOnForward) { controller.abort(); throw new Error('transport lost mid-establishment') }
            if (observations.forwardFail) throw new Error('forward failed')
            if (host !== '127.0.0.1' || port !== endpoint.port) throw new Error('wrong forward')
            observations.forwards++
            const forwardedPort = observations.failedForwards > 0 ? (observations.failedForwards--, 0) : port
            return { port: forwardedPort, async close() {} }
          },
          async reverse(mapping) {
            if (observations.reverseFail) throw new Error('reverse failed')
            observations.reverses.push(mapping)
            return { port: 30000 + observations.reverses.length, async close() {} }
          },
          async dispose() { if (!controller.signal.aborted) { observations.disposals++; controller.abort() } close(); await closed },
        }
        return connection
      },
    }
    class Ssh extends Service {
      open: RemoteHostSshProvider['open'] = (...args) => provider.open(...args)
      verify: RemoteHostSshProvider['verify'] = (...args) => provider.verify(...args)
      constructor(context: Context) { super(context, 'remoteHostSsh') }
    }
    class Picker extends Service {
      constructor(context: Context) { super(context, 'directoryPicker') }
      capability() {
        if (observations.pickerKind !== 'native') {
          return { kind: 'browse' as const, list: async () => { throw new Error('unused') }, createDirectory: async () => { throw new Error('unused') } }
        }
        return {
          kind: 'native' as const,
          pick: async () => null,
          pickFile: async (_signal: AbortSignal, request?: { title?: string; defaultDirectory?: string }) => {
            observations.pickRequests.push(request ?? {})
            if (observations.pickAnswer === undefined) throw new Error('picker exploded')
            return observations.pickAnswer
          },
        }
      }
    }
    await load(ctx, local, { hosts: Hosts, ssh: { default: Ssh }, picker: { default: Picker },
      credentials: LocalCredentials, settings: Settings,
      authentication: Authentication, webserver: WebServer, gateway: Gateway, typert: Typert, connection: Connection,
      // A function plugin: the Loader applies it, and its row's context provides the stand-in the way a service row does.
      ...(options.authority === undefined ? {} : {
        authority: { name: 'authority', apply(ctx: Context) { ctx.provide('networkAuthority', options.authority as never) } },
      }) }, [
      { id: 'credentials', name: 'credentials', config: { dshHome: local, watch: false } },
      { id: 'settings', name: 'settings', config: { dshHome: local, watch: false } },
      { id: 'ssh', name: 'ssh' }, { id: 'picker', name: 'picker' },
      ...(options.authority === undefined ? [] : [{ id: 'authority', name: 'authority' }]),
      { id: 'hosts', name: 'hosts', config: { dshHome: local, artifactsRoot: join(root, 'artifacts'),
        ...(options.heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: options.heartbeatIntervalMs }),
        ...(options.reconnectDelaysMs === undefined ? {} : { reconnectDelaysMs: options.reconnectDelaysMs }),
        ...(options.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: options.startupTimeoutMs }) } },
      { id: 'authentication', name: 'authentication', config: { dshHome: local, mode: 'bypass', watch: false } },
      { id: 'webserver', name: 'webserver', inject: ['authentication'], config: { host: '127.0.0.1', port: 0 } },
      { id: 'typert', name: 'typert' }, { id: 'gateway', name: 'gateway' }, { id: 'connection', name: 'connection' },
    ])
    return { ctx, remoteCtx, root, local, remote, endpoint, observations, controllers, artifactDigest,
      async cleanup() { await ctx.fiber.dispose(); await remoteCtx.fiber.dispose(); await rm(root, { recursive: true, force: true }) } }
  } catch (error) {
    await ctx.fiber.dispose(); await remoteCtx.fiber.dispose(); await rm(root, { recursive: true, force: true }); throw error
  }
}
