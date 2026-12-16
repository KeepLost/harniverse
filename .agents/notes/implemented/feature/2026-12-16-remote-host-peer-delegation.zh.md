# Agent Note: Delegation to SSH remote hosts

Status: implemented

[English](2026-12-16-remote-host-peer-delegation.md) | 中文

## Problem

"远程主机"界面让人可以连接一台 SSH 主机——这会在那台机器上部署一个 Harniverse 运行时——而 `peer` 工具让模型可以委派给一个经邀请配对的实例。两者之间没有任何连接:一台已配置的远程主机只有在属主于其上运行 `dsh peer invite` 之后才能成为委派目标,而模型没有办法把主机启动起来。四个缺口挡住了自动化之路:没有工具能连接主机;配对需要邀请令牌,而协调器自身的 Grant 不含 `harniverse.peer`;`ssh` peer 传输会另开连接、只接受密钥文件或 agent 登录,并把运行时随机的回环端口钉进 `peer-targets.json`;全新的运行时没有 `instance.json`,而 `peer/hello` 对它只读不建。

## Decision

- **协调器是信任锚,也是传输层。** `dsh-remote-hosts` 新增三个受信任的同进程方法:`origin(id)` 返回活跃转发的回环 origin;`grant(id, input)` 把协调器自身的 Grant 脚本推广到任意 API 客户端 Grant;`companions(id, names)` 让更早进程引导的 Grant 仍可被吊销。`revoke` 在忘记协调器自身授权的同时忘记伴随 Grant。三者都不是 Remote 方法。配对服务按调用解析协调器而不是注入它:静态注入会让本服务——以及每个需要它的工具——一直等到协调器的异步依赖激活为止,启动时创建的会话就会缺少这个工具。没有 preset 的组合——钉住组装后请求头的 acp-agent 示例——让服务经 `registerTool` 注册工具,并让其 ACP 服务器等待该服务:工具单独成行时,服务器在两行导入之间就接受会话,首个请求发出时没有这个工具。宿主层注册保持为显式开启,因为面向模型的目录属于 agent 的 preset,而不属于进程。
- **配对走常规通道。** `dsh-remote-peers`(`ctx.remotePeers`)按需连接已配置的主机,引导本 home 的 peer Grant——`peer-<instanceId>`,带 `harniverse.peer`——并经协调器的转发完成既有的 challenge/hello 交换。`dsh-peer-client` 中的 `pairWithGrant` 持久化一个 `remote-host` 目标,这种传输类型的调用拨号已连接的协调器会话。hello 声明 `pairedVia: 'coordinator'`,接受方在首次配对时记录它;`peer/hello` 在 `instance.json` 缺失时铸造 home 身份,遇到畸形文件仍然拒绝。
- **单一的模型入口,单一的管理工具,单一的包。** `peer` 工具经该服务解析已记录或按名称点名的远程主机,因此 `peer({ target: "<主机名>", prompt })` 一次调用即完成连接、配对与委派。带 `list`、`connect`、`disconnect` 与 `add` 的 `remote_host` 是同一个包的 `./tool` 函数插件,由 agent preset 像其他面向模型的行一样挂载;该服务只组装在 Web 应用中,因此 headless 组合既不挂载服务也不挂载工具。
- **采用受门禁约束。** `add` 只在服务的 `allowAdopt`(默认 false)下采用 OpenSSH 客户端别名,并且只从身份文件采用,因为协调器的连通性测试接受的是显式密钥。

## Alternatives considered

- **让协调器自身的 Grant 携带 `harniverse.peer`,经属主代理调用 `peer/*`**——否决:它把属主主体与 peer 主体混为一谈,请求证明仍然需要 peer 身份密钥,而且会在目标记录上留下占位的 Grant 字段。
- **复用既有的 `ssh` 传输**——否决:它排除密码登录,每次调用另开一条 SSH 连接,并记录一个每次运行时重启都会变的回环端口。
- **经属主代理驱动远程会话 API,如同本地的 `session_create` 与 `session_message`**——作为主路径否决:它要重新实现 `peer` 已经拥有的结算、续聊与工件传输。
- **把准入声明绑进签名的 hello 消息**——否决:证明格式由每个已配对 peer 共享。该声明由发起方自述,且只在首次配对时记录;远程审计日志本来就能区分协调器脚本创建的 Grant 与经邀请兑换的 Grant。

## Consequences

- 连接一台主机会部署软件,并把本实例的模型设置与凭据复制到远程机器,与"远程主机"界面的行为完全一致;现在模型可以对属主配置的主机触发这件事。
- 委派会话保持 `origin: 'peer'`,工作目录位于 `<远程 home>/peer-work/<instance id>/` 之下。headless 组合与 `dsh peer run` 无法拨号 `remote-host` 目标,后者报 `TRANSPORT_FAILED`。
- 每次解析运行一次 hello。一次 Grant 引导服务于一个协调器会话,并在失败、重连或运行时的 home 被重置之后再次进行。
- 被监视的回合所在的主机一旦断开,该 outbox 条目即失败:台账从不主动连接主机。

## Testing

- 每一处变更行为都在其所属包内先红后绿:`packages/peer/peer-protocol` 与 `peer-client` 中的协议与客户端,`peer-host` 中的接受端,`packages/ssh/remote-hosts` 与 `remote-runtime` 中的协调器,以及 `tool-peer` 中的 `peer` 工具。改动的源文件保持逐文件 100% 覆盖。
- `packages/peer/remote-peers/tests/composition.spec.ts` 在 remote-hosts 夹具之上经真实 Loader 启动本服务与两个工具,并断言两端 home 的持久状态:协调器与 peer 的 Grant、带 `pairedVia: 'coordinator'` 的 `peers.json`、带 peer 工作目录的 `peer-sessions.json`,以及本地的 `remote-host` 目标。
- acp-agent 示例的 `remote-host-tools` keyless 场景钉住携带 `remote_host` 的组装后请求头;刷新后的 `text-turn` 钉件携带新的 `peer` 指引。
