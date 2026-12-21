# Agent Note: 实例网络的权威、宿主准入与门禁

Status: implemented

[English](2026-12-16-instance-network-authority-and-gating.md) | 中文

## 问题

已配置的多台机器可以各自运行一个 Harniverse 实例，但这些实例无法作为一个 agent 网络行动。[实例配对](../feature/2026-11-18-peer-instance-pairing.md)连接两个 home，[远程主机](../feature/2026-12-16-remote-host-peer-delegation.md)经 SSH 委派，但两者都不记录谁创建了一个实例、谁可以撤出它，或一次跨实例请求依据哪项权限。由此产生四个缺口：

- 父节点无法在另一台机器上创建下属、查看自己负责的子树或收回已授出的权限；后天加入的下属无法按自己的意愿离开。
- 没有任何机制阻止承载受管实例的账号在另一个 `DSH_HOME` 下再启动一个自由实例；SSH 附着的运行时在 owner 心跳停止后即退出。
- Grant 的能力在网关处检查（[认证](2026-08-17-public-key-grant-authentication.md)）；此后没有任何决定能在工具、CLI、转发的 Remote 和出站子进程处拒绝同一操作并保持一致。
- 实例之间不交换可审计的消息，也无法在不交换登录凭据的前提下传输大文件。

owner 的约束塑造了答案。peer 是对等方，需双方同意，且可单方离开。先天下属由父节点创建，永不更换父节点；父节点被销毁时，它们按各自的出生约定存活或随之销毁。根能看到整棵树，可以逐点接管准入，直接父节点总会获悉影响其子节点的决定。网络不保存任务对象、看板或角色目录：工作如何组织留给 agent。

## 决策

### 三种结构与每棵树的单一写者

从属是一棵有根树，peer 构成双边图，工作组织留给 agent。每棵树有一个根，其治理服务把每项拓扑事实提交为一条不可变的 `NetworkDecision`；根的模型从不逐项审批。在转授规则之内创建子节点的节点自己签署决定，根只校验并登记，因此根总能读到完整的已提交树，无需轮询各节点。根不在消息或文件的任何数据路径上。

这一模型的纯函数部分——记录、带签名的命令信封、规则求值与状态转移——以 [dsh-network-governance](../../../../packages/network/network-governance/README.md) 交付；其类型记录在[网络子系统](../../../../docs/subsystems/network.md)。

### 记录与命令

| 记录 | 所属方与约束 |
|---|---|
| `Network(networkId, rootId, rootKey)` | 由 owner 的宿主创建一次；根身份永不转移。 |
| `Node(instanceId, identityKey, hostAccountId, life)` | 由宿主确认登记；被销毁的身份是墓碑，其 id 永不再次出生。 |
| `ParentEdge(edgeId, parentId, childId, kind, parentDeath, evidence, state)` | `born` 携带存续约定，`joined` 总以解除告终；一个子节点至多有一条 attached 边。 |
| `Admission(admissionId, edgeId, deciderId, basis, openedRevision)` | 属于网络；每条边至多一条开放准入；重新准入铸造新 id。 |
| `Rule(ruleId, issuer, holder, effect, scope, mode, limits, validUntil)` | 只能在其被转授所依据的规则之内收窄；`individual` 每一项都需要签发者的批准。 |
| `HostSlot` | 由各机器的宿主服务拥有，从不由根数据库或自报的 pid 拥有。 |

每次变更都是一条命令，即 `{ v, networkId, opId, expectedRevision, actorId, audience, operation }`，用实例已有的 P-256 密钥在 `harniverse-network-command/1:` 标签下对其规范 JSON 的 base64url SHA-256 签名。批准、同意、宿主预留与根决定各自使用独立标签并采用同一摘要算法，因此为某一用途作出的签名永远不会在另一用途下通过验证。根先检查操作号再检查版本：完全相同的字节返回原回执，同一操作号配不同内容是 `OP_ID_CONFLICT`，较旧的版本返回 `STALE_REVISION` 并附当前版本。未知字段、枚举与版本一律拒绝且不建议重试。

