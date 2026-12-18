# SSH

English | [中文](ssh.zh.md)

The [SSH provider family](../../packages/ssh/README.md) supplies one remote filesystem/process world through a deployment-owned OpenSSH connection. The Harness, model transport and Session storage remain on the host. The family implements the existing filesystem, subprocess and sandbox APIs; it introduces no SSH-specific model tools.

## Execution coordinates

Filesystem identities, executable lookup, process cwd, sandbox workspace roots and language-server file URLs refer to the SSH host. Providers canonicalize paths where the files exist, preserving filesystem interpretation of `symlink/..`. The policy resolver carries absolute execution-world spelling without trying to resolve remote paths on the Harness host.

`processPath()` supplies a path usable by the paired subprocess provider. Installing a remote artifact does not make an arbitrary host path portable, so consumers requiring an installed executable or bootstrap must supply and verify the remote artifact explicitly through the connection's paired digest fields.

## Transport and trust

All helper traffic — administrative RPC, process stdin/stdout/stderr, and terminal streams — rides bounded frames on one shared control channel over the SSH exec streams; OpenSSH authenticates both ends, so the frame protocol carries no second credential surface. Process output is pulled through bounded chunks, and stdin and terminal input are backpressured, so a stalled consumer cannot grow unbounded buffers on either side.

Deployment authentication, installed artifact verification and the captured-Profile check belong to [`dsh-ssh`](../../packages/ssh/ssh/README.md). The helper executes filesystem and process requests with trusted local providers on the remote machine. SSH is a transport; the selected remote sandbox provider enforces file effects.

Remote integrity facts are self-reported, not authenticated. The helper hash is computed by the helper itself and the execution-descriptor digest is a keyless SHA-256, so against a hostile machine neither value proves what runs there: they detect transport corruption, not a lying endpoint. The family's boundary assumes a trusted machine; hardening for untrusted machines refuses host-side fallbacks instead (no `process.cwd()` workdir fallbacks, PTC runtimes fail closed, workspace inspection returns `workspace-world-remote`), and machine-reported inventory names are constrained to bounded identifier shapes before they register on the Host.

## Process lifetime and cancellation

A process handle reports its direct outcome through `done`; `waitForExit` observes the remote managed range after it. Terminal operations retain the asynchronous shared API, including remote resize. Administrative deadlines bound individual RPC observations; they do not replace the execution deadline chosen by a Bash or PTC runtime consumer. Remote waits can remain pending while other requests progress. SSH loss invalidates pending operations; helper EOF, signals and lease expiry start remote cleanup. The client reports unconfirmed outcomes honestly and never reconnects to replay a possibly executed action.

## Machine-owned inventory and Profile restriction

The machine owns its MCP servers, Skills and Hooks: the helper enumerates them from the remote deployment, and no client request can add, remove, or rewrite them. The connection mounts only the members an immutable captured Profile revision selects — omitted servers, Skills and Hooks are denied — and the capture rejects local Cordis authority, local paths, and local credentials. Consumers enforce the same restriction on their registrations, so a transport loss or a Profile mismatch unmounts exactly what the capture admitted.

## Composition scope

Headless records and checks Session cwd through the mounted filesystem provider. Remote FS, Bash, terminal and LSP consumers can therefore share those coordinates. The connection exposes the verified remote Node executable and, when configured, the digest-paired preinstalled PTC entry, so a fresh-process runtime can launch through the paired subprocess provider without borrowing a Host path. Web workspace views that assume host filesystem access need separate integration; replacing providers alone does not make those views remote-aware.

## Remote-host deployment and synchronization

The local remote-host coordinator reports each deployment step through the bounded `progress` field on a deploying host's view. The phase advances from the artifact check through upload — the one phase carrying per-file `current`/`total` counts; every other phase reports `1` of `1` — then verification, the remote authorization grant, remote process start, and the loopback tunnel, and ends at settings and credential synchronization; a release trade adds the remote restart and the cleanup of superseded releases. Values never contain command output or secret data.

```ts type-equiv
/** The operation currently keeping a remote host in the deploying state. */
type RemoteHostProgressPhase = 'checking-artifact' | 'uploading' | 'verifying' | 'authorizing'
  | 'starting' | 'forwarding' | 'synchronizing' | 'restarting' | 'cleaning'
```

