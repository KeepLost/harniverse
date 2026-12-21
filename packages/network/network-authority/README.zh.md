# @deepseek-ai/dsh-network-authority

[English](README.md) | 中文

实例网络权威的 Cordis 服务（`ctx.networkAuthority`）：能力门控的 `network` Remote 背后的持久根提交器、各节点对根记录的投影、执行器结算许可的台账，以及节点通达其根的控制通道。一个服务同时承担两种角色：根签名并准入，节点投影并请求。记录与转移来自 [dsh-network-governance](../network-governance/README.md)；类型声明见[网络子系统](../../../docs/subsystems/network.md)。

## 提交

一条命令只有在记录落盘后才存在。`apply` 用纯归约器评估一个签名信封，用 home 的 P-256 密钥在 `harniverse-network-decision/1:` 下签出决定，写入 `network_authority` 存储域的 `decisions` 表，然后才发布 `network/decision` 并返回回执。一个队列排定全部写入：重放返回原回执，同一操作号配其他内容是 `OP_ID_CONFLICT`，旧版本是 `STALE_REVISION`。写入结果不明时权威停止接单、重开介质、由记录裁决：调用方拿到已提交的回执、`STATE_CORRUPT`，或带 `retry: 'reconnect'` 的 `AUTHORITY_UNAVAILABLE`。

打开时只从记录折叠出历史。缺号、编号错位、签名不是根的，或版本低于宿主水位，都会让有效前缀仍可读而一切不可写：`status` 报告 `read-only` 及原因，`apply`、`ack`、`authorize`、`lease` 拒绝，损坏的介质绝不会被当成空网络。

`command(operation, initiation?)` 以本 home 的身份（根或节点）构建一条签名命令：新的操作号、持有的版本、本实例为行动者、所在网络为受众，并用 home 的身份密钥签名。它经 `rootPort()` 提交，`STALE_REVISION` 只回答一次：本 home 同步后重新提交一条新命令。没有显式 `initiation` 时，该值在权威内部于签名时取得，绝不经线路读取：agent 运行进行中它是带会话日志位置的 `{ entry: 'session', session: { id, seq } }`，否则是 `{ entry: 'caller' }`。`rootPort()` 是登记流程提交所用的端口：在根上是根自己的提交器，在节点上是控制链路；`committed(opId)` 回答该操作号下提交的记录，链路的传输失败会拒绝该 Promise。

## 入口记录

权威为运行之外的本地入口（`initiation.entry === 'caller'`）签名的每一条命令，都先记录再签名：在 `network_authority` 域的 `entries` 表中写入一条 `EntryRecord`，记下时间、网络、principal 及其认证方式、命令将携带的操作号，以及一个 `EntryRequest`——操作类型，以及操作中每个以 `Id` 结尾的成员连同 `parent` 与 `child`；绝不记密钥、证明、理由或快照。principal 取 `initiation.caller`（入口边界给出了的话；`dsh network` 组合包就是这样以内核账号和 `home-lease` 记录的）；没有给出的调用方记为本 home 自身的身份，认证方式为 `identity-key`。`mergeSubtree` 在合并签名任何内容之前，同样记录它的 `subtree.join`。`recordEntry(operation, initiation, opId)` 是为在 `command` 之外签名的序列（例如经 `enrollBirth` 的出生）提供的同一记录：按交给它的操作号与 `initiation` 写入同样的 `EntryRecord`，记录落不下去时同样被拒，`session` 入口则什么都不记。来自 agent 运行（`entry === 'session'`）的命令不需要记录，也绝不会因入口记录而被拒。

追加落不下去时（介质已满或损坏），命令以 `ENTRY_LOG_UNAVAILABLE`（`retry: 'never'`）被拒，不为它签名任何内容：不会留下未记录的本地操作。追加失败的时段在内存中为当前进程保留；第一条重新落盘的追加会在自身之前写入一个指名该时段的缺口标记。每次追加无论是否落地都消耗自己的位置，而标记记下了时段开始前最后落地的位置，因此在它之后的失败追加绝不会被报告成介质丢失的记录。

