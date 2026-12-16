# @deepseek-ai/dsh-remote-runtime

[English](README.md) | 中文

`RemoteRuntime` 是默认导出的 `TypertRemoteService`，注册为 `ctx.remoteRuntime`，依赖 `agents`、`authentication`、`credentials`、`settings` 和 `webServer`。凭据服务必须是实际的 [`EncryptedCredentialProvider`](../../credentials/credentials-encrypted/README.md) 实例，不能用结构相似的对象代替。启动也会拒绝认证绕过以及非 `127.0.0.1` 监听地址。

## 控制契约

生成的 Remote 命名空间为 `remoteRuntime`。`./typert` 提供 Host 元数据，`./remote` 提供生成的客户端贡献。

| 方法 | 线上参数 | 所需能力 | 返回值 |
| --- | --- | --- | --- |
| `status()` | `{}` | `harniverse.observe` | `{ locked, bootId, platform, arch, busy, release? }` |
| `unlock(key)` | `{ key }` | `harniverse.administer` | void |
| `replaceCredentials(snapshot)` | `{ snapshot }` | `harniverse.administer` | void |
| `syncSettings(snapshot)` | `{ snapshot }` | `harniverse.administer` | void |
| `shutdown()` | `{}` | `harniverse.administer` | void |
| `revokeGrant(name)` | `{ name }` | `harniverse.administer` | boolean |

`key` 是加密提供者要求的 32 字节随机密钥，采用无填充的规范 base64url 编码。凭据快照类型为 `Record<string, string>`，替换会删除未包含的引用；`{}` 删除全部引用。设置使用现有 Session `JsonValue` 类型，而不是 `unknown`，因此 Typert 能生成严格的递归 JSON schema。先解锁，再替换凭据并同步设置；两项同步均成功后才开始 Agent 工作。远端存储是当前连接协调方的镜像而非独占租约：重复当前密钥为 no-op，换密钥即接管——旧镜像被丢弃，由调用方的完整快照重建——因此崩溃协调方的后继者总能登入。

`status().busy` 在任何存活 Agent 正在运行回合、持有待处理输入，或其终端存在所有者活动时为真；`release` 回显 `Config.release`，即组合应用声明的当前运行 release 的摘要。`shutdown()` 在响应发出后发出 `remote-runtime/shutdown`；停止的含义由组合应用负责。`revokeGrant(name)` 通过认证注册表吊销一条协调器授权 `remote-host-<uuid>` 或协调器引导的一条 peer Grant `peer-<uuid>`，并返回该授权是否存在；其他名称一律拒绝。该请求经由这条授权本身认证的会话发出，因此调用方随后结束该会话。

`assertUnlocked(): void` 是同进程消费者可调用的实际准入检查，在锁定或已释放时抛错，不等待重连。插件通过 `ctx.agents.registerAdmission()` 注册该检查，卸载插件会移除策略。新建、恢复和分叉均受驱动的准入检查约束。浏览器或 SSH 连接断开不会锁定凭据或释放 Agent。加密提供者在自身释放时擦除密钥；即使已有加密文件，新进程仍从锁定状态启动。

## 无主退出

每次通过认证的 Remote 调用都会刷新所有者存活租约。当 `Config.ownerlessExitMs`（默认 `45_000`）内没有任何所有者 RPC 到达时，运行时进入无主状态。无主运行时在 `status().busy` 为真期间继续服务，让 Agent 跑完缺席所有者发起的回合；一旦没有任何 Agent 在运行回合或持有待处理输入，它按饥饿周期发出一次 `remote-runtime/ownerless`；自最后一次所有者接触起超过 `Config.ownerlessMaxMs`（默认 `86_400_000`，不得短于退出窗口）则无论是否仍有活动都会发出。之后的所有者接触会重新武装下一周期。remote-server 应用订阅该事件并通过可执行文件的优雅停止自行退出，因此本地实例死亡不会留下持有独占 home 租约、以 `REMOTE_RPC_REJECTED` 拒绝后继者的孤儿进程；重连的协调方则会发现同一次启动仍在运行。协调方会话通过周期性 `status` 保活（`remoteHosts.heartbeatIntervalMs`，默认 `10_000`）维持租约。


## 设置同步

快照按命名空间包含完整、未脱敏的本地**用户设置节**。支持 `llm-deepseek`、`llm-pi-ai`、`agent-default-model`、`model-profiles`、`model-routes`、`web`、`web-deepseek-api`、`web-search-exa`、`web-search-perplexity`、`web-search-tavily`、`web-search-brave`、`web-search-kagi`、`web-search-cloudflare` 和 `web-firecrawl`。

提交的每个命名空间必须已经在远端注册，且值必须为对象。未知、无关或未注册的命名空间在写入前被拒绝。插件通过 `ctx.settings.replace()` 替换每个受支持且已注册的命名空间，保留其所有者的 schema 和语义验证。省略的命名空间收到 `{}`；省略的字段重新继承组合值与 schema 默认值。无关设置保持原样。若本地组合默认值需要覆盖远端默认值，应明确提交本地解析后的值。

并发快照在调用时复制并串行处理。各命名空间独立提交：验证或持久化失败时，之前的设置节可能已经提交。重试同一完整快照即可收敛；设置提供者没有跨命名空间事务。不要使用脱敏的 UI 描述符构造快照。

## 端点发现

`Config.dshHome` 覆盖发现目录，否则按标准 `DSH_HOME` 规则解析。服务端应用为凭据与发现使用同一个主目录，并通过共享启动库持有独占主目录租约。

启动原子发布 `server/endpoint.json`，内容为 `{ version: 1, host: "127.0.0.1", port, protocol, pid, bootId }`。端口是操作系统实际分配的监听端口；协议为 `http:` 或 `https:`。文件不包含密钥、凭据、令牌或签名材料。POSIX 上 `server/` 权限为 `0700`，文件为 `0600`。Windows 在写入前通过系统 PowerShell 设置受保护、仅允许当前用户访问且可继承的 DACL。符号链接形式的服务器目录会被拒绝。释放时，仅当启动标识和 PID 仍匹配当前实例，才删除描述符。

## 模型体验

没有直接影响：此 Host 插件不添加提示词、工具、消息或模型请求。同步的模型和搜索设置由现有所有者插件生效。

#### KV 缓存影响

没有直接影响；插件不组装模型输入。

## 已知限制与延后工作

- 依赖转发且等待重连的工作由协调器网关扩展负责；`assertUnlocked()` 仅立即拒绝未解锁的准入请求。
- 发现机制假设应用持有独占主目录租约。进程崩溃可留下描述符；SSH 消费者在使用前必须核对进程与启动标识。
- Windows DACL 及 macOS、Windows 原生部署验证需要对应宿主机。