根把历史持久化为 `storageDomain` 的 decisions 表，每个版本一条不可变记录，由一条串行写队列驱动；写入只有在持久 put 之后才返回，操作索引、关系与通知队列都由记录重建。结果不明的写入会冻结新写入，直到重新打开介质并读回结果；被截断、缺号或签名错误的历史以只读方式打开。

### 撤权是五种操作

| 操作 | 由谁签名，以及留下什么 |
|---|---|
| `withdrawAdmission` | 准入当前的 `deciderId`；关闭该准入及所有包含它的访问路径，边、子树与 home 均不受影响。 |
| `changeMode` | 指明范围及其接管的存量准入的节点；空清单只改未来，任何越界对象都使整条命令被拒。 |
| `readmit` | 现行策略下的父节点；铸造新准入，且不复活任何排队中的投递、传输或委派。 |
| `detach` | `joined` 边的任一端，无需另一端同意；`born` 边返回 `BIRTH_IMMUTABLE`。 |
| `destroyIdentity` | 实例自身或其先天创建者；在一条决定中应用每条子边的约定，并按 id 幂等。 |

已撤出但仍有上级的节点保留一条窄治理通道：读取与自己相关的决定、确认收到、报告存活，并可以解除从属；拓扑把它显示为 attached 且已撤出，而不是让它从视图中消失。

### 宿主准入

强制执行的单位是宿主安装密钥与内核账号标识这一对。由受管账号无法改写的准入 provider 记录机器上每一次 Harniverse 启动（包括自由实例），并把每个占位绑定到规范 home、文件系统身份与进程代次；仅凭 pid 永远不够。在 Linux 上，第一种部署是系统级 supervisor：使用专用的禁止登录账号，为每个实例建立一个受限执行域，并按域限制可写目录与出站路径。没有这种后端的平台拒绝纳管受管节点，且不影响自由实例。

启动顺序是：宿主裁决、home 与 profile 租约、身份核对、必需的治理 provider，然后才是工具、会话与监听器；失败时按相反顺序释放，且从不删除持久占位。`prepareJoin` 与 `admitStart` 共用一次串行事务：该账号上已在运行的每个自由实例都必须出现在同一份批准里，否则加入或启动被拒，且不杀任何进程。此后再启动自由实例，需要受管实例的直接上级重新签发一次性批准。

受管节点在出生时选定其独立服务模式，自行拨向已登记的治理端点，并用自己的本机凭据服务解锁；owner 的 SSH 心跳不再是它的退出条件，协调器的凭据也绝不是它的永久身份。

### 门禁

一个受管请求只有在以下条件全部成立时才执行：调用者已通过既有认证并具备该 Remote 声明的能力；从根到执行节点的每条准入都开放；规则链允许该动作；资源所有者的本地策略允许；绑定的参数相符。治理层只收紧：allow 永远不能补足 Grant 所缺的能力。规则求值固定为 deny、individual、delegated、默认拒绝的顺序，individual 命中要求所有指定的批准者都签字。

拒绝在执行它的操作里落实：peer host 在接受委派之前、remote-hosts 传输在转发之前、出站传输在请求发出之前，而不是靠隐藏工具或过滤 schema。相同的检查在重连、队列消费与 outbox 重试时再次运行，因此已撤回的决定永远不会被沿用。新的网络副作用需要向根领取一次性许可，该许可绑定请求且至多持续五秒；根不可达时返回 `AUTHORITY_UNAVAILABLE`，本地已授权的工作继续进行。面向既有业务能力的离线租约是显式的、有期限的，并绑定准入路径；v1 不配置任何租约。

### 消息、文件与装配

