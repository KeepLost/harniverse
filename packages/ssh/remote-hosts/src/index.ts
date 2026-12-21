/** Local authoritative registry and SSH deployment provider; Remote consumers manage it on the local host. */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-settings'
import type { RemoteHostSshConnection } from '@deepseek-ai/dsh-remote-hosts-ssh'
// Side-effect type import: resolves `ctx.get('directoryPicker')` for the key-file and artifact picking interactions.
import type {} from '@deepseek-ai/dsh-host-directory-picker'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { enrollBirth, NetworkError } from '@deepseek-ai/dsh-network-governance'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { attachmentOf, birthPlan, homeIdentityKey, rootOf, slotPortOf } from './birth.ts'
import { HostRegistry } from './registry.ts'
import { authentication, resolveKeySecrets, storeAuthentication } from './secrets.ts'
import { detect } from './detect.ts'
import { detectCommand } from './platform.ts'
import { listKeyDirectory } from './keyfiles.ts'
import { bootstrapGrant, isDeployed } from './deploy.ts'
import { establish, HostSession, synchronize, upgrade } from './session.ts'
import { installArtifact } from './install.ts'
import { listSshConfigHosts } from './sshconfig.ts'
import { absolutePath, authSecrets, companionNamesSchema, connectSchema, grantInputSchema, installArtifactSchema, listKeyFilesSchema, parseCreateChild, parseHostInput, remoteHostId, RemoteHostsError, upsertSchema, verifySchema } from './validation.ts'
import { grantName, type ActiveReverseMapping, type Config, type ConnectHostInput, type ConnectivityResult, type CreateChildInput, type CreateChildResult, type GrantBootstrapInput, type HostRecord, type InstalledArtifact, type InstallArtifactInput, type KeyFileListing, type KeyFilePicker, type ListKeyFilesInput, type PickKeyFileResult, type RemoteHostId, type RemoteHostsProvider, type RemoteHostState, type RemoteHostView, type SshConfigHost, type UpsertHostInput, type VerifyHostInput, type RemoteHostProgress } from './types.ts'

export type * from './types.ts'
export { remoteHostId, RemoteHostsError, RemoteHostRefused } from './validation.ts'
declare module '@deepseek-ai/cordis' { interface Context { remoteHosts: RemoteHostsProvider } }

/** Delays before successive reconnect attempts after a lost established connection. */
const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 60_000, 60_000, 60_000, 60_000]
/** Failures worth another attempt: the transport could not be re-established. Deployment and login problems do not retry. */
const RETRYABLE = new Set(['CONNECT_FAILED'])

type State = { state: RemoteHostState; error?: string; progress?: RemoteHostProgress; updateAvailable?: boolean }
type Reconnect = { controller: AbortController; done: Promise<void> }
/** The login half of an explicit connect request; a reconnect carries none. */
type Login = Pick<ConnectHostInput, 'storeCredentials'> & { secrets?: unknown }

