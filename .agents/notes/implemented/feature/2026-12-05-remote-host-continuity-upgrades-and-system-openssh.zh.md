# Agent Note：远程主机会话在掉线后存活、原地升级，并可经由系统 OpenSSH 客户端运行

Status: implemented

[English](2026-12-05-remote-host-continuity-upgrades-and-system-openssh.md) | 中文

## 问题

remote-host 协调器曾把它的 SSH 连接当作会话本身。连接掉落后会话即告结束，不做任何重试；随后远端运行时在无主窗口之后自行终止，正在运行的回合随之消亡。已部署的运行时一直停留在它启动时的 release 上，升级意味着手工部署到一个新的主目录，被取代的 release 不断累积。协调器的授权一直留在远端主机上，直到有人手工移除。承载连接的只有内置的 ssh2 客户端：没有跳板机，没有依赖操作者自身 OpenSSH 环境的身份，对于 `sshd` 禁止 TCP 转发的主机，除非其 release 已提供桥接，否则无法附着。远程服务端制品只能在操作者自己的机器上构建，因为没有任何持续集成产出它们。所有者点名的参照 [Orca](https://github.com/stablyai/orca) 以重连阶梯维持会话、在连接时部署其服务端、在系统 `ssh` 上运行第二种传输，并在其发布中提供服务端包。

## 决策

**会话比传输活得更久。** [`dsh-remote-hosts`](../../../../packages/ssh/remote-hosts/README.md#continuity-releases-and-artifacts) 新增 `reconnecting` 状态：已建立的连接掉落后，会话以已保存的登录按 `reconnectDelaysMs`（1s 到 60s，共十次）重试；此间发出的请求最多等待一个 `requestTimeoutMs`；只有重建传输失败才会重试——部署、登录或主机密钥问题以其自身的诊断结束重试。每台主机只运行一个重试循环；等待期间的第二次掉线并入同一循环。会话保有自身的控制器，因此心跳、反向映射与授权都由与首次连接相同的 `establish` 重新建立。

**无主的运行时忙碌时继续服务。** [`dsh-remote-runtime`](../../../../packages/ssh/remote-runtime/README.md#ownerless-exit) 报告 `busy`——有 agent 正在运行回合、有待处理输入，或有终端存在所有者活动——并仅在空闲之后，或在 `ownerlessMaxMs`（24 小时）之后无视活动地发出 `remote-runtime/ownerless`。`shutdown()` 与 `revokeGrant(name)` 加入其 Remote 契约；remote-server 应用以自身的优雅停止回应 `remote-runtime/shutdown`，并把它所处 release 的摘要作为 `Config.release` 传入。

**运行时更替版本，而不是等待重新部署。** 附着时协调器把运行时报告的 release 与本地制品比对：运行着其他 release 的空闲运行时经由 `shutdown` 停止——早于该请求的运行时则由其经验证的 Node 发信号结束——清理被取代的 release，在本地 release 上启动，然后会话才附着；忙碌的运行时保持不动，由视图报告 `updateAvailable`。`upgrade(id)` 按请求执行同样的更替，并以 `REMOTE_BUSY` 拒绝忙碌的运行时，同时保留会话。

**授权可以被吊销。** `revoke(id)` 在该授权所认证的会话上发送 `revokeGrant`，随后断开；从未部署过的主机无可撤销。该授权是协调器留在远端主机上的唯一凭据，因此吊销它就是移除访问的全部。

**被拒绝的转发通道获得一条标准流桥。** `forward(remoteHost, remotePort, signal, { bridge })` 携带调用方编写的命令；当服务器在管理上禁止 `direct-tcpip` 时，传输回退到它。协调器提供一段在已部署 release 的 Node 上运行的 `net.connect` 脚本，因此除该 Node 之外不需要任何远端工具。

**系统 OpenSSH 客户端是同一契约之后的第二种传输。** 主机记录上的 `transport: 'openssh'` 选择 [`OpenSshTransport`](../../../../packages/ssh/remote-hosts-ssh/README.md#transports)：一个多路复用主进程完成身份验证，每个操作都是主进程所服务的客户端进程。主进程不读取任何客户端配置（`-F none`），仅提供公钥，习得主机密钥；提供方在任何操作借其运行之前，把该密钥与已批准的指纹比对——与 ssh2 传输检查的是同一个固定指纹，只是晚一刻观察到。私钥物化到该连接的私有目录中，受保护的副本经管道一次性解密；agent 即其显式指定的套接字。`proxyJump` 仅为跳板一跳读取操作者自己的 `~/.ssh/config`，其中的别名、身份与已信任密钥因此得到尊重，而目标一跳不暴露给该配置。

**制品来自持续集成，并在本地安装。** `Remote Server Artifacts` 工作流为 `linux-x64`、`darwin-arm64`、`darwin-x64` 与 `win32-x64` 原生构建远程服务端，每个目标上传一个压缩包，并通过协调器自己的 `installArtifact` 安装它作为证明。`installArtifact({ path })` 在解压前按清单条目限制压缩包，把解压出的文件树与其 manifest 比对，拒绝 manifest 未予说明的文件，并原子替换目标。

**管理界面呈现这一切。** [`ui-remote-hosts`](../../../../packages/client/ui-remote-hosts/README.md) 渲染重连中状态，在主机行上提供「升级」与「吊销授权」，经抽屉安装制品，从操作者的 OpenSSH 配置采纳主机，并选择 SSH 客户端及其跳板机。

## 考虑过的替代方案

- **在传输内部重连。** 传输可替换，且既不拥有反向映射，也不拥有心跳与授权引导；传输层的重试返回的连接，协调器仍须在其上重建其余一切。协调器循环执行的是完整的 `establish`。
- **照旧让无主窗口终止忙碌的运行时。** 那正是缺陷所在：回合随之消亡。现在的界限是所有者的缺席时长 `ownerlessMaxMs`，而不是它的第一次沉默。
- **为每项功能在 `RemoteHostSshConnection` 上新增传输方法。** 系统客户端一项也不需要：它实现既有契约，因此替换提供方保持同一形状，协调器也无须知道是哪个客户端承载着会话。
- **用 `-J` 连接跳板机。** OpenSSH 会把 `-F none` 传给跳板一跳，操作者配置中的别名在那里无法解析。显式的 `ProxyCommand` 仅为跳板一跳读取该配置。
- **用 `ssh-keyscan` 固定主机密钥。** 它无法穿过跳板机。经主进程习得密钥并在使用前比对，覆盖所有路径。
- **桥接使用多路复用客户端。** 多路复用客户端从不报告被拒绝的 exec 通道（在 OpenSSH 9.6 上观察到：它会一直等到主进程离开）。桥接使用普通登录，每个被接受的套接字握手一次。
- **不设主进程、每个操作一个进程，即 Windows 所需的方式。** 它们不提供连接丢失的信号，而重连决策依赖该信号；本地主机为 Windows 时报告 `TRANSPORT_UNAVAILABLE`，而不是给出一个永不重连的会话。
- **把制品发布为 release 附件。** 仓库只向 npm 发布，不创建 GitHub release。发布 tag 上保留九十天的工作流制品不需要新的发布路径。

## 后果

网络变化不再终结远程会话或其上运行的工作，重连会重新发送完整的同步。升级拒绝忙碌的运行时并保持会话附着；远程映射与心跳在重启后依然有效。吊销主机会使其断开，因为该授权认证的正是这条会话。系统客户端需要 OpenSSH 多路复用，因此它服务于 Linux 与 macOS 本地主机，不接受密码登录，并在拒绝 exec 请求的服务器上让命令等待到操作期限。`linux-arm64` 与 `win32-arm64` 的制品仍只能在各自的主机上构建。`dsh-remote-runtime` 现在依赖 `dsh-authentication-local` 与 `dsh-terminal`，以报告忙碌状态并吊销授权。

## 必需的验证

`remote-runtime`、`remote-hosts`、`remote-hosts-ssh` 与 `ui-remote-hosts` 逐文件 100% 覆盖。系统客户端的测试套件以真实的 `ssh`、`sftp` 与 `ssh-agent` 可执行文件对协议夹具运行；针对真实 `sshd` 的一次运行验证了 verify、exec、SFTP 权限、转发、反向转发、`AllowTcpForwarding no` 服务器上的桥接、经别名的跳板，以及加密私钥。协调器测试套件经由真实组合驱动重连、版本更替、吊销与制品安装。`Remote Server Artifacts` 工作流证明每个目标都能构建并安装。
