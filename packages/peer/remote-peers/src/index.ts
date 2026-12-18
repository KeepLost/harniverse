/**
 * Remote-peer pairing service (`ctx.remotePeers`): connects a configured remote
 * host on demand, bootstraps this home's peer Grant on the runtime the
 * coordinator session reaches, and records that runtime as a `remote-host`
 * peer target the `peer` tool addresses by the host's name. Agent presets
 * mount the `remote_host` tool that manages those hosts from `./tool`; a
 * composition without presets asks this service to register it. The
 * coordinator session is the trust anchor: an SSH host-key pin and a runtime
 * the coordinator deployed itself, so no invitation is exchanged.
 * @module @deepseek-ai/dsh-remote-peers
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  ensureInstanceIdentity,
  peerGrantName,
  PEER_CAPABILITY,
  PeerError,
} from '@deepseek-ai/dsh-peer-protocol'
import type { PeerInstanceId, PeerTarget, PeerTransport } from '@deepseek-ai/dsh-peer-protocol'
import { ensurePeerIdentityKey, pairWithGrant, readPeerTargets, remoteHostIdOf, writePeerTargets } from '@deepseek-ai/dsh-peer-client'
import { RemoteHostsError } from '@deepseek-ai/dsh-remote-hosts'
import type {} from '@deepseek-ai/dsh-remote-hosts'
import type { RemoteHostId, RemoteHostsProvider, RemoteHostView, SshConfigHost } from '@deepseek-ai/dsh-remote-hosts'
import { RemotePeersError } from './errors.ts'
import { registerRemoteHostTool } from './tool.ts'
import type { RemotePeerView, RemotePeersConfig, RemotePeersProvider } from './types.ts'

export type * from './types.ts'
export { RemotePeersError, type RemotePeersErrorReason } from './errors.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { remotePeers: RemotePeersProvider }
}

/** One resolved remote host: its coordinator view beside the target record addressed as it. */
type Pairing = { host: RemoteHostView; target: PeerTarget }

/** One stored target whose calls a remote-hosts coordinator session carries. */
type RemoteHostTarget = PeerTarget & { transport: Extract<PeerTransport, { kind: 'remote-host' }> }

/** Whether one stored target is carried by a remote-hosts coordinator session.
 * @param target - stored target record.
 * @returns whether the target names a remote-hosts record.
 */
function isRemoteHostTarget(target: PeerTarget): target is RemoteHostTarget {
  return target.transport.kind === 'remote-host'
}

/** Project one coordinator view onto the secret-free consumer view.
 * @param host - coordinator view of the remote-hosts record.
 * @param paired - instance identity of the host's active pairing, when it holds one; absent when it holds none.
 * @param state - connection state to report; defaults to the coordinator's.
 * @returns the consumer view.
 */
function viewOf(host: RemoteHostView, paired?: PeerInstanceId, state = host.state): RemotePeerView {
  return {
    id: host.id,
    name: host.name,
    platform: host.platform,
    architecture: host.architecture,
    state,
    ...(host.error === undefined ? {} : { error: host.error }),
    ...(host.progress === undefined ? {} : { progress: host.progress }),
    ...(paired === undefined ? {} : { instanceId: paired }),
  }
}

/**
 * Remote-peer pairing service; the target store file is the authority for recorded pairings.
 * A host whose active pairing holds a closed link is refused with `PEER_LINK_CLOSED` before any dial, deployment,
 * Grant bootstrap, or hello: a closed link never reopens, and only a new link both endpoints sign restores the pairing.
 * The coordinator is resolved per call rather than injected: a static injection would hold the
 * service, and every tool that needs it, back until the coordinator's own asynchronous
 * dependencies activate, so a session created at boot would miss the tool.
 */
export class RemotePeers extends Service implements RemotePeersProvider {

  static Config: z<RemotePeersConfig> = z.object({
    dshHome: z.string(),
    registerTool: z.boolean().default(false),
    toolName: z.string().default('remote_host'),
    allowAdopt: z.boolean().default(false),
    pairTimeoutMs: z.natural().min(1_000).max(120_000).default(30_000),
  })