/** Service Definition + Provider. Typert management and trusted proxy plugins are Consumers. */
export class RemoteHosts extends TypertRemoteService implements RemoteHostsProvider {
  static inject = ['remoteHostSsh', 'credentials', 'settings']
  static Config: z<Config> = z.object({ dshHome: z.string(), artifactsRoot: z.string().required(),
    startupTimeoutMs: z.natural().min(1).max(2147483647).default(60_000),
    requestTimeoutMs: z.natural().min(1).max(2147483647).default(30_000),
    heartbeatIntervalMs: z.natural().min(1).max(2147483647).default(10_000),
    reconnectDelaysMs: z.array(z.natural().min(1).max(2147483647)).min(1).max(32).default(RECONNECT_DELAYS_MS) })
  private readonly registry: HostRegistry
  private readonly ready: Promise<void>
  private readonly states = new Map<RemoteHostId, State>()
  private readonly sessions = new Map<RemoteHostId, HostSession>()
  private readonly attempts = new Map<RemoteHostId, AbortController>()
  private readonly queues = new Map<RemoteHostId, Promise<unknown>>()
  private readonly connects = new Map<RemoteHostId, Promise<RemoteHostView>>()
  private readonly reconnects = new Map<RemoteHostId, Reconnect>()
  /** Remote Grant names `grant` or `companions` registered per host; `revoke` forgets them beside the coordinator Grant. */
  private readonly companionGrants = new Map<RemoteHostId, Set<string>>()
  private readonly lifetime = new AbortController()
  private readonly verifications = new Set<Promise<unknown>>()
  private readonly heartbeatIntervalMs: number
  private readonly reconnectDelaysMs: readonly number[]
  /** The resolved Harness home this coordinator serves: its registry and its identity key live here. */
  private readonly home: string

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'remoteHosts')
    if (!isAbsolute(config.artifactsRoot)) throw new RemoteHostsError('ARTIFACT_ROOT_NOT_ABSOLUTE')
    for (const timeout of [config.startupTimeoutMs, config.requestTimeoutMs, config.heartbeatIntervalMs]) {
      if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647)) throw new RemoteHostsError('INVALID_TIMEOUT')
    }
    this.reconnectDelaysMs = config.reconnectDelaysMs ?? RECONNECT_DELAYS_MS
    if (this.reconnectDelaysMs.length < 1 || this.reconnectDelaysMs.length > 32
      || this.reconnectDelaysMs.some(delay => !Number.isSafeInteger(delay) || delay < 1 || delay > 2147483647)) {
      throw new RemoteHostsError('INVALID_TIMEOUT')
    }
    this.home = resolveDshHome(config.dshHome)
    this.registry = new HostRegistry(this.home)
    this.heartbeatIntervalMs = config.heartbeatIntervalMs ?? 10_000
    this.ready = this.registry.load()
  }

  async* [Service.init](): AsyncGenerator<() => Promise<void>, void, void> {
    yield async () => {
      this.lifetime.abort()
      for (const reconnect of this.reconnects.values()) reconnect.controller.abort()
      for (const attempt of this.attempts.values()) attempt.abort()
      for (const session of this.sessions.values()) session.controller.abort()
      await Promise.allSettled([...this.queues.values(), ...this.verifications, ...[...this.reconnects.values()].map(item => item.done)])
      await Promise.all([...this.sessions.values()].map(session => session.dispose()))
      this.sessions.clear()
    }
    await this.ready
  }

  /** @returns nonsecret records and local connection states; poll for progress. */
  @Remote({ requiredCapability: 'harniverse.observe' })
  async list(): Promise<RemoteHostView[]> {
    await this.ready
    return this.registry.list().map(host => this.view(host))
  }

  /** @param input - complete host replacement and optionally explicitly stored login secrets. @returns safe committed record. */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async upsert(input: UpsertHostInput): Promise<RemoteHostView> {
    const parsed = this.validate(() => upsertSchema.parse(input))
    const id = remoteHostId(parsed.id ?? randomUUID())
    return this.serial(id, async () => {
      if (parsed.id !== undefined) this.registry.get(id)
      // A reconnecting host owns its record's login until it settles or is disconnected.
      if (this.sessions.has(id) || this.reconnects.has(id)) throw new RemoteHostsError('DISCONNECT_BEFORE_EDIT')
      const { secrets, storeCredentials, id: _id, ...fields } = parsed
      let record: HostRecord = { ...parseHostInput(fields), id }
      if (secrets !== undefined) {
        if (!storeCredentials) throw new RemoteHostsError('EPHEMERAL_SECRETS_REQUIRE_CONNECT')
        record = await storeAuthentication(this.ctx.credentials, record, authSecrets(secrets))
      }
      await this.registry.put(record)
      this.states.set(id, { state: 'offline' })
      return this.view(record)
    })
  }

  /** @param id - host to forget locally; remote storage and processes survive. */
  @Remote({ requiredCapability: 'harniverse.administer', exportName: 'removeHost' })
  async remove(id: RemoteHostId): Promise<void> {
    id = this.validate(() => remoteHostId(id))
    this.settle(id)
    await this.serial(id, async () => {
      this.registry.get(id)
      await this.close(id)
      await this.registry.remove(id)
      this.states.delete(id)
    })
  }

  /** @param input - SSH target and explicit credentials. @returns what a successful authenticated test proved about the target. */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async verify(input: VerifyHostInput): Promise<ConnectivityResult> {
    const target = this.validate(() => verifySchema.parse(input))
    this.lifetime.signal.throwIfAborted()
    const operation = this.ctx.remoteHostSsh.verify({ host: target.host, username: target.username,
      ...(target.port === undefined ? {} : { port: target.port }) }, await resolveKeySecrets(authSecrets(target.secrets)),
    detectCommand(), this.lifetime.signal)
    this.verifications.add(operation)
    try {
      const { fingerprint, output } = await operation
      return { fingerprint, ...detect(output) }
    } catch (error) {
      // A reachable target on an unsupported platform is actionable; every other
      // failure stays the fixed connectivity-test diagnosis.
      if (error instanceof RemoteHostsError) throw error
      throw new RemoteHostsError('VERIFY_FAILED')
    } finally { this.verifications.delete(operation) }
  }

  /** The key-file interaction this host serves: the OS chooser when the operator sits at its display, else in-app browsing. */
  private keyFileInteraction(): 'native' | 'browse' {
    return this.ctx.get('directoryPicker')?.capability().kind === 'native' ? 'native' : 'browse'
  }

  /**
   * Reports the served key-file interaction so clients render the matching
   * affordance: `native` opens the host's own single-file chooser, `browse`
   * serves the in-app directory listing below.
   */
  @Remote({ requiredCapability: 'harniverse.observe' })
  keyFilePicker(): Promise<KeyFilePicker> {
    return Promise.resolve({ kind: this.keyFileInteraction() })
  }

  /**
   * List one host directory level for the in-app key browser.
   * @param input - host directory to list; absent starts at the operator's `~/.ssh`.
   * @returns one bounded level of directories and files.
   */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async listKeyFiles(input: ListKeyFilesInput): Promise<KeyFileListing> {
    return listKeyDirectory(this.validate(() => listKeyFilesSchema.parse(input)).path)
  }

  /** Opens the host's native key-file chooser seeded at `~/.ssh`. @returns the picked host-local path, or nothing when cancelled. */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async pickKeyFile(): Promise<PickKeyFileResult> {
    return this.pickHostFile('Select SSH Private Key', join(homedir(), '.ssh'))
  }

  /**
   * Opens the host's native file chooser seeded at the operator's downloads directory.
   * @returns the picked host-local path, or nothing when cancelled.
   */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async pickArtifactFile(): Promise<PickKeyFileResult> {
    return this.pickHostFile('Select remote-server artifact', join(homedir(), 'Downloads'))
  }

  private async pickHostFile(title: string, directory: string): Promise<PickKeyFileResult> {
    this.lifetime.signal.throwIfAborted()
    const capability = this.ctx.get('directoryPicker')?.capability()
    if (capability?.kind !== 'native') throw new RemoteHostsError('KEY_PICKER_UNAVAILABLE')
    let path: string | null
    try {
      // The adapters drop a start directory the host cannot access.
      path = await capability.pickFile(this.lifetime.signal, { title, defaultDirectory: directory })
    } catch {
      // A foreign failure never leaks chooser internals to the wire.
      throw new RemoteHostsError('KEY_PICKER_FAILED')
    }
    return path === null ? {} : { path }
  }

  /** @param input - stable identity and optional ephemeral login. @returns connected only after authenticated complete synchronization. */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async connect(input: ConnectHostInput): Promise<RemoteHostView> {
    const parsed = this.validate(() => connectSchema.parse(input))
    const id = remoteHostId(parsed.id)
    const existing = this.connects.get(id)
    if (existing !== undefined) return existing
    const controller = new AbortController()
    this.attempts.set(id, controller)
    const login: Login = { storeCredentials: parsed.storeCredentials, ...(parsed.secrets === undefined ? {} : { secrets: parsed.secrets }) }
    const operation = this.serial(id, () => this.dial(id, login, controller))
    this.connects.set(id, operation)
    try { return await operation } finally {
      this.attempts.delete(id)
      this.connects.delete(id)
    }
  }

  /** @param id - host whose SSH transport and forwards close; no remote shutdown is sent. */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async disconnect(id: RemoteHostId): Promise<void> {
    id = this.validate(() => remoteHostId(id))
    this.settle(id)
    await this.serial(id, async () => { this.registry.get(id); await this.close(id); this.states.set(id, { state: 'offline' }) })
  }

  /** @param id - connected host running another release than the local artifact. @returns the reconnected host view. */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async upgrade(id: RemoteHostId): Promise<RemoteHostView> {
    id = this.validate(() => remoteHostId(id))
    return this.serial(id, async () => {
      const host = this.registry.get(id)
      const session = this.sessions.get(id)
      if (session === undefined || this.states.get(id)?.state !== 'connected' || session.connection.signal.aborted) {
        throw new RemoteHostsError('NOT_CONNECTED')
      }
      const signal = AbortSignal.any([session.controller.signal, this.lifetime.signal])
      const phase = (state: RemoteHostState, progress: RemoteHostProgress) => { this.states.set(id, { state, progress }) }
      try {
        phase('deploying', { phase: 'restarting', current: 1, total: 1 })
        const current = await upgrade(session, host, this.config, this.ctx.credentials, this.ctx.settings,
          this.heartbeatIntervalMs, phase)
        signal.throwIfAborted()
        // The session's reverse mappings and heartbeat survived the restart.
        this.states.set(id, { state: 'connected', ...(!current ? { updateAvailable: true } : {}) })
        return this.view(host)
      } catch (error) {
        // A busy runtime keeps serving; its session stays attached for a later request.
        if (error instanceof RemoteHostsError && error.reason === 'REMOTE_BUSY') {
          this.states.set(id, { state: 'connected', updateAvailable: true })
          throw error
        }
        // A runtime stopped half-way leaves a session that cannot serve; the next connect finishes the trade.
        await this.close(id)
        const safe = this.sanitized(error, 'OPERATION_FAILED')
        this.states.set(id, { state: 'error', error: safe.message })
        throw safe
      }
    })
  }

  /** @param id - host whose coordinator and companion grants the remote runtime forgets; the session ends with them. */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async revoke(id: RemoteHostId): Promise<void> {
    id = this.validate(() => remoteHostId(id))
    // An attached session stays: its own authenticated request carries the revocation.
    this.reconnects.get(id)?.controller.abort()
    this.attempts.get(id)?.abort()
    await this.serial(id, async () => {
      const host = this.registry.get(id)
      let session = this.sessions.get(id)
      if (session === undefined || this.states.get(id)?.state !== 'connected' || session.connection.signal.aborted) {
        // A disconnected host is dialed with its stored login only to reach the remote registry.
        const controller = new AbortController()
        const signal = AbortSignal.any([controller.signal, this.lifetime.signal])
        let connection: RemoteHostSshConnection | undefined
        try {
          connection = await this.ctx.remoteHostSsh.open(host, await authentication(this.ctx.credentials, host), signal)
          // Nothing was ever deployed: there is no grant to forget and nothing to bootstrap.
          if (!await isDeployed(connection, host, signal)) return
        } catch (error) {
          await connection?.dispose()
          throw this.sanitized(error, 'CONNECT_FAILED')
        }
        // `dial` adopts the connection and disposes it when it fails.
        await this.dial(id, undefined, controller, connection)
        session = this.sessions.get(id)
      }
      const transport = session?.transport
      /* v8 ignore next -- `dial` attaches a transport before it resolves, exactly as a connected session carries one. */
      if (transport === undefined) throw new RemoteHostsError('NOT_CONNECTED')
      try {
        // Companion Grants go first: the coordinator Grant still authenticates these requests.
        for (const name of this.companionGrants.get(id) ?? []) await transport.rpc('revokeGrant', { name })
        await transport.rpc('revokeGrant', { name: grantName(host.id) })
        this.companionGrants.delete(id)
      } finally {
        // The grant authenticated this very session; nothing else could use it afterwards.
        await this.close(id)
        this.states.set(id, { state: 'offline' })
      }
    })
  }

  /**
   * Same-process proxy Consumer only.
   * @param id - connected host. @param path - same-origin /api path.
   * @param init - HTTP options. @returns authenticated response.
   */
  async request(id: RemoteHostId, path: string, init?: RequestInit): Promise<Response> {
    const session = await this.reachable(id)
    const transport = session.transport
    if (!transport) throw new RemoteHostsError('NOT_CONNECTED')
    try { return await transport.request(path, init) } catch { throw new RemoteHostsError('REQUEST_FAILED') }
  }

  /** Open one authenticated remote event WebSocket through the connected SSH forward. */
  async openWebSocket(id: RemoteHostId, path: string, signal?: AbortSignal): Promise<unknown> {
    const session = await this.reachable(id)
    if (!session.transport) throw new RemoteHostsError('NOT_CONNECTED')
    try { return await session.transport.openWebSocket(path, signal) } catch { throw new RemoteHostsError('REQUEST_FAILED') }
  }

  /** @inheritdoc */
  async origin(id: RemoteHostId): Promise<string> {
    const session = await this.reachable(this.validate(() => remoteHostId(id)))
    // `establish` attaches the forward before it attaches the transport that makes a session reachable.
    /* v8 ignore next -- a reachable session always carries its forward */
    if (!session.forward) throw new RemoteHostsError('NOT_CONNECTED')
    return `http://127.0.0.1:${String(session.forward.port)}`
  }

  /** @inheritdoc */
  async grant(id: RemoteHostId, input: GrantBootstrapInput): Promise<string> {
    const hostId = this.validate(() => remoteHostId(id))
    const grant = this.validate(() => grantInputSchema.parse(input))
    const session = await this.reachable(hostId)
    // `establish` resolves all three before it attaches the transport that makes a session reachable.
    /* v8 ignore next -- a reachable session always carries its connection, home, and release */
    if (!session.home || !session.release) throw new RemoteHostsError('NOT_CONNECTED')
    let grantId: string
    try {
      grantId = await bootstrapGrant(session.connection, this.registry.get(hostId), session.home, session.release, grant,
        this.lifetime.signal)
    } catch (error) {
      // A refused or failed script carries the closed command diagnosis; a transport failure keeps its class in the log only.
      throw this.sanitized(error, 'OPERATION_FAILED')
    }
    this.companionsOf(hostId).add(grant.name)
    return grantId
  }

  /** @inheritdoc */
  companions(id: RemoteHostId, names: readonly string[]): void {
    const hostId = this.validate(() => remoteHostId(id))
    for (const name of this.validate(() => companionNamesSchema.parse(names))) this.companionsOf(hostId).add(name)
  }

  private companionsOf(id: RemoteHostId): Set<string> {
    let names = this.companionGrants.get(id)
    if (names === undefined) {
      names = new Set<string>()
      this.companionGrants.set(id, names)
    }
    return names
  }

  /** Return the remote carrier identity observed by the last JSON response. */
  authentication(id: RemoteHostId): unknown {
    const session = this.connected(id)
    return session.transport?.authentication()
  }

  /** @param id - connected host. @returns explicit mapping ports for the runtime gateway Consumer. */
  reverseMappings(id: RemoteHostId): readonly ActiveReverseMapping[] { return structuredClone(this.connected(id).mappings) }

  /**
   * Birth a child instance under the account of one connected remote host, this home being the root of its network or
   * a node under it.
   * Nothing reaches the host before the request, the network, the connection, and this home's identity key are in hand.
   * SSH is only the carrier: the account's own host admission service takes the slot, carrying the root's control origin
   * when the authority reports one, the authority's root port submits `child.create` against it, and the service
   * activates the slot against that root-signed record. The command is recorded in the home's entry log through the
   * authority before anything is signed for it.
   * @param id - connected host whose SSH login is the account the child will run under.
   * @param input - the child, its account and home, the birth terms, and the initiation captured at the caller's entry.
   * @returns how the birth ended, beside the operation id the network holds it under.
   * @throws `RemoteHostsError` naming the cause: `INVALID_INPUT`, `HOST_NOT_FOUND`, `NOT_ROOT` when no network is
   *   registered here or it serves reads only, `NOT_CONNECTED`, `IDENTITY_UNAVAILABLE` when the home carries no readable
   *   EC identity key, `HOST_SLOT_FAILED` when the carrier's command failed outside a typed refusal, or
   *   `OPERATION_FAILED`. A typed refusal of the host service rejects with `RemoteHostRefused`, whose `rejection` is
   *   the host's own record. The authority's own refusal rejects under its reason, as `ENTRY_LOG_UNAVAILABLE` does a
   *   birth a local entry asked for while the entry log cannot hold its record: nothing is signed or reaches the host.
   */
  async createChild(id: RemoteHostId, input: CreateChildInput): Promise<CreateChildResult> {
    const hostId = this.validate(() => remoteHostId(id))
    const birth = this.validate(() => parseCreateChild(input))
    return this.serial(hostId, async () => {
      const host = this.registry.get(hostId)
      const root = rootOf(this.ctx.get('networkAuthority'))
      const session = await this.reachable(hostId)
      const attachment = attachmentOf(session)
      const plan = birthPlan(root, await homeIdentityKey(this.home), birth)
      const signal = AbortSignal.any([session.controller.signal, session.connection.signal, this.lifetime.signal])
      const slot = slotPortOf(session.connection, host, attachment.home, attachment.release, birth.hostAccountId, signal)
      const outcome = await enrollBirth(root.authority.rootPort(), slot, plan).catch((error: unknown) => {
        // The authority's refusal of the entry record is the birth's own refusal: nothing is signed or held to reconcile.
        if (error instanceof NetworkError) throw new RemoteHostsError(error.reason)
        // A sequence that rejects may leave a reservation held or a birth committed; the operation id reconciles either.
        const reason = error instanceof RemoteHostsError ? error.reason : 'OPERATION_FAILED'
        this.ctx.logger('remote-hosts').warn('a birth ended without an answer; reconcile under operation %s (%s)', plan.opId, reason)
        throw error
      })
      return { ...outcome, opId: plan.opId }
    })
  }

  /**
   * @param config - client configuration file; defaults to the operator's `~/.ssh/config`.
   * @returns its concrete aliases with their resolved connection fields.
   */
  @Remote({ requiredCapability: 'harniverse.observe' })
  async listSshConfigHosts(config?: string): Promise<SshConfigHost[]> {
    /* v8 ignore next -- the default resolves the operator's own configuration, which a hosted test must not read. */
    return listSshConfigHosts(config === undefined ? undefined : this.validate(() => absolutePath.parse(config)))
  }

  /** @param input - host-local artifact directory or archive. @returns the installed artifact's target, version, and digest. */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async installArtifact(input: InstallArtifactInput): Promise<InstalledArtifact> {
    const parsed = this.validate(() => installArtifactSchema.parse(input))
    this.lifetime.signal.throwIfAborted()
    return installArtifact(this.config.artifactsRoot, parsed.path)
  }

  /** Connect one host with its stored login, or the one-shot secrets of an explicit request.
   * @param id - host to connect.
   * @param login - login half of an explicit request, or undefined for a reconnect with stored credentials.
   * @param controller - owner of this attempt; aborting it closes every resource it created.
   * @param preopened - connection already established for this attempt, as `revoke` does.
   * @returns the connected host view.
   */
  private async dial(
    id: RemoteHostId, login: Login | undefined, controller: AbortController, preopened?: RemoteHostSshConnection,
  ): Promise<RemoteHostView> {
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal])
    let host = this.registry.get(id)
    try {
      signal.throwIfAborted()
      const submitted = login?.secrets === undefined ? undefined : this.validate(() => authSecrets(login.secrets))
      if (submitted !== undefined && submitted.kind !== host.authentication.kind) throw new RemoteHostsError('AUTH_KIND_MISMATCH')
      if (submitted !== undefined && login?.storeCredentials) {
        host = await storeAuthentication(this.ctx.credentials, host, submitted)
        await this.registry.put(host)
      }
      const current = this.sessions.get(id)
      if (current?.connection.signal.aborted) { await this.close(id) }
      else if (current !== undefined) {
        await synchronize(current, this.ctx.credentials, this.ctx.settings)
        signal.throwIfAborted()
        return this.view(host)
      }
      this.states.set(id, { state: 'connecting' })
      const secrets = submitted
      const connection = preopened ?? await this.ctx.remoteHostSsh.open(
        host, await authentication(this.ctx.credentials, host, secrets), signal)
      const session = new HostSession(connection, controller)
      this.sessions.set(id, session)
      connection.signal.addEventListener('abort', () => {
        if (this.sessions.get(id) !== session) return
        if (controller.signal.aborted) { this.states.set(id, { state: 'offline' }); return }
        // Only an established session reconnects; an establishment that fails keeps its own diagnosis below.
        if (this.states.get(id)?.state === 'connected') { void this.reconnect(id); return }
        this.states.set(id, { state: 'error', error: 'remote-hosts: CONNECTION_LOST' })
      }, { once: true })
      const currentRelease = await establish(session, host, this.config, this.ctx.credentials, this.ctx.settings,
        this.heartbeatIntervalMs, (state, progress) => { this.states.set(id, { state, progress }) })
      signal.throwIfAborted()
      this.states.set(id, { state: 'connected', ...(!currentRelease ? { updateAvailable: true } : {}) })
      return this.view(host)
    } catch (error) {
      const cancelled = signal.aborted
      await this.close(id)
      const safe = this.sanitized(error, 'CONNECT_FAILED')
      this.states.set(id, cancelled ? { state: 'offline' } : { state: 'error', error: safe.message })
      throw safe
    }
  }

  /** Retry a lost established connection with growing delays until it returns, is settled, or the attempt budget is spent. */
  private reconnect(id: RemoteHostId): Promise<void> {
    const running = this.reconnects.get(id)
    // A loop already waiting reconnects this loss too; the state must not claim a connection.
    if (running !== undefined) { this.states.set(id, { state: 'reconnecting' }); return running.done }
    const controller = new AbortController()
    const entry: Reconnect = { controller, done: Promise.resolve() }
    entry.done = (async () => {
      try {
        for (const delayMs of this.reconnectDelaysMs) {
          this.states.set(id, { state: 'reconnecting' })
          await delay(delayMs, undefined,
            { signal: AbortSignal.any([controller.signal, this.lifetime.signal]) })
          try {
            await this.connect({ id })
            // The connection that answered may be lost again before this loop resumes: an explicit connect
            // it joined, or a session dropped in the turn it answered. Only a live session ends the loop.
            if (!this.sessions.get(id)?.connection.signal.aborted) return
          } catch (error) {
            // A host that answers with a deployment or login problem will not answer differently next time.
            if (error instanceof RemoteHostsError && !RETRYABLE.has(error.reason)) throw error
          }
        }
        throw new RemoteHostsError('CONNECTION_LOST')
      } catch (error) {
        if (controller.signal.aborted || this.lifetime.signal.aborted) return
        this.states.set(id, { state: 'error', error: this.sanitized(error, 'CONNECTION_LOST').message })
      } finally {
        /* v8 ignore next -- a later loop can only start after this one left the map. */
        if (this.reconnects.get(id) === entry) this.reconnects.delete(id)
      }
    })()
    this.reconnects.set(id, entry)
    return entry.done
  }

  /** Wait for an in-flight reconnect, bounded by one request timeout, then demand a connected session. */
  private async reachable(id: RemoteHostId): Promise<HostSession> {
    const pending = this.reconnects.get(id)?.done
    if (pending !== undefined && this.states.get(id)?.state === 'reconnecting') {
      await Promise.race([pending, delay(this.config.requestTimeoutMs ?? 30_000)])
    }
    return this.connected(id)
  }

  /** Keep a package failure as it is and reduce a foreign one to a fixed diagnosis.
   * @param error - the caught failure.
   * @param fallback - diagnosis for a failure from another package.
   * @returns the failure to publish.
   */
  private sanitized(error: unknown, fallback: string): RemoteHostsError {
    if (error instanceof RemoteHostsError) return error
    // The wire stays fixed; the host log keeps the swallowed cause's class
    // and code (never its message, which may carry commands or paths).
    const { name, code } = Object(error) as { name?: unknown; code?: unknown }
    this.ctx.logger('remote-hosts').warn('remote operation failed: %s %s', String(name), String(code))
    // The system client reports its own absence with its public code; the operator can act on that, not on a failed dial.
    if (code === 'TRANSPORT_UNAVAILABLE') return new RemoteHostsError('TRANSPORT_UNAVAILABLE')
    return new RemoteHostsError(fallback)
  }

  /** Stop a reconnect loop and any attempt it started; the caller settles the state. */
  private settle(id: RemoteHostId): void {
    this.reconnects.get(id)?.controller.abort()
    this.attempts.get(id)?.abort()
    this.sessions.get(id)?.controller.abort()
  }

  private connected(id: RemoteHostId): HostSession {
    const session = this.sessions.get(id)
    if (this.lifetime.signal.aborted || this.states.get(id)?.state !== 'connected' || !session || session.connection.signal.aborted) throw new RemoteHostsError('NOT_CONNECTED')
    return session
  }
  private view(host: HostRecord): RemoteHostView { return { ...host, ...this.states.get(host.id) ?? { state: 'offline' as const } } }
  private async close(id: RemoteHostId): Promise<void> {
    const session = this.sessions.get(id)
    this.sessions.delete(id)
    if (session) await session.dispose()
  }
  private validate<T>(operation: () => T): T {
    try { return operation() } catch { throw new RemoteHostsError('INVALID_INPUT') }
  }
  private async serial<T>(id: RemoteHostId, operation: () => Promise<T>): Promise<T> {
    this.lifetime.signal.throwIfAborted()
    const previous = this.queues.get(id)
    const work = Promise.resolve(previous).catch(() => {}).then(async () => {
      await this.ready
      this.lifetime.signal.throwIfAborted()
      try { return await operation() } catch (error) {
        throw error instanceof RemoteHostsError ? error : new RemoteHostsError('OPERATION_FAILED')
      }
    })
    this.queues.set(id, work)
    try { return await work } finally { if (this.queues.get(id) === work) this.queues.delete(id) }
  }
}

export default RemoteHosts
