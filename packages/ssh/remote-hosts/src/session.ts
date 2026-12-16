import { setTimeout as delay } from 'node:timers/promises'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { SettingsProvider } from '@deepseek-ai/dsh-settings'
import type { RemoteHostSshConnection, RemoteHostSshForward } from '@deepseek-ai/dsh-remote-hosts-ssh'
import { inspectArtifact } from './artifact.ts'
import { bootstrapGrant, cleanReleases, COORDINATOR_CAPABILITIES, deploy, processAlive, startDetached, stopRemote, terminateRemote } from './deploy.ts'
import { bridgeCommand, nodeCommand, remoteHome } from './platform.ts'
import { identity } from './secrets.ts'
import { buildSnapshot } from './sync.ts'
import { endpointSchema, HostTransport, statusSchema, type Endpoint, type RuntimeStatus } from './transport.ts'
import { grantName } from './types.ts'
import type { ActiveReverseMapping, Config, HostRecord, RemoteHostProgress, RemoteHostState } from './types.ts'
import { RemoteHostsError } from './validation.ts'

/** All local transport resources belong to this connection attempt's controller. */
export class HostSession {
  /** Authenticated HTTP transport over the SSH forward. */
  transport?: HostTransport
  /** Local listener that carries the transport to the remote endpoint. */
  forward?: RemoteHostSshForward
  /** Active reverse mapping handles and allocated remote ports. */
  mappings: ActiveReverseMapping[] = []
  /** Remote Harness home of the attached runtime. */
  home?: string
  /** Remote release directory whose verified Node serves management commands. */
  release?: string
  /** Discovery document of the attached runtime. */
  endpoint?: Endpoint
  private heartbeat?: NodeJS.Timeout
  constructor(readonly connection: RemoteHostSshConnection, readonly controller: AbortController) {}
  /** Keep the remote runtime's owner lease fresh while this session owns it.
   * @param intervalMs - keepalive period between `status` calls.
   */
  beginOwnerHeartbeat(intervalMs: number): void {
    this.heartbeat ??= setInterval(() => {
      // Connection-loss detection owns failure reporting; a missed keepalive retries next tick.
      void this.transport?.rpc('status', {}).catch(() => {})
    }, intervalMs)
    this.heartbeat.unref()
    this.connection.signal.addEventListener('abort', () => { clearInterval(this.heartbeat) }, { once: true })
  }
  /** Abort the session and dispose its SSH transport. */
  async dispose(): Promise<void> {
    clearInterval(this.heartbeat)
    this.controller.abort()
    await this.connection.dispose()
  }
}

async function discovery(
  connection: RemoteHostSshConnection, host: HostRecord, home: string, release: string, signal: AbortSignal,
): Promise<Endpoint | undefined> {
  const script = `import {readFile,lstat} from 'node:fs/promises';const p=process.env.DSH_HOME+'/server/endpoint.json';try{
const s=await lstat(p);if(!s.isFile()||s.isSymbolicLink()||s.size>4096)throw Error('invalid endpoint');
process.stdout.write(JSON.stringify({endpoint:JSON.parse(await readFile(p,'utf8'))}));
}catch(e){if(e.code==='ENOENT')process.stdout.write('{}');else throw e}`
  const result = await connection.exec(nodeCommand(host.platform, release, home, script), undefined, signal)
  if (result.exitCode !== 0 || result.signal !== null) throw new RemoteHostsError('ENDPOINT_READ_FAILED')
  const value = JSON.parse(result.stdout.toString('utf8')) as { endpoint?: unknown }
  return value.endpoint === undefined ? undefined : endpointSchema.parse(value.endpoint)
}

/** How the attached runtime relates to the local artifact's release. */
export type ReleaseState = 'current' | 'stale' | 'unknown'

/** Compare the runtime's release with the local artifact; a legacy runtime declares neither release nor activity.
 * @param status - the runtime's status report.
 * @param digest - digest of the local artifact.
 * @returns how the runtime relates to the local release.
 */
