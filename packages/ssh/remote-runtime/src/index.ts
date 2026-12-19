/** Locked-at-boot controls and local discovery for a process-owned remote Harness. */
import { randomUUID } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-authentication'
import { listAuthenticationGrants, revokeAuthenticationGrant } from '@deepseek-ai/dsh-authentication-local'
import { EncryptedCredentialProvider } from '@deepseek-ai/dsh-credentials-encrypted'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { readOrMintInstanceIdentity } from '@deepseek-ai/dsh-peer-protocol'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { JsonValue } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-terminal'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { publishEndpoint } from './endpoint.ts'
import { unlockLocally } from './local-key.ts'
import { syncSettings } from './settings.ts'
import type { RemoteRuntimeStatus } from './types.ts'

export type * from './types.ts'
export { SYNC_SETTINGS_NAMESPACES } from './settings.ts'

/** Endpoint discovery home; credentials use the same home in the server composition. */
export interface Config {
  /** Local home used for remote endpoint discovery and encrypted credentials. */
  dshHome?: string
  /** Exit an attached runtime after this long without an authenticated owner RPC (default 45s); a managed service arms none. */
  ownerlessExitMs?: number
  /** Keep serving running agents without an owner for at most this long, then exit anyway (default 24h). */
  ownerlessMaxMs?: number
  /** Digest of the running release, reported by `status` for the coordinator's upgrade decision. */
  release?: string
}

declare module '@deepseek-ai/cordis' {
  interface Context { remoteRuntime: RemoteRuntime }
  interface Events {
    /**
     * Emitted once per starvation episode when no owner RPC arrived within the
     * configured exit window and no agent is running; a later owner contact
     * re-arms the next one.
     * @mode emit
     */
    'remote-runtime/ownerless'(): void
    /**
     * Emitted after an authorized owner asked the runtime to stop.
     * @mode emit
     */
    'remote-runtime/shutdown'(): void
  }
}

/** Fixed lower bound for the watchdog tick; the effective tick is `ownerlessExitMs / 5`. */
const OWNERLESS_TICK_FLOOR_MS = 50
const RELEASE_DIGEST = /^[0-9a-f]{64}$/u
/** Grant names a coordinator derives from its local host identities, and the peer Grants it bootstraps beside them. */
const COORDINATOR_GRANT = /^(?:remote-host|peer)-[0-9a-f-]{36}$/u
/** The part of the host admission binding the runtime reads; it imports no network package for it. */
type HostLaunch = { readonly launch: 'free' | 'managed' | 'exception' }
/** Stable code of a managed service whose local key left its credentials locked. */
const LOCAL_CREDENTIALS_LOCKED = 'LOCAL_CREDENTIALS_LOCKED'

