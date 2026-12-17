import type { Branded } from '@deepseek-ai/dsh-brand'
import type {
  AccountException,
  ApprovalProof,
  BirthResult,
  HostAccountId,
  Initiation,
  NetworkNodeId,
  NetworkOpId,
  RuleBasis,
} from '@deepseek-ai/dsh-network-governance'
/** Stable local registry identity, independent of host name or address. */
export type RemoteHostId = Branded<'RemoteHostId'>
/** Supported operating-system labels for a deployed remote artifact. */
export type RemotePlatform = 'linux' | 'darwin' | 'win32'
/** Supported CPU architecture labels for a deployed remote artifact. */
export type RemoteArchitecture = 'x64' | 'arm64'

/**
 * Persisted login material references or a host-local key path; private key
 * values are never host configuration.
 */
export type HostAuthentication =
  | { kind: 'password'; passwordRef?: string }
  | { kind: 'key'; privateKeyRef?: string; keyPath?: string; passphraseRef?: string }
  | { kind: 'agent'; socket: string }

/** SSH client that reaches a host: the built-in library, or the system OpenSSH client. */
export type SshTransport = 'ssh2' | 'openssh'

/** Exact per-host authorization for one remote loopback reverse listener. */
export interface ReverseMapping {
  localHost: string
  localPort: number
  remoteOriginalOrigin: string
}
/** Reverse mapping with the allocated remote loopback port. */
export interface ActiveReverseMapping extends ReverseMapping { remotePort: number }

/** Persisted host configuration contains no credential values. */
export interface HostConfig {
  name: string
  host: string
  port: number
  username: string
  fingerprint: string
  platform: RemotePlatform
  architecture: RemoteArchitecture
  dshHome?: string
  authentication: HostAuthentication
  reverseMappings: ReverseMapping[]
  /** SSH client for this host; absent selects the built-in library transport. */
  transport?: SshTransport
  /** `[user@]host[:port]` jump host, reached through the system OpenSSH client only. */
  proxyJump?: string
}
/** Persisted host record with its stable local identity. */
export interface HostRecord extends HostConfig { id: RemoteHostId }
/**
 * One-shot or persisted login secret supplied by an authorized caller. A key
 * login carries exactly one of inline material or a host-local file path; the
 * path is read on this host at use time.
 */
export type AuthSecrets =
  | { kind: 'password'; password: string }
  | { kind: 'key'; privateKey: string; privateKeyPath?: undefined; passphrase?: string }
  | { kind: 'key'; privateKey?: undefined; privateKeyPath: string; passphrase?: string }

/**
 * The key-file picking interaction this composition serves. `native` needs the
 * operator at the host's own display; `browse` serves every deployment.
 */
export type KeyFilePicker =
  /** The host can open its OS chooser; clients drive `pickKeyFile`. */
  | { kind: 'native' }
  /** Clients browse host directories one level at a time through `listKeyFiles` and pick a file. */
  | { kind: 'browse' }

/** An operator-picked host-local key file path; absent when the operator cancelled. */
export interface PickKeyFileResult {
  /** Absolute path of the picked file on this host. */
  path?: string
}

/** One directory level to list for the browse key-file interaction. */
export interface ListKeyFilesInput {
  /** Absolute host directory; absent lists the operator's `~/.ssh`, else the home directory. */
  path?: string
}

/** One row of a key-file listing: a directory to enter or a file to pick. */
export interface KeyFileEntry {
  /** Base name within the listed directory. */
  name: string
  /** Absolute host path of the entry. */
  path: string
  /** What the entry is after following symbolic links. */
  kind: 'directory' | 'file'
}

/** One host directory level as the key-file browser shows it. */
export interface KeyFileListing {
  /** Absolute path of the listed directory. */
  path: string
  /** The directory above it; absent at a filesystem root. */
  parent?: string
  /** Directories first, then files, each name-sorted. */
  entries: KeyFileEntry[]
  /** True when the level holds more entries than the listing bound admits. */
  truncated: boolean
}

/** Full replacement. Omitted port and mappings default to 22 and []. */
export interface UpsertHostInput extends Omit<HostConfig, 'port' | 'reverseMappings'> {
  id?: RemoteHostId
  port?: number
  reverseMappings?: ReverseMapping[]
  secrets?: AuthSecrets
  /** Only true authorizes saving submitted secrets through ctx.credentials. */
  storeCredentials?: boolean
}
/** Input for connecting one configured host. */
export interface ConnectHostInput {
  id: RemoteHostId
  secrets?: AuthSecrets
  storeCredentials?: boolean
}
/** One API-client Grant a trusted same-process Consumer bootstraps on a connected runtime. */
export interface GrantBootstrapInput {
  /** Registry-unique Grant name on the remote runtime. */
  name: string
  /** Base64url DER SubjectPublicKeyInfo of the Grant's P-256 key. */
  publicKey: string
  /** Capabilities the Grant must carry; an existing Grant of that name must already include every one. */
  capabilities: readonly string[]
}
/** Lifecycle state of one local remote-host session; `reconnecting` follows a lost established connection. */
export type RemoteHostState = 'offline' | 'connecting' | 'deploying' | 'connected' | 'reconnecting' | 'error'
/** The operation currently keeping a remote host in the deploying state. */
export type RemoteHostProgressPhase = 'checking-artifact' | 'uploading' | 'verifying' | 'authorizing'
  | 'starting' | 'forwarding' | 'synchronizing' | 'restarting' | 'cleaning'