export function releaseState(status: RuntimeStatus, digest: string): ReleaseState {
  if (status.release !== undefined) return status.release === digest ? 'current' : 'stale'
  return status.busy === undefined ? 'unknown' : 'current'
}

type Attached = { home: string; release: string; endpoint: Endpoint }

/** Stop one running runtime: through its own shutdown request, or by signal when it predates that request.
 * @param connection - owned SSH connection.
 * @param host - target host platform and path policy.
 * @param attached - the running runtime's home, release directory, and endpoint.
 * @param config - local deployment limits.
 * @param signal - cancellation for the wait.
 * @param request - sends the stop; its reply may never arrive.
 */
export async function stopRuntime(
  connection: RemoteHostSshConnection, host: HostRecord, attached: Attached, config: Pick<Config, 'startupTimeoutMs'>, signal: AbortSignal,
  request: () => Promise<unknown>,
): Promise<void> {
  const { home, release, endpoint } = attached
  const stop = async (): Promise<unknown> => {
    try { return await request() } catch (error) {
      // A runtime that rejects the unknown method still ends through a signal from its verified Node.
      if (error instanceof RemoteHostsError && error.reason === 'REMOTE_RPC_REJECTED') {
        return terminateRemote(connection, host, home, release, endpoint.pid, signal)
      }
      throw error
    }
  }
  await stopRemote(connection, host, home, release, endpoint.pid, config.startupTimeoutMs ?? 60_000, signal, stop)
}

type Phase = (state: RemoteHostState, progress: RemoteHostProgress) => void

/** Deploy, start, authenticate, and synchronize one remote session.
 * @param session - connection-owned session state.
 * @param host - configured remote host.
 * @param config - local deployment limits and artifact root.
 * @param provider - local credential provider.
 * @param settings - local settings provider.
 * @param heartbeatIntervalMs - owner keepalive period armed after synchronization.
 * @param phase - publishes each deployment state with its bounded progress.
 * @returns whether the attached runtime runs the local artifact's release.
 */