/** Remote control provider. Browser and SSH connections never own its decrypted lifetime. */
export class RemoteRuntime extends TypertRemoteService {
  static inject = ['credentials', 'settings', 'webServer', 'authentication', 'agents']
  static Config: z<Config> = z.object({ dshHome: z.string(), ownerlessExitMs: z.number(), ownerlessMaxMs: z.number(), release: z.string() })
  private readonly bootId = randomUUID()
  private readonly home: string
  private readonly ownerlessExitMs: number
  private readonly ownerlessMaxMs: number
  private readonly release: string | undefined
  /** Whether host admission launched this process as the managed instance of its account: no watchdog, local unlock. */
  private readonly managed: boolean
  /** Why a managed service could not open its credentials locally; while set, `assertUnlocked()` names `LOCAL_CREDENTIALS_LOCKED`
   * until the coordinator's next successful unlock clears it. */
  private localLock: string | undefined
  private settingsTail: Promise<void> = Promise.resolve()
  private stopped = false
  private ownerless = false
  private draining = false
  private instanceId: string | undefined
  private lastOwnerContact = Date.now()
  private watchdog?: NodeJS.Timeout

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'remoteRuntime')
    this.home = resolveDshHome(config.dshHome)
    this.ownerlessExitMs = config.ownerlessExitMs ?? 45_000
    this.ownerlessMaxMs = config.ownerlessMaxMs ?? 86_400_000
    for (const [name, value] of [['ownerlessExitMs', this.ownerlessExitMs], ['ownerlessMaxMs', this.ownerlessMaxMs]] as const) {
      if (!Number.isSafeInteger(value) || value < OWNERLESS_TICK_FLOOR_MS * 5 || value > 2_147_483_647) {
        throw new Error(`remote-runtime: ${name} must be a safe integer between 250 and 2147483647`)
      }
    }
    if (this.ownerlessMaxMs < this.ownerlessExitMs) {
      throw new Error('remote-runtime: ownerlessMaxMs must not be shorter than ownerlessExitMs')
    }
    if (config.release !== undefined && !RELEASE_DIGEST.test(config.release)) {
      throw new Error('remote-runtime: release must be a lowercase sha256 digest')
    }
    this.release = config.release
    if (!(ctx.credentials instanceof EncryptedCredentialProvider)) {
      throw new Error('remote-runtime: ctx.credentials must be EncryptedCredentialProvider')
    }
    if (ctx.webServer.host !== '127.0.0.1') throw new Error('remote-runtime: listener must bind strictly to 127.0.0.1')
    if (ctx.authentication.mode !== 'authenticated') throw new Error('remote-runtime: authentication is required')
    ctx.agents.registerAdmission(() => { this.assertUnlocked() })
    this.managed = (ctx.get('networkHost') as HostLaunch | undefined)?.launch === 'managed'
  }

  async* [Service.init](): AsyncGenerator<() => Promise<void>, void, void> {
    yield async () => { this.stopped = true; clearInterval(this.watchdog); await this.settingsTail }
    this.instanceId = (await readOrMintInstanceIdentity(this.home)).instanceId
    if (this.managed) {
      await this.unlockLocal()
    } else {
      const tick = Math.max(OWNERLESS_TICK_FLOOR_MS, Math.floor(this.ownerlessExitMs / 5))
      const watchdog: NodeJS.Timeout = setInterval(() => { this.checkOwner() }, tick)
      watchdog.unref()
      this.watchdog = watchdog
    }
    const server = this.ctx.webServer
    yield await publishEndpoint(this.home, {
      version: 1, host: '127.0.0.1', port: server.port, protocol: server.protocol,
      pid: process.pid, bootId: this.bootId,
    })
  }

  /** Report lock state, agent activity, release, and process identity without credential names or values.
   * @returns the current runtime status.
   */
  @Remote({ requiredCapability: 'harniverse.observe' })
  status(): RemoteRuntimeStatus {
    this.touch()
    return { locked: this.provider().status().locked, bootId: this.bootId, platform: process.platform, arch: process.arch,
      busy: this.busy(), ...(this.release === undefined ? {} : { release: this.release }),
      /* v8 ignore next -- the instance is read before the service serves its first status */
      ...(this.instanceId === undefined ? {} : { instanceId: this.instanceId }) }
  }

  /** Forget one coordinator grant of this home, so its holder can no longer authenticate here.
   * @param name - deterministic `remote-host-<id>` coordinator grant name, or the `peer-<instanceId>` name of a grant it bootstrapped.
   * @returns whether a grant existed and was revoked.
   */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async revokeGrant(name: string): Promise<boolean> {
    this.touch()
    if (!COORDINATOR_GRANT.test(name)) throw new Error('remote-runtime: revokeGrant accepts coordinator grant names only')
    const grant = (await listAuthenticationGrants({ dshHome: this.home })).find(item => item.name === name)
    if (grant === undefined) return false
    await revokeAuthenticationGrant(grant.id, { dshHome: this.home })
    return true
  }

  /** Ask the composing app to stop through its graceful path once this response is on the wire. */
  @Remote({ requiredCapability: 'harniverse.administer' })
  shutdown(): void {
    this.touch()
    queueMicrotask(() => { if (!this.stopped) this.ctx.emit('remote-runtime/shutdown') })
  }

  /** Adopt the coordinator's session key: a repeat is a no-op, a different key takes over the stored mirror.
   * @param key - canonical base64url encoding of 32 random bytes from the local authority.
   */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async unlock(key: string): Promise<void> {
    this.touch()
    await this.provider().takeover(key)
    this.localLock = undefined
  }

  /** Replace the complete encrypted credential map.
   * @param snapshot - complete credential map; omitted references are deleted.
   */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async replaceCredentials(snapshot: Record<string, string>): Promise<void> {
    this.touch()
    this.assertUnlocked()
    await this.provider().replace(snapshot)
  }

  /** Replace the complete model and search settings snapshot.
   * @param snapshot - complete model/search user sections; omitted registered sections reset.
   */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async syncSettings(snapshot: Record<string, JsonValue>): Promise<void> {
    this.touch()
    this.assertUnlocked()
    const detached = structuredClone(snapshot)
    const operation = this.settingsTail.then(async () => {
      this.assertUnlocked()
      await syncSettings(this.ctx.settings, detached)
    })
    this.settingsTail = operation.catch(() => {}) // Keep later snapshots usable after a rejected write.
    await operation
  }

  /** Synchronous admission check for same-process consumers; never waits for a connection. */
  assertUnlocked(): void {
    if (!this.provider().status().locked) return
    throw new Error(this.localLock === undefined
      ? 'remote-runtime: locked; reconnect and unlock before admitting agents'
      : `remote-runtime: ${LOCAL_CREDENTIALS_LOCKED}; ${this.localLock}`)
  }

  /** Boot a managed service from its local key file; any failure leaves it locked and reports the reason once. */
  private async unlockLocal(): Promise<void> {
    const reason = await unlockLocally(this.provider(), process.env)
    if (reason === undefined) return
    this.localLock = reason
    this.ctx.logger.warn(`remote-runtime: ${LOCAL_CREDENTIALS_LOCKED}; ${reason}`)
  }

  /** Refresh the owner-liveness lease; every authenticated Remote call re-arms the watchdog. */
  private touch(): void {
    this.ownerless = false
    this.draining = false
    this.lastOwnerContact = Date.now()
  }

  /** Whether any live agent runs a turn, holds pending input, or owns a live terminal. */
  private busy(): boolean {
    const terminals = this.ctx.get('terminals')
    return this.ctx.agents.list().some(agent => agent.status === 'running' || agent.inbox.hasPending
      || terminals?.hasOwnerActivity(agent) === true)
  }

  /** Whether any live agent runs a turn or holds pending input that an absent owner started. */
  private active(): boolean {
    return this.ctx.agents.list().some(agent => agent.status === 'running' || agent.inbox.hasPending)
  }

  /** Signal one starvation episode once no agent needs the runtime; a later owner contact re-arms the next one. */
  private checkOwner(): void {
    if (this.stopped || this.ownerless) return
    const starved = Date.now() - this.lastOwnerContact
    if (starved <= this.ownerlessExitMs) return
    if (this.active() && starved <= this.ownerlessMaxMs) {
      if (!this.draining) {
        this.draining = true
        this.ctx.logger.warn('remote-runtime: owner absent; keeping the runtime alive while agents run, at most %dms', this.ownerlessMaxMs)
      }
      return
    }
    this.ownerless = true
    this.ctx.logger.warn('remote-runtime: no owner contact for %dms; signaling ownerless', this.ownerlessExitMs)
    this.ctx.emit('remote-runtime/ownerless')
  }

  private provider(): EncryptedCredentialProvider {
    if (this.stopped) throw new Error('remote-runtime: disposed')
    const provider = this.ctx.credentials
    /* v8 ignore next -- the injected service is type-checked by construction; this is a defensive topology fence. */
    if (!(provider instanceof EncryptedCredentialProvider)) throw new Error('remote-runtime: encrypted provider unavailable')
    return provider
  }
}

export default RemoteRuntime
