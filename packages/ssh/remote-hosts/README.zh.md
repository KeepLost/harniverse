# @deepseek-ai/dsh-remote-hosts

[English](README.md) | 中文

本地权威远程主机协调器参考。`RemoteHosts` 同时是具名及默认导出的 `TypertRemoteService`，注册为 `ctx.remoteHosts`。`RemoteHostsProvider` 是服务定义，本类是服务提供者，Typert 管理客户端和可信本地代理插件是消费者。必需注入为 `remoteHostSsh`、`credentials`、`settings`。SSH 和凭据实现均可通过插件替换。

## 配置与所有权

`artifactsRoot` 必须是本地绝对目录，包含按 `linux-x64`、`linux-arm64`、`darwin-x64`、`darwin-arm64`、`win32-x64`、`win32-arm64` 命名的原生产物目录。所选目录必须包含[远程服务器产物](../../../apps/remote-server/README.md#artifact-and-build-commands)，包括清单与摘要；只需准备实际使用的平台。`dshHome` 覆盖本地注册表目录，否则采用标准 `DSH_HOME` 解析。`startupTimeoutMs` 默认 60000，`requestTimeoutMs` 默认 30000，两者均为不超过 2147483647 的正整数。`heartbeatIntervalMs`（默认 10000）设置已连接会话对远端运行时无主退出窗口的 `status` 保活周期。`reconnectDelaysMs`（默认从 1s 到 60s 共十次）规定已建立会话掉线后的重试节奏；时间表用尽即停止重试。

本地 `remote-hosts.json` 格式为 `{ version: 1, hosts: HostRecord[] }`，主机 ID 是带品牌类型的 UUID `RemoteHostId`。文件只保存主机配置和凭据引用，不保存凭据值或连接状态。组合应用负责独占本地 Harness home；注册表写入串行化，通过私有临时文件原子重命名提交。主机操作按 ID 排队，不锁住其他主机。外部修改注册表后应重新加载插件。

远端 `dshHome` 与本地目录相互独立，必须使用所选远端平台的绝对路径。未指定时，用 SSH SFTP `realpath('.')` 加上 `.dsh`；Windows 的 `/C:/...` SFTP 路径规范为 `C:/...`。远程应用持有 home 租约并拒绝重复进程。

## 管理 API

Remote 命名空间为 `remoteHosts`。`list()`、`keyFilePicker()` 与 `listSshConfigHosts(config?)` 要求 `harniverse.observe`；`upsert(input)`、`removeHost(id)`、`verify(input)`、`pickKeyFile()`、`listKeyFiles(input)`、`connect(input)`、`disconnect(id)`、`upgrade(id)`、`revoke(id)`、`installArtifact(input)` 与 `pickArtifactFile()` 要求 `harniverse.administer`。正常授权的本地所有者可调用这些方法。即使界面正在显示远程工作区，管理请求也必须始终发往原始本地主机。

`removeHost` 是本地 `ctx.remoteHosts.remove(id)` 方法导出的 Remote 名称。Client Gateway 的命名空间 Service 自身用 `remove` 卸载方法，因此同名 Remote 方法无法挂载。

`upsert` 完整替换主机配置。创建时省略 `id`，编辑时保留返回的 ID。默认值为 `port: 22`、`reverseMappings: []`、`storeCredentials: false`。已连接主机必须先断开再编辑。必填字段为 `name`、`host`、`username`、`fingerprint`、`platform`（`linux`、`darwin`、`win32`）、`architecture`（`x64`、`arm64`）、`authentication`。两个可选字段选择 SSH 客户端：`transport`（`ssh2`，默认；或 `openssh`，即系统 OpenSSH 客户端，需要密钥或 agent 登录）与 `proxyJump`（`[user@]host[:port]`，仅由系统客户端到达）。未知字段被拒绝。

认证形式为 `{ kind: "password", passwordRef? }`、`{ kind: "key", privateKeyRef?, keyPath?, passphraseRef? }` 或 `{ kind: "agent", socket }`。SSH agent 套接字或 Windows 命名管道必须显式指定。引用名遵守凭据服务的 POSIX 标识符格式。私钥要么是引用内容（`privateKeyRef`），要么是保留在记录上的宿主本地文件路径（`keyPath`）——路径只是普通字符串，因为它指向 Host 所在机器上的文件，由 Host 在使用时自行读取；提交的秘密二选一：`privateKey` 或 `privateKeyPath`。

`verify({ host, port?, username, secrets })` 执行保存主机前必须通过的连通性检测。它使用提交的凭据完成身份验证，接受本次尝试的主机密钥，并运行一条固定探测命令，返回 `{ fingerprint, platform, architecture }`。

`keyFilePicker()` 报告当前组合提供的交互形态——宿主能打开自己的选择器时返回 `{ kind: 'native' }`，否则返回 `{ kind: 'browse' }`——客户端据此渲染对应的入口而不是猜测。它是路由探针；`pickKeyFile()` 是其中 `native` 一侧的交互。`pickKeyFile()` 服务于登录表单的密钥文件入口：它经 `ctx.get('directoryPicker')`（唯一的可选注入——没有 `native` 能力的组合会以 `KEY_PICKER_UNAVAILABLE` 快速失败，例如探针后组合被卸载的竞态）打开以操作者 `~/.ssh` 为起始目录的宿主原生单文件选择器，并返回 `{ path }`——所拾取文件的宿主本地路径，正是 `AuthSecrets.privateKeyPath` 保存的值；操作者取消时该字段不存在。`browse` 一侧是由 `listKeyFiles(input)` 供应的应用内列表：每次列出 Host 所在机器的一个目录层级——目录在前、文件在后、各自按名字排序——以操作者的 `~/.ssh`（不存在时为其家目录）起始，上限 1000 条，触限时置 `truncated`。目录进入下一层；文件直接选中，因此操作者落在具体的密钥文件上，绝不会停在目录。相对路径以 `INVALID_INPUT` 拒绝；不可读的层级上报 `KEY_DIRECTORY_UNREADABLE`。密钥凭据是宿主本地路径，绝不是上传：Host 在使用凭据时——`verify` 与 `connect` 时——自行读取文件，上限 64 KiB（`KEY_FILE_TOO_LARGE`）；使用时消失或不可读的文件上报 `KEY_FILE_READ_FAILED`；外来选择器失败被收敛为 `KEY_PICKER_FAILED`。每个失败都以载波已注册的 `remote-host-failed` 码过线，上述本包错误码放在 `details.reason` 里——载波错误码是封闭集合，客户端按 reason 匹配，绝不按 `code`。

返回的 `fingerprint` 就是该连接自身观测到的主机密钥，`platform` 与 `architecture` 则是目标主机给出的回答。它们正是 `upsert` 随后保存的值：记录下来的固定指纹来自一次登录已成功的连接，而探测到的目标平台也免去了让操作者声明主机自身已知信息的多余步骤。检测优先接受 POSIX 的 `uname` 回答，若目标是 Windows 默认 shell，则改用 PowerShell 重试；若回答未给出可部署的平台或架构，则判定检测失败。已保存的凭据由后续全新检测重新验证，因此指纹变化会表现为检测失败，而不会退回某个已存的批准记录。

### 具体 UI 提交

独立核验指纹后，UI 提交以下完整 JSON 参数。密码仅为文档示例数据：

```json
{
  "input": {
    "name": "Build workstation",
    "host": "build.example.org",
    "port": 22,
    "username": "runner",
    "fingerprint": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    "platform": "linux",
    "architecture": "x64",
    "dshHome": "/home/runner/.dsh-remote",
    "authentication": { "kind": "password" },
    "secrets": { "kind": "password", "password": "documentation-only-password" },
    "storeCredentials": true,
    "reverseMappings": [
      { "localHost": "127.0.0.1", "localPort": 11434, "remoteOriginalOrigin": "http://127.0.0.1:11434" }
    ]
  }
}
```

向 `POST /api/remoteHosts/upsert` 发送现有 Connection 信封：`type` 为 `client-request`，`rpcId` 为唯一请求 ID，`method` 为 `remoteHosts/upsert`，`payload.args` 为上面的参数对象。响应为同一 `rpcId` 的 `server-response`，含 `result: { ok: true, value: RemoteHostView }` 或标准错误结果。生成的 `./remote` 客户端负责信封。密钥认证使用 `authentication: { kind: "key" }` 和 `secrets: { kind: "key", privateKeyPath, passphrase? }`（宿主本地路径——Host 在使用时读取文件），或 `secrets: { kind: "key", privateKey, passphrase? }`（内联内容，例如粘贴的文本）；仅当 `storeCredentials: true` 时持久保存登录，保存的记录相应保留 `keyPath` 或 `privateKeyRef`。返回的主机视图从不包含密码、私钥或口令值，已保存的路径也永不离开 Host。

假设返回的主机 ID 为 `84fbdabb-7814-4d13-a19a-5afeb7b1eb50`，以下是发往 `POST /api/remoteHosts/connect` 的完整已保存凭据连接请求：

```json
{"type":"client-request","rpcId":"host-connect-1","method":"remoteHosts/connect","payload":{"args":{"input":{"id":"84fbdabb-7814-4d13-a19a-5afeb7b1eb50"}}}}
```

临时登录先不带 `secrets` 调用 upsert，再调用 `connect({ id, secrets: { kind: "password", password }, storeCredentials: false })`。`connect({ id })` 解析已保存引用。`connect` 中显式设置 `storeCredentials: true` 会在连接前保存提交的凭据。并发连接合并，首次受理的参数生效；已连接时再次 connect 会重新同步设置和凭据。Upsert 拒绝未获存储同意的 secrets，不会悄悄保留或丢弃。

`list()` 返回配置，以及 `state`（`offline`、`connecting`、`deploying`、`connected`、`error`）、可选的固定脱敏 `error`，以及——仅在 `state` 为 `deploying` 时——可选的有界 `progress`（`{ phase, current, total }`），指名当前部署步骤；`uploading` 携带按文件的计数，其余阶段一律为 `1`/`1`，且值绝不包含命令输出或秘密数据。`reconnecting` 出现在已建立的连接掉线之后；`updateAvailable: true` 标记运行着与本地制品不同 release 的已连接运行时；`restarting` 与 `cleaning` 阶段属于版本更替。UI 轮询进度；不返回本地隧道端口或访问令牌，不发出未类型化事件。

### 连续性、版本与制品

已建立的会话掉线后进入 `reconnecting`，按 `reconnectDelaysMs` 以已保存的登录重试；此间发出的请求最多等待一个 `requestTimeoutMs`。部署、登录或主机密钥问题以其自身的诊断结束重试，`disconnect` 亦可将其停止。建立阶段的失败直接报告原因——`CONNECT_FAILED`，系统客户端缺失时为 `TRANSPORT_UNAVAILABLE`——不进行重试。

附着时，运行时报告的 release 与本地制品比对。运行着其他 release 的空闲运行时会被停止、清理并重新部署，然后会话才附着；忙碌的运行时保持不动，视图报告 `updateAvailable: true`。`upgrade(id)` 把空闲的已连接运行时重启到本地已安装的 release：忙碌的运行时以 `REMOTE_BUSY` 拒绝并保留会话，反向映射与心跳在重启后依然有效。运行时通过其自身的 `shutdown` 请求停止；早于该请求的运行时由其经验证的 Node 发送信号结束。`revoke(id)` 让运行时忘记本协调器的授权并断开连接；从未部署过的主机无可撤销。

`installArtifact({ path })` 校验一份主机本地的制品——`<platform>-<arch>` 目录，或恰好包含一个该目录的 `.tar`、`.tgz`、`.tar.gz` 压缩包——并在 `artifactsRoot` 下原子替换该目标。压缩包在解压前先被列出并限制大小（`INVALID_ARTIFACT_SOURCE`），解压出的文件树必须与自身清单一致（`INVALID_ARTIFACT`）。`pickArtifactFile()` 是原生文件选择器的一半，起始目录为操作者的下载目录。`Remote Server Artifacts` 工作流为每个发布 tag 构建这些压缩包；本地构建命令为 `pnpm run build:remote-server --output <dir>/<platform>-<arch>`。

`listSshConfigHosts(config?)` 列出 OpenSSH 客户端配置——默认为操作者的 `~/.ssh/config`——中的具体 `Host` 别名，以及客户端自行解析出的地址、端口、用户、身份文件与跳板机，供管理界面将其采纳为主机记录。协调器自身的连接从不读取该文件；只有系统客户端的跳板一跳会使用它。

## 部署、认证与同步

传输前验证清单摘要、平台、架构、路径、每个本地文件的哈希和可移植树内链接。链接物化为已校验的普通文件树，避免依赖 Windows 符号链接权限。上传写入私有随机暂存目录，验证全部成功后才成为 `server/releases/<manifest-digest>`。现有发布目录也重新验证，并拒绝额外文件；不执行或复用不完整暂存目录。所选产物目录不存在时，需要它的连接以 `ARTIFACT_NOT_FOUND` 失败；存在但检验不过时以 `INVALID_ARTIFACT` 失败。Host 只记录被吞原因的错误名与错误码——绝不记录消息——使面向操作者的失败文案停留在封闭的 reason 上。部署随推进通过视图的 `progress` 字段发布当前步骤：`checking-artifact`、`uploading`（按文件计数）、`verifying`、`authorizing`（bootstrap 授权）、`starting`、`forwarding`（回环隧道）与 `synchronizing`（设置与凭据）。 在管理上禁止 TCP 转发的服务器经由 exec 通道获得同一条隧道：每个被代理的套接字都在已部署 release 的 Node 上运行一个标准流桥。

运行复制的 Node 前，Linux 使用 `sha256sum`，macOS 使用 `shasum -a 256`，Windows 使用 PowerShell `Get-FileHash`。随后由已验证的 Node 校验完整传输树并恢复执行位。原生哈希命令失败即中止。远端不需要源码、全局 Node、包管理器或依赖安装。原生哈希工具及可信私有路径祖先是前提；可在执行过程中替换文件的同用户攻击者不在此信任边界内。

POSIX 使用正确引用路径的 `nohup env`，重定向标准输入和日志。Windows 使用编码 PowerShell，通过 `Win32_Process.Create` 在 SSH 进程作业之外创建引导进程，再以 `Start-Process` 启动，显式指定目录、参数、环境和日志。检查 WMI 返回码，Windows 策略必须允许该操作。断开或卸载插件均不终止远程进程。

每个本地主机 ID 对应随机 AES-256 密钥和 P-256 签名私钥，仅通过本地 `ctx.credentials` 引用保存。复制的 Node 使用标准输入 JSON 调用现有认证注册表 API，引导 API-client 所有者授权。复用要求固定授权名、公钥、有效状态和全部能力匹配；冲突中止，不静默替换授权。签名私钥永不传输。AES 密钥仅通过已认证的运行时 RPC 解锁。

发现过程验证 `server/endpoint.json`。活动 PID 必须通过认证的状态 RPC 返回相同启动 ID、平台和架构。活动但身份不符或不能认证的端点失败，不另启进程。缺失或已死的端点触发后台启动并在启动期限内轮询。支持随应用提供的回环 HTTP；自定义 HTTPS 端点在证书信任集成前明确拒绝。

SDK `GrantAccess` 使用 SHA-256 IEEE-P1363 签名挑战，并合并访问令牌续期。运行时请求采用真实 Connection/Typert JSON 信封。解锁后发送完整凭据替换及物化后的本地模型/搜索设置。每个同步分节都是仅限 Host 的 `settings.materialize(ns)` 快照——owner 钩子把环境派生事实（如环境凭据引用）解析进去——未注册钩子的命名空间回退到解析值；进程环境绝不复制。物化分节明确携带本地组合默认值；匹配反向映射的模型/搜索来源会在同步前改写为该映射分配的远端回环端口。省略的命名空间由运行时重置。只解析支持的已注册设置模式中标记为 `role('credential-ref')` 的字段，并经凭据服务解析；递归处理对象、字典、数组和交叉类型；含引用且分支不明确的联合/变换拒绝。排除无关本地秘密和协调器自有引用，且超出可引用密钥形态的提供方原生凭据体系（OAuth 流程、AWS 风格签名链）不予物化——这些路由同步后没有可用凭据。设置逐命名空间提交，不是全局事务；失败后再次 connect 可收敛。

## 同进程代理与反向映射消费者

搜索模式还允许在 `apiKeyEnv` 旁配置字面量 `apiKey` 秘密。同步从远程设置中移除这些字面量字段，将其有效值放入对应的加密凭据引用。同一引用对应冲突的字面量值，或秘密字段结构不受支持时，操作明确失败；协调器不会将提交的搜索密钥保存到远程明文设置中。

`request(id, path, init?)` 不是 Remote 方法。输入为已连接主机和同源 `/api/` 路径，自动注入当前远程令牌，移除本地浏览器授权、Cookie 和 Origin，拒绝重定向及 `remoteHosts` 管理路径，返回包含流式正文的 `Response`。`openWebSocket(id, path, signal?)` 使用相同的路径栅栏和 Access Token 打开远端事件 socket；`authentication(id)` 只暴露最近一次非机密远程响应身份，用于 expected-principal 转换。本地代理使用这些所有者权限传输前，必须对每个调用者和操作授权，并保留原始本地管理路由。

受信任的同进程 Consumer 可直接触达一台已连接的主机。`origin(id)` 在等待进行中的重连至多一个请求超时后,返回其活跃转发的回环 origin `http://127.0.0.1:<forwardPort>`;此时未连接的主机报 `NOT_CONNECTED`。`grant(id, { name, publicKey, capabilities })` 经与协调器自身授权相同的已验证 Node 脚本,确保已连接运行时的认证注册表中存在一条 API 客户端 Grant:同名既有授权必须携带同一公钥与每一项请求的能力,其他形态都是冲突。主机记住它引导的每一条 Grant,`companions(id, names)` 为更早进程创建的 Grant 重新登记,因此 `revoke(id)` 会连同协调器授权一起忘记它们。三者都不是 Remote 方法。

每个反向映射显式指定 `localHost`、`localPort`、精确 HTTP(S) `remoteOriginalOrigin`，不允许路径、凭据、查询或片段。没有隐式 localhost 转发。`reverseMappings(id)` 仅向可信同进程消费者返回相同配置和已分配远程回环端口 `remotePort`。同步期间，选定模型/搜索命名空间中匹配的来源字符串会变为 `http(s)://127.0.0.1:<remotePort>`，同时保留路径。因此提供者流量只使用显式配置的反向映射。

`disconnect` 关闭 SSH 和转发；远程代理、加密状态和解锁凭据持续到远程进程关闭。`removeHost` 还会删除本地记录，但不撤销远程授权或删除远程文件。协调器生成的凭据引用（包括替换后的登录引用）保留用于明确恢复或清理。远程 home 仍需访问时，不应删除 AES/签名引用。

## 在远程账号下诞生子实例

`createChild(id, input)` 是显式的出生路径，也只有它会创建网络边：升级、`connect` 与 Grant 引导都不会。它不是 Remote 方法，没有浏览器路由能到达它；它只存在于 `RemoteHosts` 类上，不在 `RemoteHostsProvider` 之上。本 home 必须受一个网络管辖——作为它的根，或作为它之下的一个节点——经 `ctx.get('networkAuthority')` 上的网络权威服务到达，而且已连接主机的 SSH 登录必须是子实例将要运行所在的账号，因为该账号的宿主准入 socket 位于仅属主可进的目录，只有它自己的进程能到达。`input` 携带子实例（`childId`、`childKey`）、其 `hostAccountId` 与 `canonicalHome`、出生条款（`parentDeath`、`basis`、`approvals`、`freeExceptions`），以及在调用方可信入口捕获的 `initiation`；缺省即为 agent 运行之外的本地调用方。服务从权威与本 home 补齐其余一切——网络、根以及根被钉住的密钥，均按权威所报告；作为上级的本 home，连同它自己的身份与密钥；它持有的版本；以及新铸的 `opId`、`edgeId` 与 `admissionId`——并用本 home 自己的 `peers/identity.pem` 签署命令；该文件位于协调器的 `dshHome` 之下，由 peer-protocol 共享的密钥读取器读取，只读而绝不在此铸造。

它会在任何东西到达主机之前拒绝。`INVALID_INPUT` 回答格式错误的请求或主机身份：id 必须是小写 UUID，密钥必须是 base64url 的 SPKI EC 公钥，签名必须是 base64url，一个请求最多携带 16 个批准与 64 个自由例外，`session` 发起来源携带其日志位置而 `caller` 发起来源不携带；`HOST_NOT_FOUND` 指明未知主机；`NOT_ROOT` 表示没有组合权威、此处尚未登记网络，或该网络只提供读取；`NOT_CONNECTED` 表示主机未连接；`IDENTITY_UNAVAILABLE` 表示 home 没有可读的 EC 身份密钥。请求按网络自己的字段规则校验，因此绝不会为一条会被根判为格式错误的命令去预留占位。

越过这些检查之后，SSH 只是载体。每个占位操作都在已连接主机上以该登录身份运行 `dsh host-slot <operation>`——即 `<release>/node <release>/app/node_modules/@deepseek-ai/dsh/lib/bin.js host-slot <operation>`，使用 release 自身已验证的 Node，以及产物构建随 app 一并交付的已部署 `dsh`——请求作为 stdin 上的一个 JSON 文档；调用方提供的任何内容都不会进入命令行。在签名任何内容之前，出生命令经权威的 `recordEntry` 记入本 home 的入口记录，按 `input` 所携带的 `initiation`：agent 运行之外的本地调用方请求的出生留下一条入口记录——时间、principal 及其认证方式、操作号，以及请求了什么——而来自 agent 运行的出生不留记录。顺序即 [dsh-network-governance](../../network/network-governance/README.md) 中 `enrollBirth` 的契约：账号的宿主准入服务 `reserve` 占位，并应答一张绑定了确切命令摘要的票据；权威的 `rootPort()` 凭该票据提交 `child.create`——在根上就地提交，在节点上经通往其根的链路提交；服务仅凭该端口应答的根签名记录 `activate` 占位。`reserve` 发送 `{ account, request }`，账号位于请求之外；`release` 发送 `{ account, decision }`；权威报告了根的 `controlOrigin` 时，预留请求携带它而任何命令都不携带，因此出生身份从中启动的占位指明其根的控制通道在哪里可达；每个操作发送的都是 [`dsh host-slot`](../../../apps/cli/README.md#host-account-admission) 所记载的文档，其背后的登记处归 [network-host-admission](../../network/network-host-admission/README.md) 所有。

结果是序列的结果加上新铸的 `opId`，管理界面可据此查询该操作：`born`（该账号现由新身份受管）、`committed`（网络持有这次出生，但宿主拒绝激活占位；`refusal` 是宿主自己的记录）、`refused`（根拒绝了；当 `sealed` 为 true 时操作 id 已先被封存，且预留已被中止）、`stale`（版本已前移，预留已释放）或 `unknown`（无法询问根，预留保留）。入口记录容纳不下这次出生的记录的 home，以 `ENTRY_LOG_UNAVAILABLE` 拒绝，此时尚无任何内容被签名或到达主机，无可对账；来自 agent 运行的出生不需要记录。宿主服务在 `reserve` 或 `abort` 处的类型化拒绝以 `RemoteHostRefused` reject——`reason` 为 `HOST_REFUSED`，`rejection` 是宿主所报告的 `{ reason, detail, retry }`；载体命令失败、被杀或应答了不可用的内容时以 `HOST_SLOT_FAILED` reject；载体传输失败时以 `OPERATION_FAILED` reject。一次 reject 可能留下仍被持有的预留，或留下占位仍待处理的已提交出生，因此协调器会在调用 reject 之前记录用于对账的 `opId`。

## 验证

在仓库根目录使用已安装的可执行文件：

```sh
node_modules/.bin/vitest run --config packages/ssh/remote-hosts/vitest.config.ts
node_modules/.bin/tsc -p packages/ssh/remote-hosts/tsconfig.json --noEmit --incremental false --composite false
node_modules/.bin/tsx packages/ssh/remote-hosts/check-tests.ts
node_modules/.bin/oxlint --config .oxlintrc.json packages/ssh/remote-hosts
node_modules/.bin/tsc -p packages/ssh/remote-hosts/tsconfig.json --incremental false --composite false
node_modules/.bin/tsx packages/ssh/remote-hosts/build-typert.ts
```

随后在本包目录运行 `../../../node_modules/.bin/tsdown --config tsdown.config.ts`。类型检查依赖已安装的声明依赖；`check-tests.ts` 纳入新运行时和加密提供者源码，不重建其他包。[测试](tests/) 涵盖 Loader 组合、真实本地认证 HTTP、Linux 原生部署/哈希执行、模拟 SSH 边界、严格生成的 Remote 模式和续期并发；夹具关闭所有本地服务器并删除隔离 home。

## 模型体验

没有新增工具、提示词或 Session 事件；现有远程插件负责模型可见工作，同步设置和显式选择的凭据决定其配置。

#### KV Cache 影响

不直接修改前缀；缓存行为由现有模型提供者设置决定。

## 已知限制与待办工作

- 共享锁文件、Host 聚合、源码别名、bundle、根构建、目录及中央 Agent Note 注册由外部集成负责，本次包级交付不修改这些文件。
- 本地凭据存储安全由选定的可写提供者负责。远端加密提供者拒绝 `set`，不能直接充当本地可写权威库；如需本地加密写入，必须提供单独实现。
- 真实 macOS/Windows OpenSSH 部署和断线持久性必须在相应原生主机验证。Windows CIM 后台启动受账户策略影响；包测试不能证明这些平台保证或所有平台的完整产物启动。
- 重连与升级都会重新发送完整的同步；设置不做实时订阅，被替换的协调器凭据引用不做垃圾回收。
- **Consumer-visible gap** —— 载体不能切换账号：`hostAccountId` 必须是已连接主机的 SSH 登录账号，且已连接的 release 必须在其 app 旁携带已部署的 `dsh` CLI。