export async function establish(
  session: HostSession, host: HostRecord, config: Config, provider: CredentialProvider, settings: SettingsProvider,
  heartbeatIntervalMs: number, phase: Phase,
): Promise<boolean> {
  const connection = session.connection
  const signal = AbortSignal.any([session.controller.signal, connection.signal])
  const home = remoteHome(host.platform, await connection.realpath('.', signal), host.dshHome)
  const timeoutMs = config.startupTimeoutMs ?? 60_000
  phase('deploying', { phase: 'checking-artifact', current: 0, total: 1 })
  const artifact = await inspectArtifact(config.artifactsRoot, host.platform, host.architecture)
  signal.throwIfAborted()
  const release = await deploy(connection, host, home, artifact, signal, (progress) => { phase('deploying', progress) })
  phase('deploying', { phase: 'authorizing', current: 1, total: 1 })
  const keys = await identity(provider, host.id)
  const grant = await bootstrapGrant(connection, host, home, release,
    { name: grantName(host.id), publicKey: keys.publicKey, capabilities: COORDINATOR_CAPABILITIES }, signal)
  phase('deploying', { phase: 'starting', current: 1, total: 1 })
  let endpoint = await discovery(connection, host, home, release, signal)
  let live = endpoint !== undefined && await processAlive(connection, host, home, release, endpoint.pid, signal)
  let startupSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  if (!live) await startDetached(connection, host, home, release, startupSignal)
  let traded = false
  let current = false
  while (true) {
    startupSignal.throwIfAborted()
    if (!live) endpoint = await discovery(connection, host, home, release, startupSignal)
    if (endpoint !== undefined) {
      let processIsAlive = live
      if (!processIsAlive) processIsAlive = await processAlive(connection, host, home, release, endpoint.pid, startupSignal)
      if (processIsAlive) {
        // This app binds HTTP loopback; TLS deployments require explicit certificate trust integration.
        if (endpoint.protocol !== 'http:') throw new RemoteHostsError('UNSUPPORTED_ENDPOINT_TLS')
        phase('deploying', { phase: 'forwarding', current: 1, total: 1 })
        // The bridge serves hosts whose sshd prohibits TCP forwarding.
        const forward = await connection.forward('127.0.0.1', endpoint.port, startupSignal,
          { bridge: bridgeCommand(host.platform, release, home, endpoint.port) })
        const transport = new HostTransport(forward.port, grant, provider, host.id, signal, config.requestTimeoutMs ?? 30_000)
        try {
          const status = statusSchema.parse(await transport.rpc('status', {}, startupSignal))
          if (status.bootId !== endpoint.bootId || status.platform !== host.platform || status.arch !== host.architecture) {
            throw new RemoteHostsError('ENDPOINT_IDENTITY_MISMATCH')
          }
          const state = releaseState(status, artifact.digest)
          if (!traded && state === 'stale' && status.busy === false) {
            // An idle runtime on a superseded release is traded for the local one before attaching.
            phase('deploying', { phase: 'restarting', current: 1, total: 1 })
            await stopRuntime(connection, host, { home, release, endpoint }, config, signal,
              () => transport.rpc('shutdown', {}, startupSignal))
            await forward.close()
            phase('deploying', { phase: 'cleaning', current: 1, total: 1 })
            await cleanReleases(connection, host, home, release, artifact.digest, signal)
            live = false
            traded = true
            endpoint = undefined
            phase('deploying', { phase: 'starting', current: 1, total: 1 })
            await startDetached(connection, host, home, release, signal)
            startupSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
            continue
          }
          session.transport = transport
          session.forward = forward
          session.home = home
          session.release = release
          session.endpoint = endpoint
          current = state === 'current'
          break
        } catch (error) {
          await forward.close()
          if (live) throw error
          if (error instanceof RemoteHostsError && error.reason === 'ENDPOINT_IDENTITY_MISMATCH') throw error
        }
      }
    }
    /* v8 ignore next -- the deterministic fixture reaches the endpoint immediately; this is the real startup polling backoff. */
    await delay(200, undefined, { signal: startupSignal })
  }
  await bindReverse(session, host, signal)
  await syncSession(session, keys.aes, provider, settings, heartbeatIntervalMs, phase, signal)
  return current
}

/** Bind one remote loopback listener per configured reverse mapping; they live as long as the SSH connection. */
async function bindReverse(session: HostSession, host: HostRecord, signal: AbortSignal): Promise<void> {
  for (const mapping of host.reverseMappings) {
    const handle = await session.connection.reverse({ localHost: mapping.localHost, localPort: mapping.localPort }, signal)
    session.mappings.push({ ...mapping, remotePort: handle.port })
  }
}

/** Unlock, synchronize, and arm the owner heartbeat of an attached session. */
async function syncSession(
  session: HostSession, key: string, provider: CredentialProvider, settings: SettingsProvider,
  heartbeatIntervalMs: number, phase: Phase, signal: AbortSignal,
): Promise<void> {
  /* v8 ignore next -- `establish` attaches the transport before it synchronizes. */
  if (session.transport === undefined) throw new RemoteHostsError('NOT_CONNECTED')
  phase('deploying', { phase: 'synchronizing', current: 1, total: 1 })
  await session.transport.rpc('unlock', { key })
  await synchronize(session, provider, settings)
  session.beginOwnerHeartbeat(heartbeatIntervalMs)
  signal.throwIfAborted()
}

/** Restart an attached idle runtime into the locally installed artifact's release.
 * @param session - attached session; its transport, forward, and endpoint are replaced.
 * @param host - configured remote host.
 * @param config - local deployment limits and artifact root.
 * @param provider - local credential provider.
 * @param settings - local settings provider.
 * @param heartbeatIntervalMs - owner keepalive period of the attached session.
 * @param phase - publishes each deployment state with its bounded progress.
 * @returns whether the restarted runtime runs the local artifact's release.
 */
