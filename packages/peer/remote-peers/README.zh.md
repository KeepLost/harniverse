# @deepseek-ai/dsh-remote-peers

中文 | [English](README.md)

远程 peer 配对服务及其主机管理工具。`RemotePeers` 是挂在 `ctx.remotePeers` 上的 `Service`,其 Service Definition 是 `RemotePeersProvider`,[`peer` 工具](../tool-peer/README.md)是它的委派 Consumer,`./tool` 是 agent preset 挂载以注册 `remote_host` 工具的 `tool-remote-host` 函数插件。该服务与协调器一起组装在 Web 应用中,并在 VM 执行世界里与其余配对面一同禁用。

## 配对

`resolve(selector)` 以精确 id 或唯一的精确名称指定一台已配置的远程主机,在其会话不在线时经协调器连接,并让本 home 与该会话触达的运行时配对。配对不需要邀请:协调器会话就是信任锚——一个 SSH 主机密钥指纹,以及协调器自己部署的运行时。服务经 `remoteHosts.grant` 在运行时上引导本 home 的 peer Grant(即邀请流程本会产生的 `peer-<instanceId>` 名称与 `harniverse.peer` 能力),经协调器的转发完成 challenge/hello 交换,并把该运行时记入 `peer-targets.json`,成为一台以主机名命名的 `remote-host` 目标。hello 会声明这是协调器准入,接受方在首次配对时把它记为 `pairedVia: 'coordinator'`。

每次解析都会再次确认配对,因此忘记了这个 peer 或其 Grant 的运行时会在下一次调用时自愈:被遗忘的 Grant 会重新引导,而 home 被重置的运行时——同一 SSH 主机下身份变了——会替换掉过期记录。一次 Grant 引导只服务于一个协调器会话;重连会再次引导。对同一主机的并发解析共用一次连接与一次 hello。

在拨号之前，服务先读取该主机的活跃配对：记录持有已关闭链路的配对，会在任何 SSH 拨号、部署、Grant 引导或 hello 之前，让 `resolve` 与 `connect` 以 `PEER_LINK_CLOSED` 失败，因为已关闭的链路永不重开，只有两端共同签署的新链路才能恢复配对——这绝不是 connect 的副作用。已钉住身份的配对所持有的开放链路由 hello 沿其自身 id 沿用；受治理且尚无链路的家，在配对被钉住之后提出新链路。身份已变的运行时保持原有行为：过期记录被丢弃，其链路的任何内容都不会被继承。`disconnect` 并非指向运行时的拨号，因此仍然允许。

## 管理面

`list()` 把每条 remote-hosts 记录投影为不含秘密的视图,携带连接状态与活跃配对的身份。`connect(selector)` 解析一台主机并返回连接后的视图。`disconnect(selector)` 关闭协调器会话;远程运行时在空闲后自行退出。`aliases()` 列出操作者的 OpenSSH 客户端配置。`adopt(alias, name?)`(仅在 `allowAdopt` 下)用该别名的第一个身份文件运行协调器的连通性测试,并保存一条密钥登录的主机记录,固定该连接出示的主机密钥;仅依赖 agent 的别名通过“远程主机”界面添加。

## 工具面

`@deepseek-ai/dsh-remote-peers/tool` 注册一个工具(名称可配置,默认 `remote_host`)与一段使用策略提示词小节,把它限制在用户问及的主机上;它注入 `remotePeers`,因此只在有服务的地方挂载。`action` 是一个封闭选择:

| 动作 | 主体 | 效果 |
| --- | --- | --- |
| `list` | 无 | 每台已配置的远程主机及其连接状态、固定诊断,以及本实例是否与其运行时配对。 |
| `connect` | `host` | 启动该主机的运行时并让本实例与其配对;首次连接某台机器会部署运行时。 |
| `disconnect` | `host` | 关闭本实例与该主机的会话;其运行时在空闲后退出。 |
| `add` | `alias`,可选 `name` | 把本机 OpenSSH 客户端配置里的一条别名采用为新的主机记录,固定该连接出示的主机密钥。 |