  private readonly home: string
  private readonly registerTool: boolean
  private readonly toolName: string
  private readonly allowAdopt: boolean
  private readonly pairTimeoutMs: number
  /** Grant identities this process bootstrapped, keyed by host and the session origin that reached the runtime. */
  private readonly bootstrapped = new Map<string, string>()
  /** Pairing in flight per host, so concurrent resolutions share one connect and one hello. */
  private readonly pending = new Map<RemoteHostId, Promise<Pairing>>()

  constructor(ctx: Context, config: RemotePeersConfig = {}) {
    super(ctx, 'remotePeers')
    this.home = resolveDshHome(config.dshHome)
    // The exported Config schema (schemastery) has already filled the defaulted
    // fields in every Loader mount; the assertion records that resolution.
    const resolved = config as RemotePeersConfig & Required<Pick<RemotePeersConfig, 'registerTool' | 'toolName' | 'allowAdopt' | 'pairTimeoutMs'>>
    this.registerTool = resolved.registerTool
    this.toolName = resolved.toolName
    this.allowAdopt = resolved.allowAdopt
    this.pairTimeoutMs = resolved.pairTimeoutMs
  }

  *[Service.init](): Generator<() => Promise<void>, void, void> {
    // The service answers its Consumers from the first tick; nothing below gates its availability.
    yield () => {
      this.bootstrapped.clear()
      this.pending.clear()
      return Promise.resolve()
    }
    if (this.registerTool) {
      // A composition without agent presets takes the tool at host scope, in the scope that holds the registries.
      this.ctx.inject(['tools', 'systemPrompt'], (scoped) => { registerRemoteHostTool(scoped, this, this.toolName) })
    }
    // A Grant an earlier process bootstrapped stays revocable: name it for the coordinator as
    // soon as one is reachable, and again after a coordinator reload.
    this.ctx.inject(['remoteHosts'], (scoped) => { void this.nameCompanions(scoped.remoteHosts) })
  }

  /** Name every recorded companion Grant for a reachable coordinator; an unusable record is logged and skipped.
   * @param coordinator - the coordinator the scope resolved.
   */
  private async nameCompanions(coordinator: RemoteHostsProvider): Promise<void> {
    for (const target of await this.storedTargets()) {
      try {
        coordinator.companions(remoteHostIdOf(target.transport.host), [target.grantName])
      } catch (error) {
        this.ctx.logger('remote-peers').warn('unusable pairing record left unnamed: %s', String(error))
      }
    }
  }

  /** Resolve the remote-hosts coordinator of this composition.
   * @returns the coordinator.
   * @throws a {@link RemotePeersError} with `COORDINATOR_UNAVAILABLE` when the composition serves none.
   */
  private coordinator(): RemoteHostsProvider {
    const coordinator = this.ctx.get('remoteHosts')
    if (coordinator === undefined) throw new RemotePeersError('COORDINATOR_UNAVAILABLE', 'remoteHosts')
    return coordinator
  }

  /** @inheritdoc */
  async list(): Promise<RemotePeerView[]> {
    const targets = await this.storedTargets()
    const views = await this.coordinator().list()
    return views.map(host => viewOf(host, targets.find(target => target.transport.host === host.id)?.targetInstanceId))
  }

  /** @inheritdoc */
  async resolve(selector: string): Promise<PeerTarget> {
    return (await this.pairing(selector)).target
  }

  /** @inheritdoc */
  async connect(selector: string): Promise<RemotePeerView> {
    const { host, target } = await this.pairing(selector)
    return viewOf(host, target.targetInstanceId, 'connected')
  }

  /** @inheritdoc */
  async disconnect(selector: string): Promise<RemotePeerView> {
    const host = await this.host(selector)
    await this.coordinated(host, () => this.coordinator().disconnect(host.id))
    return viewOf(host, undefined, 'offline')
  }

  /** @inheritdoc */
  async aliases(): Promise<SshConfigHost[]> {
    return await this.coordinator().listSshConfigHosts()
  }