/** Bounded progress for one deployment step; values never contain command or secret data. */
export interface RemoteHostProgress {
  phase: RemoteHostProgressPhase
  current: number
  total: number
}
/** Secret-free host record plus current local connection state. */
export interface RemoteHostView extends HostRecord {
  state: RemoteHostState
  /** Fixed diagnostic, never upstream stderr, command, token, or credential data. */
  error?: string
  /** Current deployment step, present only while the host is deploying. */
  progress?: RemoteHostProgress
  /** A locally installed artifact differs from the release the connected runtime reports. */
  updateAvailable?: boolean
}
/** One `Host` alias of the operator's OpenSSH client configuration, as `ssh -G` resolves it. */
export interface SshConfigHost {
  /** First concrete alias of its `Host` line. */
  alias: string
  /** Resolved `hostname`. */
  host: string
  /** Resolved `port`. */
  port: number
  /** Resolved `user`. */
  username: string
  /** Resolved `identityfile` paths, in client order. */
  identityFiles: string[]
  /** Resolved `proxyjump` other than `none`. */
  proxyJump?: string
}
/** A verified remote-server artifact installed into the local artifacts root. */
export interface InstalledArtifact {
  platform: RemotePlatform
  architecture: RemoteArchitecture
  /** Artifact manifest version. */
  version: string
  /** Manifest digest that names the remote release directory after deployment. */
  digest: string
}
/** A host-local artifact to verify and install. */
export interface InstallArtifactInput {
  /** Absolute path of a `<platform>-<arch>` artifact directory or of a `.tar.gz`, `.tgz`, or `.tar` archive holding one. */
  path: string
}
/** SSH target plus explicit credentials used for a connectivity test. */
export interface VerifyHostInput { host: string; port?: number; username: string; secrets: AuthSecrets }
/** Evidence one successful connectivity test established about a reachable target. */
export interface ConnectivityResult {
  /** Host-key fingerprint the tested connection authenticated under. */
  fingerprint: string
  /** Remote operating system reported by that connection. */
  platform: RemotePlatform
  /** Remote CPU architecture reported by that connection. */
  architecture: RemoteArchitecture
}
/** Runtime configuration for local remote-host coordination. */
export interface Config {
  /** Local registry directory; defaults to standard DSH_HOME resolution. */
  dshHome?: string
  /** Absolute local root containing linux-x64/, darwin-arm64/, win32-x64/, etc. */
  artifactsRoot: string
  /** Maximum time allowed for startup and remote endpoint discovery. */
  startupTimeoutMs?: number
  /** Maximum time allowed for one proxied remote operation. */
  requestTimeoutMs?: number
  /** Keepalive period for the remote runtime's owner lease (default 10s; below the 45s exit window). */
  heartbeatIntervalMs?: number
  /**
   * Delay before each reconnect attempt after a lost established connection; the attempts end when the schedule is
   * spent (default 1s to 60s over ten attempts).
   */
  reconnectDelaysMs?: number[]
}

/** What a trusted same-process Consumer supplies to birth a child instance under the account of one connected remote host. */
export interface CreateChildInput {
  /** Identity of the instance that becomes the child. */
  readonly childId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the child's P-256 key. */
  readonly childKey: string
  /** The kernel account the child will run under: the account the host's SSH login already is. */
  readonly hostAccountId: HostAccountId
  /** Canonical home the child runs under, as the target kernel names it. */
  readonly canonicalHome: string
  /** What happens to the child when its parent identity is destroyed; a born edge never detaches. */
  readonly parentDeath: 'survive' | 'cascade'
  /** The rule the parent rests on, or `root`. */
  readonly basis: RuleBasis
  /** Approvals the birth needs under an `individual` rule; empty for the root and for a `delegated` rule. */
  readonly approvals: readonly ApprovalProof[]
  /** Free instances the same approval keeps running under the account; the command carries them and the host checks them. */
  readonly freeExceptions: readonly AccountException[]
  /**
   * How the request entered this instance, captured at the caller's trusted entry right before the call and never read
   * from the wire. Absent means a local caller outside any agent run.
   */
  readonly initiation?: Initiation
}

/** The outcomes of a sequence, each tagged with the operation id the network holds it under. */
type EachWithOpId<Outcomes> = Outcomes extends unknown ? Outcomes & { readonly opId: NetworkOpId } : never

/** How one birth ended: an outcome of the birth sequence beside the minted operation id a management plane can look up. */
export type CreateChildResult = EachWithOpId<BirthResult>

/** Deterministic name of the coordinator grant one host bootstraps on its remote runtime.
 * @param id - local host identity.
 * @returns the grant name `remote-host-<id>`.
 */
export function grantName(id: RemoteHostId): string { return `remote-host-${id}` }

/** Definition consumed by management UIs and trusted same-process proxy plugins. */
export interface RemoteHostsProvider {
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
}