`entries(from, to)` 读取入口记录的一个时段，两端都包含，默认从记录开头到当前时刻，回答一个 `EntryLogPage`：时段内落地的 `entries`（最早的在前），以及与时段重叠的每一个 `EntryGap`。每个缺口指名它的时段、原因和一段简短详情：`append-failed` 是追加失败的时段（标记落地之前它仍然敞开，并延伸到读取时刻）；`damaged` 是介质丢失或无法读出的位置；`unreadable` 是入口记录本身完全读不到，此时缺口覆盖整个时段。空页面只意味着该时段内什么都没有发生：损坏的记录按介质所持的原样加载并报告，绝不作为条目通过，也绝不让权威的其余部分拒开；关闭的介质被报告出来，而不是被当作历史回答。入口记录记的是本 home 的入口而非网络的，因此 `release` 与改绑到另一个网络都会保留它。

## Remote

| 方法 | 能力 | 效果 |
|---|---|---|
| `network/apply` | `harniverse.network` | 提交一个信封；返回回执或类型化拒绝。 |
| `network/operation` | `harniverse.network` | 查看者操作号下已提交的签名记录与回执，或什么也没有提交。 |
| `network/topology` | `harniverse.network` | 查看者可读的树，取某个已提交版本。 |
| `network/changes` | `harniverse.network` | 一页已签名的决定，以及可推进到的游标。 |
| `network/ack` | `harniverse.network` | 记录查看者已读到的最高版本；持久且单调。 |
| `network/authorize` | `harniverse.network` | 为签名的节点签发许可，`lease` 为真时签发租约；判定与台账写入同本地调用。 |
| `network/create`、`network/status` | `harniverse.administer` | owner 把本 home 登记为根，或读取权威的状态。 |
| `network/overview` | `harniverse.administer` | 带每个节点最后确认的树、每条规则、宿主的版本记忆、入口记录缺口，以及所挂载的队列与传输服务的运行事实。 |
| `network/relation` | `harniverse.administer` | owner 以本 home 提交一个关系操作；回执或带内给出的类型化拒绝。 |
| `network/audit` | `harniverse.administer` | 一个队列的审计正文，以本实例持有的 `queue.audit` 规则为据。 |

每次读取都通过覆盖确切方法与参数的 `NetworkReadProof` 绑定到一个已登记的存活节点。根读全图；节点读自己的祖先路径、自己的子树、这些节点持有的规则，以及触及它们的决定，游标仍会推进过被隐藏的部分。`network/authorize` 接受 `{ proof, input, executorId?, lease? }`：证明必须覆盖 `network/authorize` 与请求所带的确切成员，且其查看者必须等于 `input.actorId`，因为节点只为自己请求；根随后逐字段重建 `input`，并与 `authorize`、`lease` 完全相同地判定，因此节点可以把另一节点指为执行者，并得到与本地调用相同的 `DENIED`、`APPROVAL_REQUIRED` 或 `INVALID_COMMAND`。

## 管理面

`overview()` 是 owner 的管理面所见：状态旁边是每个节点的一行 `NetworkNodeRow`——其关系 `root`、`attached`、`withdrawn`（边仍在，准入已关闭）或 `ended`，它持有的边与开放准入，它最后一次确认之后仍投递给它的决定，以及该确认的版本与时刻——随后是业务地址、队列登记、peer 链路、每条规则、每个入口记录缺口、宿主版本记忆与已提交版本的对照（`host.applied`；未绑定宿主准入 provider 时缺省），以及在组合挂载了它们时来自 `ctx.get('networkQueue')` 的 `QueueOverview` 与来自 `ctx.get('networkTransfer')` 的 `TransferOverview`。读这棵树不回答任何审计正文。

`relation(input)` 为 owner 以本 home 提交一个操作：`admission.withdraw`、`admission.readmit`、`edge.detach`、`node.destroy`、`endpoint.register`、`endpoint.release`、`rule.delegate` 或 `rule.revoke`。请求只说出操作与它读取的字段；操作需要而请求缺少的字段在签名之前就以 `INVALID_COMMAND` 拒绝。该命令在签名前记入入口记录，以 `remote:network/relation` 为 principal、以 `grant:harniverse.administer` 为认证方式，因为 Remote 边界说不出更细的 principal；谁可以提交该操作、针对什么，随后由根像裁判任何命令一样裁判。`admission.changeMode` 只留在模型工具。