根是默认的消息 broker，并保留消息正文供审计；子树可以运行自己的 broker，向根登记队列 id，并响应有权的祖先的审计读取，而不抄送每一条正文。一条消息在其持久追加落盘后才算 `accepted`，并按 `(queueId, offset, recipientId)` 去重；投递会过期，审计正文不会。大文件在两个端点之间直接传输，凭据是最近共同祖先签发的能力票，祖先既不承载数据，也不持有任一端的登录凭据。

`network.*` Remote、跨实例队列与传输声明一个新的能力 `harniverse.network`，并在内部再次验证带签名的命令；仅凭该 Grant 什么也打不开。模型工具（`network_topology`、`network_relation`、`network_queue`、`network_transfer`）是宿主层服务旁的 preset 插件，沿用 [remote peers](../feature/2026-12-16-remote-host-peer-delegation.md) 已采用的划分。

## 交付记录

| 批次 | 成果 | 测试层 |
|---|---|---|
| B1 | 纯治理库：记录、带签名的命令、求值、状态转移 | 单元 |
| B2 | 根提交器：决定日志、恢复、`network.*` Remote、新能力 | 单元、组合 |
| B3 | 宿主准入：Linux supervisor、启动期裁决、账号占位 | 进程、账号边界 |
| B4 | 在真实宿主预留之上的出生与加入 | 组合、进程 |
| B5 | 在每个执行点落实的门禁与双边 peer 链接 | 组合、账号边界 |
| B6 | 撤出、转制、脱离、销毁、子树切分与合并 | 组合 |
| B7 | 实例消息与审计 | 组合 |
| B8 | 大文件传输 | 进程、账号边界 |
| B9 | Web 管理面、上线与三机端到端场景 | 账号边界 |

B1 与 B2 先于 B4 和 B5；B3 的契约先于 B4，而它的强制后端可以与 B6 同时落地；B6、B7 与 B8 彼此独立。

B1 至 B9 已落地。实现确定了提案留待决定的几处：

