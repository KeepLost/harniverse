# SSH

[English](ssh.md) | 中文

[SSH 提供方家族](../../packages/ssh/README.md) 通过部署方持有的 OpenSSH 连接提供一个远端文件系统／进程环境。Harness、模型传输及 Session 存储留在主机。该家族实现既有文件系统、子进程及沙箱 API，不引入 SSH 专用模型工具。

## 执行坐标

文件系统身份、可执行文件查找、进程 cwd、沙箱工作区根目录及语言服务器文件 URL 都指向 SSH 主机。提供方在文件实际存在的位置规范化路径，保留文件系统对 `symlink/..` 的解释。策略解析器保留执行环境中的绝对路径写法，不尝试在 Harness 主机上解析远端路径。

`processPath()` 提供配套子进程提供方可用的路径。安装远端产物不意味着任意主机路径可移植，因此需要已安装可执行文件或引导程序的消费方必须通过连接的成对摘要字段显式提供并验证远端产物。

## 传输与信任

全部辅助进程流量——管理 RPC、进程 stdin/stdout/stderr 及终端流——都以有界帧形式运行在 SSH exec 流之上的单一共享控制通道里；OpenSSH 认证两端，帧协议不携带第二套凭据面。进程输出按有界分块拉取，stdin 与终端输入带背压，消费方停滞时两侧都不会累积无界缓冲。

部署认证、已安装产物验证及捕获 Profile 检查属于 [`dsh-ssh`](../../packages/ssh/ssh/README.md)。辅助进程使用远端机器上的可信本地提供方执行文件系统与进程请求。SSH 是传输方式；文件效果限制由所选远端沙箱提供方执行。

远端完整性事实是自报的，不是认证的。helper 哈希由 helper 自己计算，执行描述符摘要也是无密钥的 SHA-256，因此面对恶意机器，两者都不能证明那台机器上运行的是什么：它们检测传输损坏，检测不了说谎的对端。该家族的边界假设机器可信；面向不可信机器的加固改为拒绝主机侧回退（不再回退 `process.cwd()` 工作目录、PTC 运行时拒绝执行、工作区检查返回 `workspace-world-remote`），并且机器上报的清单名字在注册进主机前先约束为有界的标识符形状。

## 进程生命周期与取消

进程句柄通过 `done` 报告直接结果，`waitForExit` 在其后观察远端托管进程范围。终端操作保留共享异步 API，包括远端 resize。管理截止时限约束单次 RPC 观察，不替代 Bash 或 PTC 运行时消费方选择的执行截止时限。远端等待可以持续挂起，同时其他请求继续推进。SSH 丢失会使待处理操作失效；辅助进程 EOF、信号及租期到期会启动远端清理。客户端如实报告未确认结果，绝不通过重连重放可能已执行的操作。

## 机器持有清单与 Profile 限制

机器持有自己的 MCP 服务器、Skill 与 Hook：辅助进程从远端部署枚举它们，任何客户端请求都不能新增、移除或改写。连接只挂载不可变捕获 Profile 版本选中的成员——未选中的服务器、Skill 与 Hook 一律拒绝——且捕获拒绝本地 Cordis 权限、本地路径与本地凭据。消费方在其注册上执行同一限制，因此传输丢失或 Profile 不匹配时，卸下的恰好是捕获准入的内容。

## 组合范围

headless 通过已挂载的文件系统提供方记录和检查 Session cwd。因此远端 FS、Bash、终端、LSP 消费方可以共享这些坐标。连接暴露已验证的远端 Node 可执行文件，以及配置后按摘要成对的预装 PTC 入口，使新进程运行时可以经配套子进程提供方启动而不借用主机路径。假定可访问主机文件系统的 Web 工作区视图需要单独集成；仅替换提供方并不会使这些视图支持远端。

## 远程主机部署与同步

本地 remote-host 协调器通过部署中主机视图的有界 `progress` 字段报告每个部署步骤。阶段从产物检查推进到上传——这是唯一携带按文件 `current`/`total` 计数的阶段，其余阶段一律为 `1`/`1`——随后是校验、远端授权、远端进程启动与回环隧道，最后结束于设置与凭据同步；版本更替会加入远端重启与旧版本清理。值绝不包含命令输出或秘密数据。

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

已建立的会话掉线后进入 `reconnecting` 状态，协调器按其配置的节奏重试。运行着与本地制品不同 release 的运行时在空闲时被重启，在忙碌时通过 `updateAvailable` 报告；`upgrade` 按请求执行该重启。协调器通过 `installArtifact` 安装主机本地的远程服务端制品，并通过 `listSshConfigHosts` 列出操作者的 OpenSSH 客户端主机；主机可选择系统 OpenSSH 客户端及跳板机，详见[传输 README](../../packages/ssh/remote-hosts-ssh/README.md#transports)。

同步发送完整的仅限 Host 物化设置快照（`ctx.settings.materialize(ns)`，owner 钩子解析诸如环境凭据引用之类的主机环境事实），并经凭据服务解析 schema 选中的凭据引用；主机进程环境绝不复制，超出可引用密钥形态的提供方原生凭据体系也不会跨过该边界。远端凭据存储是当前连接协调方的镜像而非独占租约：重连或后继协调方呈上不同会话密钥即接管镜像，并由其完整快照重建，因此崩溃的协调方绝不会把后来的实例锁在远端 home 之外。部署、授权与同步的完整契约见[协调器 README](../../packages/ssh/remote-hosts/README.md)。

受信任的同进程 Consumer 无需浏览器代理即可触达已连接的主机:`ctx.remoteHosts.origin(id)` 是活跃转发的回环 origin,`ctx.remoteHosts.grant(id, input)` 经与协调器自身授权相同的已验证 Node 脚本在运行时上再引导一条 API 客户端 Grant——[远程 peer 配对服务](peer.md)正是经这条通道让它的 home 在彼端成为 peer。协调器记住它引导的每一条 Grant,因此 `revoke` 在忘记自身授权的同时忘记它们;运行时的 `revokeGrant` 同时接受 `remote-host-<uuid>` 与 `peer-<uuid>` 两类名称。`ctx.remoteHosts.createChild(id, input)` 是通向[实例网络](network.md#enrollment)的显式出生路径；升级、`connect` 与 Grant 引导都不会创建网络边。

协调器经 SSH 转发递给彼端实例的 API 调用,按其来源实例的出站流量裁决,绝不按回环流量裁决:每个被转发的请求都在一个指明最终实例及其所载动作的出站作用域中运行,因此带有出站策略的 home 会就每个请求询问该策略;若该 home 受网络治理,则把策略取得的许可放在 `x-dsh-network-permit` 中。接收侧经其网关审查器读取同一作用域:在受管实例上,协调器 Grant 只有携带有效许可才能到达业务端点,且该许可随该次调用消费;远程运行时自身的控制端点、网络治理与 peer 配对不在其列。`remoteRuntime.status` 报告运行时最终确定的实例 id,转发即归属于它。

## 连接 API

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