export async function upgrade(
  session: HostSession, host: HostRecord, config: Pick<Config, 'artifactsRoot' | 'startupTimeoutMs' | 'requestTimeoutMs'>, provider: CredentialProvider,
  settings: SettingsProvider, heartbeatIntervalMs: number, phase: Phase,
): Promise<boolean> {
  const connection = session.connection
  const transport = session.transport
  const { home, release: running, endpoint, forward } = session
  if (transport === undefined || home === undefined || running === undefined || endpoint === undefined) throw new RemoteHostsError('NOT_CONNECTED')
  const signal = AbortSignal.any([session.controller.signal, connection.signal])
  const status = statusSchema.parse(await transport.rpc('status', {}, signal))
  const artifact = await inspectArtifact(config.artifactsRoot, host.platform, host.architecture)
  if (releaseState(status, artifact.digest) === 'current') return true
  // A legacy runtime reports no activity; the explicit request accepts interrupting it.
  if (status.busy) throw new RemoteHostsError('REMOTE_BUSY')
  phase('deploying', { phase: 'restarting', current: 1, total: 1 })
  await stopRuntime(connection, host, { home, release: running, endpoint }, config, signal, () => transport.rpc('shutdown', {}, signal))
  await forward?.close()
  delete session.forward
  const release = await deploy(connection, host, home, artifact, signal, (progress) => { phase('deploying', progress) })
  phase('deploying', { phase: 'cleaning', current: 1, total: 1 })
  await cleanReleases(connection, host, home, release, artifact.digest, signal)
  phase('deploying', { phase: 'starting', current: 1, total: 1 })
  const startupSignal = AbortSignal.any([signal, AbortSignal.timeout(config.startupTimeoutMs ?? 60_000)])
  await startDetached(connection, host, home, release, startupSignal)
  const keys = await identity(provider, host.id)
  const grant = await bootstrapGrant(connection, host, home, release,
    { name: grantName(host.id), publicKey: keys.publicKey, capabilities: COORDINATOR_CAPABILITIES }, signal)
  while (true) {
    startupSignal.throwIfAborted()
    const discovered = await discovery(connection, host, home, release, startupSignal)
    if (discovered === undefined || !await processAlive(connection, host, home, release, discovered.pid, startupSignal)) {
      /* v8 ignore next -- the deterministic fixture finds the restarted endpoint at once; this is the startup polling backoff. */
      await delay(200, undefined, { signal: startupSignal })
      continue
    }
    if (discovered.protocol !== 'http:') throw new RemoteHostsError('UNSUPPORTED_ENDPOINT_TLS')
    const opened = await connection.forward('127.0.0.1', discovered.port, startupSignal,
      { bridge: bridgeCommand(host.platform, release, home, discovered.port) })
    const next = new HostTransport(opened.port, grant, provider, host.id, signal, config.requestTimeoutMs ?? 30_000)
    const attached = statusSchema.parse(await next.rpc('status', {}, startupSignal).catch(async (error: unknown) => {
      await opened.close()
      throw error
    }))
    if (attached.bootId !== discovered.bootId || attached.platform !== host.platform || attached.arch !== host.architecture) {
      await opened.close()
      throw new RemoteHostsError('ENDPOINT_IDENTITY_MISMATCH')
    }
    session.transport = next
    session.forward = opened
    session.release = release
    session.endpoint = discovered
    break
  }
  await syncSession(session, keys.aes, provider, settings, heartbeatIntervalMs, phase, signal)
  return releaseState(statusSchema.parse(await session.transport.rpc('status', {}, signal)), artifact.digest) === 'current'
}

/** Synchronize complete credentials and model/search settings to a connected host.
 * @param session - connected host session.
 * @param provider - local credential provider.
 * @param settings - local settings provider.
 */
export async function synchronize(session: HostSession, provider: CredentialProvider, settings: SettingsProvider): Promise<void> {
  if (session.transport === undefined) throw new RemoteHostsError('NOT_CONNECTED')
  const snapshot = await buildSnapshot(settings, provider, session.mappings)
  await session.transport.rpc('replaceCredentials', { snapshot: snapshot.credentials })
  await session.transport.rpc('syncSettings', { snapshot: snapshot.settings })
}