- **记录而非快照。** 每个版本一条不可变、由根签名的 `NetworkDecision` 是唯一的持久事实；每个投影都从记录折叠回来。缺号、编号错位、签名不是根的，或版本低于宿主水位，都会让有效前缀仍可读而一切不可写——损坏的介质绝不会被读成空网络。
- **出生登记的身份随其决定一起传递**，因此一个节点仅凭记录就能存活；网络本身是种子，不是一条决定。
- **许可与租约是签名令牌。** 许可绑定一个请求、其执行者与两条准入路径，且恰好运行一次；租约只为配置的期限与业务动作存在，任何更新的决定都使其失效。结果无法记录的操作是 `OUTCOME_UNKNOWN`，绝不猜测或重跑。
- **`harniverse.network` 是每个 `network/*` Remote 的入口能力**；该授权本身不批准任何业务动作，因为每次调用仍需要一个已登记节点的签名。
- **宿主准入是一个独立的系统进程。** 它持有每个账号的占位、预留与自由启动票据，在只有该账号能进入的 socket 目录上应答每个账号，并且每个入口在取得 home 租约之前都先询问它。在 Linux 上，受管启动在任何插件挂载之前先在 Landlock 执行域内重新运行自己；出站网络访问不受约束，这一缺口如实记录。没有强制后端的平台拒绝纳管账号，且不影响自由实例。一条 Linux CI 车道用两个真实的非特权 uid 证明账号边界。
- **出生凭宿主预留提交于两处。** 根只认可它所认识的宿主准入服务出具的预留票据：owner 在创建网络时登记宿主密钥（`network.create` 接收 `{ hosts }`），根此后可通过仅限根的 `host.bind` 操作绑定或轮换密钥。票据在带签名的命令之外、与 `child.create` 命令并列传递，并且必须是已绑定密钥对恰好这条命令的签名。宿主的 `activate` 需要根签名的出生决定，`reserve` 与 `activate` 都检查每个存活的自由实例都在该操作的 `freeExceptions` 之中。
- **操作 id 可以被封存，join 占位必须被确认。** `op.abort` 复用其所终止操作的操作 id；二者之中先提交的一个使另一个成为 `OP_ID_CONFLICT`。放好的 join 占位记着自己的操作 id，并由 `host.confirmJoin` 凭根的决定确认；根签名的 abort 决定可以释放未确认的占位，因此被拒的 join 绝不会让账号无处可归却仍处于受管。
- **决定携带提交时间，命令携带发起来源记录。** `NetworkDecision.committedAt` 是提交时根的时钟：它是供审计的事实，绝不是顺序，因为历史由版本排序。`NetworkCommand.initiation` 只记录命令如何进入其签名实例：经由实例自身的 agent 运行（带会话 id 与签名时的日志位置），或经由本地调用方；它取自信任入口，绝不取自调用方。网络不把任何一方标记为人或 agent；审计从这条记录和会话日志重建谁实施了操作。
- **纳管是注入端口之上的纯序列。** [dsh-network-governance](../../../../packages/network/network-governance/README.md) 中的 `enrollBirth` 与 `enrollJoin` 掌管顺序与恢复：未知的结果什么都不释放，陈旧的版本释放预留，拒绝则先封存操作 id。`RemoteHosts.createChild` 是显式的出生路径；SSH 只是载体，在目标账号下运行 `dsh host-slot`，升级、`connect` 与 Grant 引导都不会创建边。
- **受管启动是自行提供服务的受管实例。** 被宿主以 `managed` 接纳的启动发布 `networkHost.launch = 'managed'` 及其被接纳时所依据的占位，网络权威随即把该 home 绑定为该占位所属网络的节点。`RemoteRuntime` 随后作为受管服务运行：没有无主看门狗，从 `DSH_REMOTE_LOCAL_KEY_FILE` 解锁，无法解锁时报告 `LOCAL_CREDENTIALS_LOCKED`。任何 profile 的受管启动都组合治理行及其注入的存储行，`assertGovernanceComposed` 不接受被禁用的治理行。
- **覆盖归属能运行该文件的平台。** Windows 覆盖车道把宿主准入包中仅依赖 socket 的文件留给 Linux 车道；纯注册表套件仍留在 Windows 车道。
- **受管实例在做出决定的执行点门禁业务使用。** `networkAuthority.self` 已设置即"受管"。与权威行同挂的[网络门禁](../../../../packages/network/network-gate/README.md)装上 [dsh-http-proxy](../../../../packages/util/http-proxy/README.md) 的进程级出站策略——进程 `fetch` 的每一跳、代理分发器、`WebSocket` 升级、网页抓取器的直连路径与本地微虚机的出口中继都要询问它——以及 peer 调用门禁和网关审查器：协调器转发的业务调用只有带上放在 `x-dsh-network-permit` 里的根签许可才被放行，且该许可随该次调用消费。非转发的回环与根自身的出站放行；其余都需要 `rest.call` 许可。
- **peer 链路由两端签署。** 双方签署同一个链路 id：hello 提出它，接受方回签；任一端撤销都会留下墓碑，因此旧载体被拒且不产生新的远端会话，只有双方签署的新链路才能恢复该 peer。在受管实例上，每次 peer 使用都经开放的链路并携带根为恰好该次使用签发的许可；两台自由实例之间的配对把链路存在本地，不捏造拓扑。
- **节点只经一条控制信道到达它的根。** 根宣布 `controlOrigin`；节点每进程登记一次，带上准入决定与自身密钥的持有证明，从已确认的游标拉取历史（该游标可跳过被读域隐藏的决定），并向根申请每个许可、租约与命令。租约受 `offlineLeaseMaxMs` 约束，只对一个对象有效，按时钟到期，重启不会延长它。B6 补上了受管节点可向其网络之外转发的端点：以 `instance:<uuid>` 登记，在登记它的 owner 处执行。
- **门禁与权威按服务名读取位于自己之上的包，配对的行不读配置表达式。** 项目引用必须无环，因此 `dsh-peer-host` 不引用 `dsh-network-authority`，`dsh-network-authority` 也不引用 `dsh-client-connection`：各自经 `ctx.get` 按自己定义的结构化类型读取服务。web 组合不给 peer host 行与门禁行任何 `!!js` 配置，因为二者都什么也不注入，而帮助路由会在 `dshHomePath()` 不可读的时候挂载它们；两者与权威一样，挂载时从 `$DSH_HOME` 解析自己的家目录。