  /** @inheritdoc */
  async adopt(alias: string, name?: string): Promise<RemotePeerView> {
    if (!this.allowAdopt) throw new RemotePeersError('ADOPTION_DISABLED', alias)
    const record = (await this.aliases()).find(entry => entry.alias === alias)
    if (record === undefined) throw new RemotePeersError('ALIAS_NOT_FOUND', alias)
    // The coordinator's connectivity test takes an explicit key file; an agent-only alias is added through the management view.
    const keyPath = record.identityFiles[0]
    if (keyPath === undefined) throw new RemotePeersError('ALIAS_NEEDS_IDENTITY_FILE', alias)
    const coordinator = this.coordinator()
    const probe = await coordinator.verify({
      host: record.host, port: record.port, username: record.username, secrets: { kind: 'key', privateKeyPath: keyPath },
    })
    const host = await coordinator.upsert({
      name: name ?? alias, host: record.host, port: record.port, username: record.username,
      fingerprint: probe.fingerprint, platform: probe.platform, architecture: probe.architecture,
      authentication: { kind: 'key', keyPath },
      // A jump host is resolved by the system OpenSSH client alone.
      ...(record.proxyJump === undefined ? {} : { transport: 'openssh' as const, proxyJump: record.proxyJump }),
    })
    return viewOf(host)
  }

  /** Connect a host on demand and pair this home with its runtime; concurrent requests share one attempt.
   * @param selector - remote-hosts record name or exact identity.
   * @returns the host's coordinator view and the active target record addressed as it.
   */
  private async pairing(selector: string): Promise<Pairing> {
    const host = await this.host(selector)
    let pending = this.pending.get(host.id)
    if (pending === undefined) {
      pending = this.pair(host).finally(() => { this.pending.delete(host.id) })
      this.pending.set(host.id, pending)
    }
    return await pending
  }

  /** Connect a host whose session is not live, then pair this home with the runtime its session reaches.
   * A host whose stored pairing holds a closed link is refused before anything dials toward it.
   * @param host - coordinator view of the remote-hosts record.
   * @returns the coordinator view beside the active target record addressed as that host.
   * @throws a {@link PeerError} with `PEER_LINK_CLOSED` when an active pairing of the host carries a closed link.
   */
  private async pair(host: RemoteHostView): Promise<Pairing> {
    await this.refuseClosedLink(host)
    const live = (await this.coordinator().list()).find(view => view.id === host.id)
    if (live?.state !== 'connected') {
      await this.coordinated(host, () => this.coordinator().connect({ id: host.id }))
    }
    const origin = await this.coordinated(host, () => this.coordinator().origin(host.id))
    const grantName = peerGrantName((await ensureInstanceIdentity(this.home)).instanceId)
    const key = await ensurePeerIdentityKey(this.home)
    return { host, target: await this.admit(host, origin, grantName, key.publicKey) }
  }

  /**
   * Refuse a host whose active pairing holds a closed link: a closed link never reopens, and only a new link both
   * endpoints sign restores the pairing, which is never a side effect of a connect.
   * @param host - coordinator view of the remote-hosts record.
   * @throws a {@link PeerError} with `PEER_LINK_CLOSED` when an active pairing of the host carries a closed link.
   */
  private async refuseClosedLink(host: RemoteHostView): Promise<void> {
    const closed = (await this.storedTargets())
      .some(target => target.transport.host === host.id && target.link?.state === 'closed')
    if (closed) throw new PeerError('PEER_LINK_CLOSED')
  }