`audit(input)` 经队列服务读取一个队列的审计正文：它为本实例申请 `queue.audit` 许可，因此不持有该规则的实例被拒，能到达该 Remote 的能力本身不是审计权；broker 在返回分页的同时记录这次读取。未挂载队列服务时该读取以 `DENIED` 拒绝。

## 控制通道

节点经由 HTTP、持有一份能力为 `harniverse.network` 的控制 Grant 通达其根。绑定命名 `controlOrigin` 时，`bindNode` 赋予 home 控制通道：除非直接拿到了 `grantId`，节点会立即登记，此后持续拉取根的决定。绑定还可以携带 `admission`，即准入本节点的那条根签名 `admission.opened` 决定，它是节点登记所用的凭据；权威拒绝这样的绑定：其准入决定不是根对本节点自身准入的签名。受管启动从宿主槽位取得这三者。

登记是根 Web 服务器上的公开路由 `POST /network/control-enroll`，只要挂载了 Web 服务器，它就作为权威的一个 effect 注册。请求体是 `{ decision, proof }`：节点出示准入它的决定，并用该决定钉住的密钥对 `dsh-network-enroll/1:<networkId>:<instanceId>:<timestamp>:<nonce>` 证明持有。根通过认证服务铸造节点的 Grant 后回答 `200 { grantId }`，并吊销名为 `network-node-<instanceId>` 的早期 Grant，使每个节点只有一份存活的控制 Grant；在 `bypass` 模式下回答 `200 {}`，节点不持 Grant 直接拨号。每次拒绝都是带简短纯文本原因的 `403`：决定不是根对本节点准入的自己的签名、节点不在开放路径上存活、证明落在请求证明的时钟偏差之外或携带出现过的随机数、请求体不是一个有界的 JSON 文档，或请求被信任围栏拒绝。围栏是部署自己的 Host 围栏，经其 connection 服务读取；带浏览器标记的请求被直接拒绝，任何密钥、令牌或决定都不会进入日志。控制 Grant 只携带 `harniverse.network` 且没有期限，与配对 peer 的 Grant 相同：自主节点必须在重启与长时间空闲后继续工作，而 owner 不一定在场，吊销该 Grant 即切断通道。

业务链路通达网络中的其他实例。`ctx.networkLinks.link(instanceId)` 以根的控制源拨号根，以其他节点登记的地址拨号其他节点，经 `POST /network/network-enroll` 持本 home 密钥的证明登记；链路在进程内保持打开，只在失败或实例地址迁移时重新建立。登记路由准入网络中任何在开放路径上存活的已登记节点，兄弟节点亦在其中：端点因此直接互通，每个业务 Remote 各自判断调用方携带的许可。已登记的地址是每个节点都可读的路由线索，而队列登记只留在其 broker 的读域内。

通道上的每次调用都是一个 Connection RPC 信封，`{ type: 'client-request', rpcId, method, payload: { args: { input } } }`，经 `GrantAccess` 用 home 的身份密钥签名；节点的密钥从 `peers/identity.pem` 读取，绝不铸造。每次读取都携带覆盖 Remote 方法及其确切参数的 `NetworkReadProof`。根的类型化拒绝保留其原因；其他任何失败，即无法通达的根或答非所约定的根，都是带 `retry: 'reconnect'` 的 `AUTHORITY_UNAVAILABLE`。