- **撤出结束的是关系，不是身份。** [dsh-network-governance](../../../../packages/network/network-governance/README.md) 承载 `edge.detach` 与 `node.destroy` 引发的切分：每个带 attached 子节点的存续节点成为一个新网络的根，网络 id 由切分派生，创世 `subtree.adopted` 以旧根签名的记录为种子，`EdgeEvidence.origin` 记下每条边从何而来。节点经宿主对自身的结束作出反应：`host.release` 解绑它，切分新根创立自己的网络，被 `subtree.succeeded` 点名的节点改绑到后继网络。根分三步签名并入一棵子树：`subtree.freeze`，期间其余操作一律 `NETWORK_FROZEN`；`resolveMerge()`，读取本账号的宿主槽位，遇已确认的后继记录提交 `subtree.succeed`，遇带终止记录的已解除槽位提交 `subtree.restore`；再由新域提交 `subtree.join`，整棵校验快照并为每条携入边派生新准入。根自毁前把处置清单交宿主保管（`host.custody`），`host.rebind` 凭两根的签名把账号成员迁往后继域。
- **地址是路由线索，兄弟直接互通。** 端点是已登记的 origin，网络外运行时则是 `instance:<uuid>`；全网可读，而队列登记只留在 broker 的读域内。业务登记路由准入任何在开放路径上存活的已登记节点，兄弟亦在其内，因为每个业务 Remote 各自判断调用方携带的许可。[权威](../../../../packages/network/network-authority/README.md) 每进程登记一条链路一次，只在失败或实例地址迁移时重建；调用方的 abort 信号与链路自身的超时并存。出站策略让发往已登记端点的登记、队列、传输与分块路由免于 `rest.call`。
- **消息以其发送者署名，而非投递者。** [dsh-network-queue](../../../../packages/network/network-queue/README.md) 按实例充当 broker：非根 broker 以 `queue.create` 登记，推送是 broker 的行为、接收者为执行者，接收者在提交点消费所携 token，且 token 绑定信封所指的 broker，故冒用 publisher 改变不了什么。broker 离线（`BROKER_UNAVAILABLE`）、保留缺口（`RETENTION_GAP`）与磁盘满是三种不同回答，从不以空历史冒充；祖先是经子 broker 审计队列的，根不复制正文。投递到的消息以一个来源头 `dsh-queue-network` 进入会话，成为 `source.network { sender, queueRef, messageId }`，运行的输入可从日志重建。
- **每个本地入口在签名前留痕。** 来自 agent 运行之外的命令在签名前追加到权威的 `entries` 表，记入口边界认证的 principal 与认证方式以及操作的关键 id，绝不记密钥、证明或快照。介质写不下来时以 `ENTRY_LOG_UNAVAILABLE` 拒绝且不签名，运行自身的命令不受影响。`entries(from, to)` 在所持记录旁报告 `append-failed`、`damaged`、`unreadable` 缺口，从不返回空历史；`enrollBirth` / `enrollJoin` 带 `record` 钩子，出生同样留痕。祖先远程读取他节点入口记录的路径尚未建。
- **大文件凭票在端点之间移动。** [dsh-network-transfer](../../../../packages/network/network-transfer/README.md) 由最近共同祖先对已备好的导出签票，预留目的名字，让目的端凭登记铸得的 Grant 直接从源自己的路由逐块拉取；除非根就是那位祖先，否则根不是任何一方。续传跟随清单已确认的偏移，发布只落地一次（sidecar 先落、对象 rename 后到），取消与提交在目的端线性决出，已撤的票什么都不启动，也不向别的集合提交。尺寸缝 `DSH_TRANSFER_LARGE_BYTES` 让组合车道用小文件走大文件路径；真实的 1 GiB 流与跨机切分重启留给 E 车道。
- **模型经四个工具接触网络。** `network_topology`、`network_relation`、`network_queue`、`network_transfer`（[tool-network](../../../../packages/network/tool-network/README.md)、[tool-network-queue](../../../../packages/network/tool-network-queue/README.md)、[tool-network-transfer](../../../../packages/network/tool-network-transfer/README.md)）是挂在服务旁的预设插件；它们经 `ctx.get` 读取服务，组合未挂载时回答错误结果。`dsh network` CLI（profile `network`）驱动 status、create、topology、hand-over、resolve、follow、endpoint 登记与释放，以及入口记录。
- **owner 经一个仪表盘标签页读取并驾驭网络。** 权威的三个 owner 专属 Remote 由 [ui-network-admin](../../../../packages/client/ui-network-admin/README.md) 承载：`network/overview` 回答状态、每个节点及其关系与最后一次确认、每条规则、宿主的版本记忆、入口记录缺口，以及所挂载的队列与传输服务的运行事实；`network/relation` 提交撤出、重新准入、脱离、销毁、端点登记或释放，以及规则的签发或撤销，每一次都在签名前记入入口记录；`network/audit` 以本实例持有的 `queue.audit` 规则为据读取一个队列的正文，因此能到达该 Remote 的能力本身不是审计权。标签页以 owner 的语言说出每个封闭原因，并在每条转发的决定与确认后重读。验收行 T23 在账号车道运行：三个实例跑在三个真实内核账号下——订单机是根、broker 与协调者，消息机发布并读取，账务机独自还能导入文件——它们交换同一笔订单的证据而不共享凭据，重放的样本只入账一次，不留任务对象，并由根事后读回消息与传输回执。
## 考虑过的替代方案