```ts type-equiv
/** Bounded progress for one deployment step; values never contain command or secret data. */
interface RemoteHostProgress {
  phase: RemoteHostProgressPhase
  current: number
  total: number
}
```

An established session that loses its connection enters the `reconnecting` state and the coordinator retries on its configured schedule. A runtime on another release than the local artifact is restarted while idle and reported through `updateAvailable` while busy; `upgrade` performs that restart on request. The coordinator installs a host-local remote-server artifact through `installArtifact` and lists the operator's OpenSSH client hosts through `listSshConfigHosts`; a host may select the system OpenSSH client and a jump host, which the [transport README](../../packages/ssh/remote-hosts-ssh/README.md#transports) describes.

Synchronization sends complete host-only materialized settings snapshots (`ctx.settings.materialize(ns)`, owner hooks resolving host-environment facts such as ambient credential references) with schema-selected credential references resolved through the credential service; the host process environment is never copied, and provider-native credential systems beyond a referenceable key do not cross. The remote credential store is the connecting coordinator's mirror, not an exclusive lease: a reconnecting or successor coordinator that presents a different session key takes the mirror over, and its complete snapshot rebuilds it, so a crashed coordinator never locks later instances out of the remote home. The [coordinator README](../../packages/ssh/remote-hosts/README.md) owns the deployment, grant, and synchronization contracts.