`sync()` 拉取根的决定：从持有版本起分页读取 `network/changes`，投影每条记录，确认游标，为每条投影的记录发布一个 `network/decision`，并把它持有的版本报告给宿主水位；在根上只报告持有的版本。拉取失败时投影保持不变。节点按 `syncIntervalMs` 间隔的定时器拉取，该定时器是服务的一个 effect。在节点上，`authorize` 与 `lease` 经通道向根请求，对无法通达的根绝不抛出异常：它们回答带 `retry: 'reconnect'` 的 `AUTHORITY_UNAVAILABLE`。根签发的租约以原有截止时间存入节点自己的 `leases` 表，`heldLease(expected, now)` 找出与执行者、持有者、动作和资源摘要匹配、尚未过期的最新租约，供根不可达时门禁回退使用；租约是否仍然有效在消费它的地方判定。

## 许可、租约与节点

`authorize(input, options)` 向根申请许可：按 deny、individual、delegated、none 的固定顺序判定，许可绑定行动者、执行者、动作、资源摘要和两条路径上的开放准入，并在五秒内过期。`lease(input, options)` 只为配置的 `offlineLeaseMaxMs`、只为业务动作签发离线租约。`consume(token, request, run)` 在令牌的执行者处运行一次操作：许可恰好运行一次，之后每次重复都返回已记录的结果；失败的操作重放为 `OUTCOME_UNKNOWN`；租约只在可信时钟下、截止之前、且没有更新的决定到达时有效。节点用 `bindNode` 绑定，并通过 `ingest` 投影根签名的记录，`ingest` 拒绝任何不是本网络下一条的记录。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `dshHome` | — | 存放根的 `peers/identity.pem` 的 Harness home。 |
| `offlineLeaseMaxMs` | `0` | 根签发的最长租约；`0` 表示不签发。 |
| `hostAccountId` | — | 没有宿主准入绑定提供时，根所在的内核账号。 |
| `controlOrigin` | — | 节点通达本根治理 API 的裸 `http:` 或 `https:` origin；格式错误的值使挂载失败。 |
| `syncIntervalMs` | `15000` | 节点拉取根决定的间隔；`0` 表示只在被请求时拉取。 |

`status` 报告服务模式、已登记时的网络与根、版本、每一份确认、配置的 `offlineLeaseMaxMs`、网络之根被钉住的 `rootKey`，以及 `controlOrigin`：根所配置的 origin，或节点通达其根所用的 origin。

## 验证

在仓库根目录：

```sh
node_modules/.bin/vitest run packages/network/network-authority
```

## Model Experience

无：本服务不注册工具、提示词或 Session 事件；面向模型的网络工具是[各自的预设插件](../tool-network/README.md)。

#### KV Cache effect

无；本包不组装任何模型输入。

## Known Limitations and Deferred Work

- **Consumer-visible gap** —— 节点只有在每一条已提交的决定对它可见时才能投影：`network/changes` 会隐藏节点读域之外的决定却推进游标，而投影需要下一条版本，因此这样的决定出现之后，`sync` 以 `INVALID_PROOF` 拒绝，投影停在原处，直到树能从快照重建。
- **Consumer-visible gap** —— 节点登记所用的准入决定只保存在内存中；登记被拒后的重启只有在宿主槽位重新交出该决定时才会再次登记，而在 `bypass` 模式下节点每个进程登记一次，因为记录只保存 Grant。
- **Consumer-visible gap** —— owner 吊销控制 Grant 后不会补发：节点回答 `AUTHORITY_UNAVAILABLE`，直到重新绑定；经通道取得的租约只由发起请求的节点保存。
- **Consumer-visible gap** —— 追加失败的时段只存在于内存：在介质重新接受记录之前结束的进程不会留下它的标记，只有重启能看见的损坏才会被报告。
- **Consumer-visible gap** —— 入口记录目前只能经 `entries` 在本地读取；尚无 Remote 把它交给有审计权的祖先。
- **Consumer-visible gap** —— 从管理面签发的规则总以 `root` 为依据，因此在作为节点的 home 上根会拒绝这次签发；节点从智能体运行中以它持有的规则为依据签发。
- **Consumer-visible gap** —— `network/overview` 数出节点尚未确认的决定，却无从得知原因：不可达的节点与尚未拉取的节点在它确认之前看起来一样。
- **Maintainer constraint** —— 每个 home 的根持有一份独占运行租约；两个进程绝不能提交同一个网络。