- **由根的模型审批每个请求** —— 不予采纳：这使根成为例行工作的瓶颈与单点故障，且只有每个节点都向模型上报，树才完整。由服务校验并登记节点已作出的决定，无需轮询即可保持根的视图完整。
- **把 peer 记录或 SSH 部署当作出生证据** —— 不予采纳：`pairedVia: 'coordinator'`、一条 Grant、一个别名或一次已部署的 release 说明的是信道如何打开，而不是谁同意了从属关系。出生需要宿主预留与根决定。
- **以 home 租约充当账号准入** —— 不予采纳：[home 所有权](2026-09-27-profile-home-ownership.md)排除的是同一 home 或 profile 的第二个进程，换一个 `DSH_HOME` 即可绕过。准入必须绑定内核账号，并在该账号自身写权限可及的范围之外执行。
- **在 Remote 边界暴露 principal，而非使用带签名的命令** —— 暂缓：Typert Remote 边界不向服务方法暴露已认证的 principal，[配对](../feature/2026-11-18-peer-instance-pairing.md)已把这一点记为未决缺口。携带行动者签名的命令把身份、操作、受众与内容绑定在一起，且不必改动网关。
- **每个治理动作一个能力** —— 不予采纳：能力词汇是封闭的，并在生成器、loader、注册表与桌面端校验器中各有一份镜像。一个 `harniverse.network` 能力让调用者进入控制面；具体动作由带签名的命令决定。
- **经 SSH 由协调器中转大文件** —— 不予采纳：中继方要读取每一个字节，并持有属于端点的凭据。由最近共同祖先签票，让端点自己搬运数据。
- **网络任务对象、看板或角色目录** —— owner 不予采纳：它们给机制增加必须保持一致的业务状态。工作由 agent 组织；网络只记录关系、权限、消息与传输。
- **换一个不同于 `network` 的前缀** —— 已考虑并搁置：`network` 已用于出站代理（`dsh-network-proxy`），`governance` 已用于资源 governor，但包名、能力名与 Remote 名在上下文中仍可读，而且在首个稳定版本之前改名代价很低。