`host` 是一条 remote-hosts 记录的配置名称或精确 id。规范化值携带受影响的主机——`list` 为全部已配置主机，其余动作恰为一台——含 `id`、`name`、`platform`、`architecture`、`state`、可选的 `error` 以及配对的 `instanceId`；渲染文本叙述该动作。`connect` 与 `disconnect` 缺少 `host`、`add` 缺少 `alias` 时调用失败。配对服务的封闭失败会变成恢复指引——未知或有歧义的选择器、缺失的别名、没有身份文件的别名、没有协调器的组合，或被禁用的采用会提示模型去询问用户——而协调器失败则原样透传，点名主机与协调器的原因；已关闭的链路同样以 `PeerError` `PEER_LINK_CLOSED` 原样透传。

## 协调器与可用性

服务不声明注入:协调器按调用解析,因此服务自组合的第一个 tick 起即可用,挂载该工具的 preset 从不需要等待它。没有协调器的组合对每次调用都以 `COORDINATOR_UNAVAILABLE` 应答。面向模型的目录属于 agent:出厂组合经 agent preset 挂载该工具,只有没有 preset 的组合才设置 `registerTool`,由它在持有工具注册表与系统提示词的作用域里把工具注册到宿主层。一旦协调器可达——启动时,以及协调器重载之后——服务就经 `remoteHosts.companions` 为它重新登记每一条已记录的伴随 Grant,因此后续进程里的 `revoke` 也会忘记更早进程引导的 Grant。

## 配置

`dshHome` 覆盖存放身份、签名密钥与目标存储的 home;否则按标准 `DSH_HOME` 解析。`registerTool`(默认 false)为没有 agent preset 的组合把工具注册到宿主层;`toolName` 命名该工具与其 `tool:<name>` 提示词小节(默认 `remote_host`)。`allowAdopt`(默认 false)允许工具把 OpenSSH 客户端别名采用为远程主机。`pairTimeoutMs`(默认 30000)限定每次配对调用;它是 1000 到 120000 之间的自然数。

## 事件

无;本服务不注册自己的事件。

## 验证

在仓库根目录:

```sh
node_modules/.bin/vitest run --config packages/peer/vitest.config.ts packages/peer/remote-peers
```

`tests/service.spec.ts` 覆盖按需连接、Grant 引导、配对重试，以及针对真实 Loader 组装的接受端的采用，并在脚本化协调器之上覆盖拨号之前对已关闭链路的拒绝。`tests/tool.spec.ts` 覆盖 preset 插件的参数契约、叙述、失败恢复、卡片与处置。`tests/composition.spec.ts` 在 remote-hosts 夹具之上经真实 Loader 启动本服务与 `peer` 工具：一次以主机名寻址的 `peer` 调用部署并启动真实运行时、配对、委派，并从两端 home 读回持久状态。组装后的请求头是 [acp-agent 示例](../../../examples/acp-agent/README.md)的 `remote-host-tools` keyless 场景，该组合没有 preset 并设置了 `registerTool`。

## 模型体验

### 管理远程主机

#### 模型所见

一个 `remote_host` 工具,带封闭的 `action`(`list`、`connect`、`disconnect`、`add`)、可选的 `host`、可选的 `alias` 与可选的 `name`;其 schema 收录在生成的[工具目录](../../../docs/tool-catalog.md)中。一段使用策略提示词小节随它一起提供,每次结果是某一个动作的叙述:带状态的主机列表,或关于连接、断开、采用的一句话。

##### 该字段的逐字文本

```markdown
Use the remote_host tool only when the user asks about, connects to, or names a remote host. Never adopt a host the user did not name, and never disconnect a host the user is still working on.
```

#### Token 效果

固定:工具 schema 与策略小节进入每个请求。每次调用增加一行工具记录,其结果至多点名已配置的主机。

#### KV Cache 效果

只追加:schema 与策略小节位于稳定的请求前缀中,每个结果追加在产生它的调用之后。通过 Config 重命名工具会在下一次组合挂载时改变前缀。

## 已知局限与遗留工作

- **被监视的回合所在的主机一旦断开,该 outbox 条目即失败**——结算台账只拨号已附着协调器会话,从不主动连接;请在回合结算前重新连接该主机,或连接后再读取结果。
- **采用需要身份文件**——协调器的连通性测试接受显式的密钥文件,因此仅依赖 agent 的别名通过“远程主机”界面添加。
- **只有在有 preset 把工具挂载到服务之上的地方才存在这个工具**——Web 应用携带本包,其 preset 挂载该工具;headless 组合既不挂载服务也不挂载工具,那里的模型看不到任何远程主机。