Trusted same-process Consumers reach a connected host without the browser proxy: `ctx.remoteHosts.origin(id)` is the loopback origin of the live forward, and `ctx.remoteHosts.grant(id, input)` bootstraps one more API-client Grant on the runtime through the same verified-Node script as the coordinator's own — the channel the [remote-peer pairing service](peer.md) uses to admit its home as a peer there. The coordinator remembers every Grant it bootstrapped, so `revoke` forgets them beside its own, and the runtime's `revokeGrant` accepts both the `remote-host-<uuid>` and the `peer-<uuid>` names. `ctx.remoteHosts.createChild(id, input)` is the explicit birth path into the [instance network](network.md#enrollment); an upgrade, a `connect`, and a Grant bootstrap never create a network edge.

An API call the coordinator forwards to the instance behind an SSH forward is judged as egress of the instance it comes from, never as loopback traffic: every forwarded request runs in an outbound scope that names the final instance and the action it carries, so a home with an outbound policy asks that policy for each request and, where a network governs the home, carries the permit the policy obtained in `x-dsh-network-permit`. The receiving side reads the same scope through its gateway reviewer: on a governed instance a coordinator Grant reaches a business endpoint only with a valid permit, which is spent with that invocation, while the remote runtime's own control endpoints, the network's governance, and peer pairing are exempt. `remoteRuntime.status` reports the instance id the runtime settled on, which is what a forward is attributed to.

## Connection API

```ts type-equiv
/** Deployment-owned SSH identity and installed helper; no model argument selects these values. */
interface Config {
  /** OpenSSH host alias, including its existing user, key and known-host configuration. */
  host: string
  /** Absolute remote Node executable; a completed handshake proves it runnable in the execution world. */
  node: string
  /** Absolute path to the installed, bundled helper entry. */
  helper: string
  /** SHA-256 of that bundled helper; mismatches refuse the connection. */
  helperHash: string
  /** Absolute remote default workspace. */
  workspace: string
  /** Optional local OpenSSH configuration, owned by the deployment. */
  sshConfig?: string
  /** Optional preinstalled built PTC entry, paired with its expected digest. */
  bootstrapPath?: string
  /** SHA-256 of bootstrapPath; both fields must be supplied together. */
  bootstrapHash?: string
  /** Immutable Profile selection, captured before this connection is mounted. */
  profile: CapturedRemoteProfile
  /** Connection and administrative-request deadline. */
  requestTimeoutMs?: number
  /** Remote helper lease; heartbeat loss starts remote managed cleanup. */
  leaseMs?: number
}
```

```ts type-equiv
/** The immutable world facts a Host learns: signed descriptor plus captured profile and inventory. */
interface WorldDescription {
  readonly descriptor: ExecutionWorldDescriptor
  readonly profile: CapturedRemoteProfile
  readonly inventory: MachineInventory
}
```

```ts public-api
/** Loss invalidates this connection. A new connection captures a new remote revision. */
declare class SshConnection extends Service {
  static Config: schema<Config>;
  /** Handshake settlement: resolves with the verified helper hello or fails the connection. */
  readonly ready: Promise<Hello>;
  constructor(ctx: Context, config: Config);
  /**
   * Issue one bounded RPC against the connected helper.
   * @param method - the protocol method name.
   * @param params - its validated payload.
   * @param result - the schema every successful reply body must satisfy.
   * @param signal - cancellation for this request alone.
   * @param wait - true to use the connection lifetime instead of the administrative request timeout.
   * @returns the parsed reply body.
   */
  async request<T>(method: string, params: unknown, result: z.ZodType<T>, signal?: AbortSignal, wait: boolean = false): Promise<T>;
  /**
   * This description is pinned for the connection, including the captured Host Profile revision.
   * @returns the immutable world descriptor the helper verified at connect.
   */
  async describeWorld(): Promise<WorldDescription>;
  /** Verified remote Node executable for the paired PTC runtime. */
  get nodeExecutable(): string;
  /** Verified preinstalled PTC entry; unconfigured runtimes fail before program execution. */
  get bootstrapPath(): string;
  /** Notify consumers so their registrations disappear when transport authority is lost. */
  get signal(): AbortSignal;
  /** Join helper cleanup when reachable, then close and join the owned OpenSSH process. */
  dispose(): Promise<void>;
}
```

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxremotehosts--remotehostsprovider"></a>

### `ctx.remoteHosts` — `RemoteHostsProvider`

Definition consumed by management UIs and trusted same-process proxy plugins.

```ts cordis-catalog
/**
 * List configured hosts with their current connection state.
 * @returns the current view of every configured remote host.
 */
list(): Promise<RemoteHostView[]>

/**
 * Create or replace one host configuration and optionally persist credentials.
 * @param input - complete host configuration and optional credential references.
 * @returns the saved host with its current connection state.
 */
upsert(input: UpsertHostInput): Promise<RemoteHostView>

/**
 * Remove one host configuration and its local credential references.
 * @param id - local registry identity of the host to remove.
 */
remove(id: RemoteHostId): Promise<void>

/**
 * Test one SSH target end to end and report what the tested connection proved.
 * @param input - target and explicit credentials for the test.
 * @returns the observed fingerprint and detected platform when authentication succeeds.
 */
verify(input: VerifyHostInput): Promise<ConnectivityResult>

/**
 * Open the host's native key-file chooser, seeded at the operator's `~/.ssh`.
 * Serves the `native` interaction only; clients route through `keyFilePicker` first.
 * @returns the picked file's host-local path, or nothing when cancelled.
 */
pickKeyFile(): Promise<PickKeyFileResult>

/**
  * Report which key-file picking interaction this composition serves.
  * @returns `native` when the host can open its own chooser, else `browse` for the in-app listing.
  */
keyFilePicker(): Promise<KeyFilePicker>

/**
 * List one host directory level, directories and files alike, for the
 * `browse` key-file interaction. Serves the `browse` interaction only.
 * @param input - absolute directory; absent starts at the operator's `~/.ssh`.
 * @returns the bounded listing of that level.
 */
listKeyFiles(input: ListKeyFilesInput): Promise<KeyFileListing>

/**
 * Connect to a configured host and synchronize its remote runtime.
 * @param input - host identity and optional one-shot credentials.
 * @returns the connected host view.
 */
connect(input: ConnectHostInput): Promise<RemoteHostView>

/**
 * Disconnect a host and close its owned transport resources.
 * @param id - local registry identity of the host to disconnect.
 */
disconnect(id: RemoteHostId): Promise<void>

/**
 * Proxy one permitted browser request to a connected remote host.
 * @param id - local registry identity of the destination host.
 * @param path - remote API path, including its query string.
 * @param init - optional request method, headers, and body.
 * @returns the remote HTTP response.
 */
request(id: RemoteHostId, path: string, init?: RequestInit): Promise<Response>

/**
 * Open one permitted event stream to a connected remote host.
 * @param id - local registry identity of the destination host.
 * @param path - remote WebSocket path, including its query string.
 * @param signal - optional cancellation for the opening handshake.
 * @returns the provider-owned WebSocket transport handle.
 */
openWebSocket(id: RemoteHostId, path: string, signal?: AbortSignal): Promise<unknown>

/**
 * Trusted same-process Consumer only. The loopback origin of a connected
 * host's live forward; an in-flight reconnect is awaited for one request timeout.
 * @param id - connected host.
 * @returns `http://127.0.0.1:<forwardPort>` of the attached session.
 */
origin(id: RemoteHostId): Promise<string>

/**
 * Trusted same-process Consumer only. Ensure one API-client Grant exists in
 * the connected runtime's authentication registry, creating it when absent.
 * The host remembers the Grant, so `revoke` forgets it beside its own.
 * @param id - connected host.
 * @param input - Grant name, P-256 public key, and required capabilities.
 * @returns the remote Grant identity.
 */
grant(id: RemoteHostId, input: GrantBootstrapInput): Promise<string>

/**
 * Trusted same-process Consumer only. Name Grants that `grant` created on the
 * host in an earlier process, so a later `revoke` forgets them as well.
 * @param id - host carrying the Grants.
 * @param names - remote Grant names.
 */
companions(id: RemoteHostId, names: readonly string[]): void

/**
 * Return local credential references without exposing credential values.
 * @param id - local registry identity of the host.
 * @returns secret-free authentication metadata.
 */
authentication(id: RemoteHostId): unknown

/**
 * Return active reverse mappings owned by one connected host.
 * @param id - local registry identity of the host.
 * @returns read-only active mapping descriptions.
 */
reverseMappings(id: RemoteHostId): readonly ActiveReverseMapping[]

/**
 * List the concrete `Host` aliases of an OpenSSH client configuration.
 * @param config - client configuration file; defaults to the operator's `~/.ssh/config`.
 * @returns resolved aliases sorted by name; empty when the file does not exist.
 */
listSshConfigHosts(config?: string): Promise<SshConfigHost[]>

/**
 * Verify one remote-server artifact and install it under the local artifacts root,
 * replacing a previous artifact for the same platform and architecture.
 * @param input - host-local artifact directory or archive.
 * @returns the installed artifact's target, version, and digest.
 */
installArtifact(input: InstallArtifactInput): Promise<InstalledArtifact>

/**
 * Open the host's native file chooser seeded at the operator's downloads directory.
 * Serves the `native` interaction only; clients route through `keyFilePicker` first.
 * @returns the picked file's host-local path, or nothing when cancelled.
 */
pickArtifactFile(): Promise<PickKeyFileResult>

/**
 * Restart an idle connected remote runtime into the locally installed artifact's release.
 * @param id - local registry identity of the host.
 * @returns the reconnected host view.
 */
upgrade(id: RemoteHostId): Promise<RemoteHostView>

/**
 * Forget this coordinator's grant on the remote runtime and disconnect.
 * @param id - local registry identity of the host.
 */
revoke(id: RemoteHostId): Promise<void>
```

Source: [`packages/ssh/remote-hosts/src/types.ts:255`](../../packages/ssh/remote-hosts/src/types.ts)

<a id="ctxremotehostssh--remotehostsshprovider"></a>

### `ctx.remoteHostSsh` — `RemoteHostSshProvider`

Consumer contract implemented by the Cordis service or a replacement provider.

```ts cordis-catalog
/** Verify the pin before authentication and return an owned connection.
 * @param config - pinned SSH target to connect to.
 * @param authentication - explicit credentials for this connection.
 * @param signal - optional cancellation for connection setup.
 * @returns an owned SSH connection.
 */
open(config: RemoteHostSshConfig, authentication: RemoteHostSshAuthentication, signal?: AbortSignal): Promise<RemoteHostSshConnection>

/** Authenticate against an unpinned target and run one probe under the key it accepted.
 * @param config - SSH target to test; its key is observed rather than compared.
 * @param authentication - explicit credentials for this attempt.
 * @param command - probe command run once after authentication.
 * @param signal - optional cancellation for the attempt.
 * @returns the accepted fingerprint and the probe's stdout.
 */
verify(config: RemoteHostSshTarget, authentication: RemoteHostSshAuthentication, command: string, signal?: AbortSignal): Promise<RemoteHostSshVerification>
```

Source: [`packages/ssh/remote-hosts-ssh/src/types.ts:110`](../../packages/ssh/remote-hosts-ssh/src/types.ts)

<a id="ctxremoteruntime--remoteruntime"></a>

### `ctx.remoteRuntime` — `RemoteRuntime`

Remote control provider. Browser and SSH connections never own its decrypted lifetime.

```ts cordis-catalog
/** Report lock state, agent activity, release, and process identity without credential names or values.
 * @returns the current runtime status.
 */
@Remote({ requiredCapability: 'harniverse.observe' }) status(): RemoteRuntimeStatus

/** Forget one coordinator grant of this home, so its holder can no longer authenticate here.
 * @param name - deterministic `remote-host-<id>` coordinator grant name, or the `peer-<instanceId>` name of a grant it bootstrapped.
 * @returns whether a grant existed and was revoked.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async revokeGrant(name: string): Promise<boolean>

/** Ask the composing app to stop through its graceful path once this response is on the wire. */
@Remote({ requiredCapability: 'harniverse.administer' }) shutdown(): void

/** Adopt the coordinator's session key: a repeat is a no-op, a different key takes over the stored mirror.
 * @param key - canonical base64url encoding of 32 random bytes from the local authority.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async unlock(key: string): Promise<void>

/** Replace the complete encrypted credential map.
 * @param snapshot - complete credential map; omitted references are deleted.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async replaceCredentials(snapshot: Record<string, string>): Promise<void>

/** Replace the complete model and search settings snapshot.
 * @param snapshot - complete model/search user sections; omitted registered sections reset.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async syncSettings(snapshot: Record<string, JsonValue>): Promise<void>

/** Synchronous admission check for same-process consumers; never waits for a connection. */
assertUnlocked(): void
```

Source: [`packages/ssh/remote-runtime/src/index.ts:65`](../../packages/ssh/remote-runtime/src/index.ts)

<a id="ctxssh--sshconnection"></a>

### `ctx.ssh` — `SshConnection`

Loss invalidates this connection. A new connection captures a new remote revision.

```ts cordis-catalog
/**
 * Issue one bounded RPC against the connected helper.
 * @param method - the protocol method name.
 * @param params - its validated payload.
 * @param result - the schema every successful reply body must satisfy.
 * @param signal - cancellation for this request alone.
 * @param wait - true to use the connection lifetime instead of the administrative request timeout.
 * @returns the parsed reply body.
 */
async request<T>(method: string, params: unknown, result: z.ZodType<T>, signal?: AbortSignal, wait: boolean = false): Promise<T>

/**
 * This description is pinned for the connection, including the captured Host Profile revision.
 * @returns the immutable world descriptor the helper verified at connect.
 */
async describeWorld(): Promise<WorldDescription>

/** Join helper cleanup when reachable, then close and join the owned OpenSSH process. */
dispose(): Promise<void>
```

Source: [`packages/ssh/ssh/src/index.ts:56`](../../packages/ssh/ssh/src/index.ts)

<a id="remote-runtime-events"></a>

### `remote-runtime/*` events

<a id="remote-runtimeownerless--emit"></a>

#### `remote-runtime/ownerless` — emit

Emitted once per starvation episode when no owner RPC arrived within the configured exit window and no agent is running; a later owner contact re-arms the next one.

```ts cordis-catalog
/**
 * Emitted once per starvation episode when no owner RPC arrived within the
 * configured exit window and no agent is running; a later owner contact
 * re-arms the next one.
 * @mode emit
 */
'remote-runtime/ownerless'(): void
```

Source: [`packages/ssh/remote-runtime/src/index.ts:45`](../../packages/ssh/remote-runtime/src/index.ts)

<a id="remote-runtimeshutdown--emit"></a>

#### `remote-runtime/shutdown` — emit

Emitted after an authorized owner asked the runtime to stop.

```ts cordis-catalog
/**
 * Emitted after an authorized owner asked the runtime to stop.
 * @mode emit
 */
'remote-runtime/shutdown'(): void
```

Source: [`packages/ssh/remote-runtime/src/index.ts:50`](../../packages/ssh/remote-runtime/src/index.ts)
<!-- END GENERATED cordis-surface -->