## 测试

规格的验收行钉住每项需求；每一行都经真实 Loader 运行，每一项平台声明都在能证明它的平台上运行。

| 需求 | 验收行 | 可观察的结果 |
|---|---|---|
| 对等通信 | T01、T23 | 两个自由实例只有在双方同意后才配对；任一方撤回即停止本方的发送与接受，旧链接永不重连。 |
| 从属与生命周期 | T02、T03、T09、T21、T22 | 单父、无环，出生与加入的证据不同；断线不改变任何关系，销毁对每条出生约定恰好应用一次。 |
| 拓扑治理 | T04、T06、T07、T24、T25 | 每棵树一个根，它能看到每个节点；撤出、转制与重新准入各自指明一个可检验的决定者，父节点获悉影响其子节点的决定。 |
| 账号准入 | T05、T10、T11、T12 | 受管账号不能在另一个 home 或 profile 下启动自由实例，除非有一次性批准；存在未获批准的运行实例时，反向加入被拒。 |
| 实例级门禁 | T13、T14、T19、T26 | 同一个被拒的动作经由工具、CLI、Web、直接 Remote、SSH 转发或子进程都不会在目标端产生副作用；根不可达时不授予任何新的副作用。 |
| 消息与审计 | T15、T16、T23 | 根默认保留正文，子树 broker 响应祖先的审计读取，重新准入不复活积压。 |
| 文件传输 | T17、T18、T19、T23 | 大于 1 GiB 的数据流在两个端点之间传输，协调器承载的数据字节为零，两端看到同一份回执。 |
| 共存与自治 | T08、T12、T20、T23 | 未纳管的安装行为不变；受管节点在 owner 失去心跳后存活，并且无法通过重装、删除记录、卸载插件或更换身份回到自由模式。 |

纯库由确定性的状态机测试钉住；管理面的 Remote 由经真实网关的 `admin.spec.ts` 钉住；Windows 覆盖车道把宿主准入包中仅依赖 socket 的文件留给 Linux 车道，由其以满额标准负责。

## 后果

- **撤出保留关系。** 已撤出的下属仍占用其账号占位，需要另行销毁，期望"撤出"就释放机器的 owner 会感到意外；它换来的是一棵从不会让节点从视野里消失的拓扑，仪表盘标签页明确显示 attached 且已撤出的状态。
- **根是单一写者。** 根离线时无法新建或扩大任何关系；这一取舍换来的是单父与完整的树，而消息与文件不依赖根。
- **"受管"是宿主必须兑现的承诺。** 没有执行边界，受管账号什么也无法强制；这类平台拒绝纳管而不是过度承诺，受管账号的出站访问未被约束，旧的 SSH 部署仍然有用，但永远不会成为出生记录。
- **账号边界仅在 Linux 上得到证明。** 证明它的车道在 Linux runner 上运行真实的非特权 uid——两个对着宿主服务，三个用于三机场景——而 Windows 覆盖车道把宿主准入包中仅依赖 socket 的文件留给 Linux 车道，因此这些文件没有 Windows 覆盖证据；三机这一行跑在单内核上，业务进程外没有 Landlock 执行域。
- **网关看不到调用者。** 带签名的命令绕开了今天缺失的 principal，管理面把每次提交记在承载它的 Remote 与该 Remote 声明的能力之下，而不是某份 Grant 之下；如果边界日后暴露 principal，应重新审视证明格式与入口记录，而不是凭习惯沿用。