  /**
   * Run the challenge/hello exchange and persist the target, bootstrapping the
   * peer Grant once per session. One retry repairs a runtime whose home was
   * reset under the same SSH host or one that forgot the Grant.
   * @param host - coordinator view of the remote-hosts record.
   * @param origin - loopback origin of the coordinator session's forward.
   * @param grantName - conventional peer Grant name of this home.
   * @param publicKey - this home's peer identity public key.
   * @returns the active target record addressed as that host.
   */
  private async admit(host: RemoteHostView, origin: string, grantName: string, publicKey: string): Promise<PeerTarget> {
    const session = this.session(host.id, origin)
    let pinned = (await this.storedTargets()).find(target => target.transport.host === host.id)
    for (let attempt = 0; ; attempt++) {
      let grantId = this.bootstrapped.get(session)
      if (grantId === undefined) grantId = await this.bootstrap(host, origin, grantName, publicKey)
      try {
        const { target } = await pairWithGrant({
          ...(pinned === undefined ? {} : { instanceId: pinned.targetInstanceId }),
          displayName: host.name, grantName, grantId, home: this.home, origin,
          timeoutMs: this.pairTimeoutMs, transport: { kind: 'remote-host', host: host.id },
        })
        await this.dropStale(host.id, target.targetInstanceId)
        return target
      } catch (error) {
        // A Grant that just failed cannot serve this session again; the retry bootstraps a fresh one.
        this.bootstrapped.delete(session)
        if (attempt > 0) throw error
        /* v8 ignore next -- every pairing failure is a closed PeerError */
        if (!(error instanceof PeerError)) throw error
        if (error.reason === 'IDENTITY_MISMATCH' && pinned !== undefined) {
          // The coordinator session remains the trust anchor: the runtime's home was reset, so its earlier identity is gone.
          await this.dropStale(host.id, undefined)
          pinned = undefined
        } else if (error.reason !== 'EXCHANGE_FAILED') {
          throw error
        }
      }
    }
  }

  /** Ensure the runtime holds this home's peer Grant for the current session and remember its identity.
   * @param host - coordinator view of the remote-hosts record.
   * @param origin - loopback origin of the coordinator session's forward.
   * @param grantName - conventional peer Grant name of this home.
   * @param publicKey - this home's peer identity public key.
   * @returns the Grant identity on the runtime.
   */
  private async bootstrap(host: RemoteHostView, origin: string, grantName: string, publicKey: string): Promise<string> {
    const grantId = await this.coordinated(host, () => this.coordinator().grant(host.id, {
      name: grantName, publicKey, capabilities: [PEER_CAPABILITY],
    }))
    this.bootstrapped.set(this.session(host.id, origin), grantId)
    return grantId
  }

  /** Resolve one remote-hosts record by exact identity or unique exact name.
   * @param selector - record name or identity.
   * @returns the matching coordinator view.
   */
  private async host(selector: string): Promise<RemoteHostView> {
    const matches = (await this.coordinator().list()).filter(host => host.id === selector || host.name === selector)
    if (matches.length > 1) throw new RemotePeersError('AMBIGUOUS_HOST', selector)
    const [host] = matches
    if (host === undefined) throw new RemotePeersError('HOST_NOT_FOUND', selector)
    return host
  }

  /** Run one coordinator operation, naming the host in its closed diagnosis.
   * @param host - coordinator view of the remote-hosts record.
   * @param operation - coordinator call to run.
   * @returns the call's result.
   */
  private async coordinated<T>(host: RemoteHostView, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      if (error instanceof RemoteHostsError) throw new Error(`remote host ${JSON.stringify(host.name)}: ${error.message}`)
      throw error
    }
  }

  /** Forget every other active pairing with one host: a reset runtime left the earlier identity behind.
   * @param host - remote-hosts record identity.
   * @param kept - instance identity whose record stays; absent forgets them all.
   */
  private async dropStale(host: RemoteHostId, kept: PeerInstanceId | undefined): Promise<void> {
    const targets = await readPeerTargets(this.home)
    const stale = targets.filter(isRemoteHostTarget)
      .filter(target => target.transport.host === host && target.status === 'active' && target.targetInstanceId !== kept)
    if (stale.length > 0) await writePeerTargets(this.home, targets.filter(target => !stale.some(entry => entry === target)))
  }

  /** Active `remote-host` targets of every configured host; an unreadable store reads as empty.
   * @returns the target records in store order.
   */
  private async storedTargets(): Promise<RemoteHostTarget[]> {
    let targets: PeerTarget[]
    try {
      targets = await readPeerTargets(this.home)
    } catch (error) {
      this.ctx.logger('remote-peers').warn('target store unreadable: %s', String(error))
      return []
    }
    return targets.filter(isRemoteHostTarget)
      .filter(target => target.status === 'active')
  }

  private session(host: RemoteHostId, origin: string): string {
    return `${host}\n${origin}`
  }
}

export default RemotePeers
