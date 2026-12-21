# @deepseek-ai/dsh-network-queue

[English](README.md) | 中文

以 Cordis 服务形式存在的实例网络队列（`ctx.networkQueue`）：一个实例所保有的各队列的 broker 日志、实例收件箱、在[网络权威](../network-authority/README.md)处的队列登记、审计读取，以及 broker 与接收方之间的投递循环。本服务自身不保存任何治理状态：它读取权威已提交的快照，在每次受闸操作之前向权威申请许可，并在操作执行之处消费该许可。发送者、订阅者、读取者或审计者，永远是根已验证的许可所指名者，绝非调用方写下的某个字段。未绑定网络的家既不能做 broker，也不能接收。

## 持久状态

一个存储域 `network_queue` 保存全部内容：

| 表 | 键 | 记录 |
|---|---|---|
| `queues` | `<networkId>/<brokerId>/<queueId>` | 投递窗口、提交指针 `nextOffset`，以及所保有正文的 UTF-8 大小 |
| `messages` | `<queue key>#<offset>` | 消息本身，以及其中的每个接收方一条投递记录 |
| `message_ids` | `<queue key>@<sender>@<messageId>` | 某发送者的消息 id 被提交到的偏移，及其内容摘要 |
| `inbox` | `<queue key>#<offset>@<recipient>` | 落入本实例收件箱的一条消息 |
| `subscriptions` | `<queue key>@<subscriber>` | 订阅者订阅时其路径上的开放准入，以及本家自己的会话 id |
| `cursors` | `<queue key>@<reader>` | 读取者的确认游标 |
| `audits` | 到达序号 | 本 broker 服务或拒绝的每一次审计读取 |

域打开时，每条记录都经其边界解析器重建；解析不过的记录使打开失败，而不会被读成一个空域。一条链为 broker 的每次写入排序，另一条链为每次收件箱追加排序；域自身的写链使每一条单记录在应答之前先持久化。一次发布先写消息记录，再写发送者 id 条目，最后写以 `nextOffset` 为提交指针的队列记录：被中断的发布至多在指针处或之后留下一条消息，下一次打开会把它连同每条无所指的发送者 id 条目一并移除。收件箱与审计轨迹的到达序号在打开时从记录中恢复。

## 队列

`createQueue(queueId, { deliverMs?, basis? })` 使本实例成为某一队列的 broker。它就 `{ via: 'network-queue', action: 'create', queue: { networkId, brokerId, queueId } }` 为自身向权威申请 `queue.create` 许可，并在该许可的消费之内经 `authority.command` 提交 `queue.register`：根以 `basis: 'root'` 为依据，其他任何实例须指名其登记所依据的规则 id，拒绝即根自己的回答。节点随后拉取其根的决定，使其快照持有自己的登记；本地记录持久化之后队列方可使用。`deliverMs` 缺省取 `defaultDeliverMs`。本实例已在开放登记下做 broker 的队列原样返回；根已登记而本家尚未记录的队列会被记录下来；已关闭队列的 id 被拒为 `INVALID_COMMAND`，因为其日志被保留。`brokerId` 永远是本实例。

`closeQueue(queueRef, reason)` 为本实例做 broker 的队列提交 `queue.close`：向它的发布停止，日志与每一条审计记录保留。此处只有 broker 签名，因为该操作仅指名队列 id，而根在签名实例之下解析它；其他任何实例在签名之前即被拒为 `DENIED`。

根本身并不持有任何规则，除非其 owner 签发：要做 broker、发布、读取收件箱、订阅或审计，根需要一条覆盖这些 `queue.*` 动作于自身的规则，与其他任何实例在其自身目标之上所需要的完全一样。接收推送是 broker 的事：接收方消费 broker 取得的令牌，因此订阅者对 broker 投递给它的副本并不需要自己的规则。

## 发布

`publish(queueRef, { messageId, target?, body, deliverUntil? })` 以本实例身份发送一条消息；`sender` 永远是 `authority.self`。broker 经本家快照中的登记解析：未登记的队列为 `NOT_FOUND`，已关闭的为 `DENIED`。本实例做 broker 时，消息在进程内提交；否则服务向权威申请 `queue.publish` 许可，`executorId` 为 broker，`targets` 为 broker 与本实例，资源为 `{ via: 'network-queue', action: 'publish', queue, messageId, digest: <正文的 sha256，base64url>, target }`，再经链路端口以 `{ token, envelope }` 调用 broker 的 `networkQueue/publish`。

`networkQueue/publish` 是提交点，它把每个参数都视为不可信。发送者是许可的行动者，绝非信封里的字段：是本 broker 的发送者在此自行授权，其他任何发送者须出示恰好绑定该发送者与该消息的许可，伪造的 `sender` 以 `INVALID_PROOF` 或 `DENIED` 失败。发布者未给出 `deliverUntil` 时由 broker 按队列窗口设定；在提交时刻或之前的截止时间、超过 262144 序列化字节的信封、网络从未登记的目标实例（`NOT_FOUND`），以及正文总量超过 `diskBudgetBytes`（`BROKER_FULL`，绝不为腾出空间而逐出任何东西）均被拒绝。接收方集合在提交时冻结：单一目标实例，或 broker 所知的每个订阅者，各附其路径在那一刻的开放准入；发送者的路径记录在旁。以相同内容再次发布同一 `(queueId, sender, messageId)` 会应答原偏移；内容摘要覆盖消息 id、发送者、目标与正文，不含截止时间，因此默认截止时间发生移动的重试发布仍是同一条消息。已用 id 之下的其他内容为 `OP_ID_CONFLICT`。应答 `{ offset }` 只在队列记录前进之后才给出。

## 投递与收件箱

每个接收方的副本最初在消息内部为 `pending`。计时器每 `deliverIntervalMs` 运行一趟投递（已 unref，随服务清除；`0` 关闭），`flush()` 强制一趟；各趟绝不重叠。对每个待投副本，broker 向权威申请 `queue.read` 许可，其行动者是 broker 自身（许可只签给提出申请的实例），执行者是接收方，资源为 `{ via: 'network-queue', action: 'read', queue, offset, recipient }`，再调用接收方的 `networkQueue/deliver`：接收方是本实例时在进程内，否则经权威的链路。许可被拒、没有已登记地址可达的实例、无法建立的链路、失败的调用，以及接收方自己的拒绝，都使副本留在 pending 等待下一趟；到达或超过 `deliverUntil` 的副本被永久标记为 `skipped: expired`。接收方已应答的副本为 `delivered`，不再发送。每一次使副本留在 pending 的尝试都在该副本上计入 `failures`，在本趟继续之前持久化；没有尝试失败时该字段缺省，副本被投递或跳过之后它仍留在副本上。

`networkQueue/deliver` 接收 `{ token, envelope, offset, paths }`，其中 `paths` 是 broker 在提交时记录的发送者与接收方的开放准入。接收方消费 broker 为它取得的许可——一枚以 broker 为行动者、本实例为执行者的令牌——然后在收件箱链上追加，以队列、偏移与接收方为键：重复的投递应答已持有的条目，无论其状态，因此 broker 在丢失应答后重复的投递只落地一次。消息可带原因被拒绝，并作为 `skipped` 连同原因记录：到达或超过 `deliverUntil` 为 `expired`，本实例未订阅的广播为 `unsubscribed`，接收方或发送者在本家快照中的开放准入与所记录的不同为 `path-closed`。定向消息无需订阅。本家的订阅指名了 `sessionId` 且会话队列服务已挂载时，被接收的消息还会交给它：`ctx.queue.publish('network:<brokerId>:<queueId>', { text: body, sender, messageId, queueRef }, { 'dsh-queue-network': <`{ sender, queueRef, messageId }` 的 JSON> }, deliverUntil − receivedAt, 'network-queue')`，条目即为 `injected`；没有会话或没有该服务时留在 `pending`。[dsh-queue](../../queue/queue/README.md) 把该头抬到它所投递的 `user/message` 的 source 上，于是会话日志在 `queue` 插件 source 之旁以 `source.network = { sender, queueRef, messageId }` 指名这条外部消息，而不只凭正文。会话是否被唤醒由会话队列自己在该主题上的关系决定，本包不创建它。交付失败则本趟失败，副本留在 pending。

## 读取收件箱

`readInbox({ after?, limit? })` 按到达顺序返回本实例的收件箱条目，即 `seq` 大于 `after`（缺省 `0`）者，至多 `limit` 条（缺省 `50`，至多 `500`）。读取不标记任何东西：条目保持落地时的样子，直到保留期移除它。权威的 `queue.read` 许可就 `{ via: 'network-queue', action: 'inbox', networkId }` 在此消费，执行者为本实例。

`subscribe(queueRef, { sessionId? })` 与 `unsubscribe(queueRef)` 在此处与 broker 处均持久。两者都以 broker 为执行者申请 `queue.subscribe` 许可，资源为 `{ via: 'network-queue', action: 'subscribe' | 'unsubscribe', queue }`；broker 以其自身快照此刻所持有的路径开放准入记录或移除订阅者，本家则记录自己的订阅及会话 id。本实例做 broker 且未订阅的队列，`unsubscribe` 原样不动。

broker 无法推送到的实例改为拉取。`pull(queueRef, after)` 就 `{ via: 'network-queue', action: 'pull', queue, after }` 申请 `queue.read` 许可并调用 `networkQueue/pull`；`after` 是仍想要的第一个偏移，新读者传 `0`。broker 应答发给该读者、既未跳过也未被确认且未过期的消息，至多 64 条，并附 `through`，即下一次 pull 传的 `after`；页面上的每个条目随后与推送完全一样地落入收件箱。`ack(queueRef, through)` 就 `{ via: 'network-queue', action: 'ack', queue, through }` 推进读者的游标：`through` 是读者尚未确认到的第一个偏移，游标绝不后退，broker 停止投递低于它的一切。

## 审计

`auditRead(queueRef, { fromOffset, toOffset?, reason })` 读取日志的一段闭区间，至多 64 个偏移，原因须为不超过 1024 字符的单行。`toOffset` 缺省时，区间在 `fromOffset` 之后 64 个偏移处结束，因此一次调用从任意起点读取一页。它以 broker 为执行者、就 `{ via: 'network-queue', action: 'audit', queue, fromOffset, toOffset }` 申请 `queue.audit` 许可，其中的终点是区间所指名的，或一页所给出的；再在进程内或经链路端口调用 `networkQueue/audit`。只有 broker 及其祖先可以审计，依 broker 自身的快照判断。各结果绝不坍缩为空页面：起点在日志末尾之后的区间为 `INVALID_COMMAND`，超出末尾的 `toOffset` 被截到最后一个偏移，缺失偏移的区间为 `RETENTION_GAP`，未登记或已关闭的队列为 `NOT_FOUND`，持有登记却无权利的调用者为 `DENIED`。每次读取都在页面或拒绝离开之前持久写入：调用者、队列、请求区间、原因、时间、结果（`granted`、`denied` 或 `retention-gap`）与计数。应答为 `{ entries: [{ offset, sender, messageId, target, body, acceptedAt, deliverUntil }], audit: { caller, reason, at, fromOffset, toOffset, count } }`。

## Remote 名称与链路端口

| Remote | 方法 | 应答 |
|---|---|---|
| `networkQueue/publish` | `publishOverLink` | `{ offset }` |
| `networkQueue/deliver` | `deliver` | `{ state: 'pending' \| 'injected' }` 或 `{ state: 'skipped', skipReason }` |
| `networkQueue/pull` | `pullOverLink` | `{ entries: [{ envelope, offset, paths }], through }` |
| `networkQueue/ack` | `ackOverLink` | `{ through }` |
| `networkQueue/subscribe` | `subscribeOverLink` | 无 |
| `networkQueue/unsubscribe` | `unsubscribeOverLink` | 无 |
| `networkQueue/audit` | `auditOverLink` | 页面与读取记录 |

每个 Remote 都要求 `harniverse.network` 能力，逐字段重建其参数对象，并把拒绝以 `RemoteError('network-failed', …)` 携上线，details 中带 `NetworkError` 的原因与重试类别。`pull`、`ack`、`subscribe`、`unsubscribe` 与 `audit` 的行动者是许可的 `actorId`，在权威验证过根对整枚令牌的签名之后方可信；不是许可的一切为 `INVALID_PROOF`，且不接受离线租约。[dsh-network-authority](../network-authority/README.md) 拥有许可。

跨实例传输是网络权威的业务信道。服务读取 `ctx.get('networkLinks')`，即[网络权威](../network-authority/README.md)只要挂载便提供的 `NetworkLinks`：`link(instanceId)` 在目标实例处登记（根在其控制源上，其他节点在其登记的地址上），返回一条链路，其 `invoke(method, params)` 调用一个 Remote，`method` 为完整 Remote 名称。`invoke` 的拒绝若携带 `NetworkError`，即对端的拒绝，保留其原因；链路无法登记或抵达的实例、链路自身的 `AUTHORITY_UNAVAILABLE`、调用因任何其他原因失败，以及根本没有提供链路服务的组合，对调用方为 `BROKER_UNAVAILABLE`；解析不过的应答为 `INVALID_COMMAND`。

## 保留期与磁盘预算

设定 `retentionMs` 即限定 broker 在消息被接受之后保有它多久。每趟投递先清扫：被接受已满 `retentionMs` 的消息连同其发送者 id 条目一并删除，从而释放其 id 及其在磁盘预算中的份额；收到已满同样时长的收件箱条目在同一趟删除。缺省则永不删除任何东西。某趟发现消息已过 `deliverUntil` 后它即不可投递；清扫移除它之后即不可审计。

## 运行事实

`overview()` 应答管理页面所展示的本实例各队列的事实，按存储的当下状态读取：不申请任何许可，不写入任何东西，也没有 Remote 承载它。应答为 `{ queues: [{ queueId, nextOffset, pendingDeliveries, redeliveries, skipped: { expired, unsubscribed, pathClosed } }], inboxPending, inboxEntries, retentionGaps, keptBytes, diskBudgetBytes }`。`queues` 为本实例保有其日志的每个队列各列一项，按队列 id 排序：`nextOffset` 是提交指针，`pendingDeliveries` 是其日志仍保有为 pending 的副本数，`redeliveries` 是其各副本上失败尝试之和（已投递与已跳过的副本一并计入），`skipped` 是被永久跳过的副本数，按原因分列。`inboxPending` 计数尚无会话领取的收件箱条目，`inboxEntries` 计数每一条条目，已跳过者也在内；`retentionGaps` 计数应答为 `RETENTION_GAP` 的审计读取；`keptBytes` 是所保有正文的 UTF-8 大小，与 `diskBudgetBytes` 相对照。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `defaultDeliverMs` | `86400000` | 未给出 `deliverMs` 时所建队列的投递窗口。 |
| `retentionMs` | — | broker 在消息被接受之后保有它的时长，毫秒；缺省永久保有。 |
| `diskBudgetBytes` | `268435456` | broker 所保有消息正文的总 UTF-8 大小；超出它的发布被拒为 `BROKER_FULL`，且不逐出任何东西。 |
| `deliverIntervalMs` | `5000` | 重试待投副本的间隔，毫秒；`0` 关闭计时器，只余 `flush()` 一趟。 |

## 验收覆盖

实例网络规格的两条验收行在本套件中以 C 层运行：真实的权威、真实的队列服务，以及经权威链路在回环上彼此抵达的独立家，配有可控时钟与一个能丢掉一次应答或让一个家下线的载体。节点靠拉取得知其根提交了什么，因此测试替它拉取，而不等待同步计时器。

| 行 | 条款 | 测试 |
|---|---|---|
| T15 | 无会话的一端落地一条、丢失确认且不被重复投递；条目可稍后读回 | `t15-broadcast.spec.ts`：lands once at the endpoint that has no session and loses the acknowledgement, reads back later, and expires for the endpoint that left |
| T15 | 断线超过投递期的一端得到过期 skip，不被补投 | 同一测试 |
| T15 | 同号异文被拒；原文可审计 | `t15-broadcast.spec.ts`：refuses the same message id with another body and keeps the original body auditable |
| T15 | 冒用 publisher 不改变认证 sender | `t15-broadcast.spec.ts`：commits the sender a verified permit names, whatever a forged publisher wrote |
| T16 | 兄弟的每种读取都被拒 | `t16-private-queue.spec.ts`：refuses the sibling at every read, and hands the root the body and the audit trail through the sub-broker while the root copies no body |
| T16 | 根经子 broker 得到正文与审计痕迹，自身不复制正文 | 同一测试 |
| T16 | broker 离线、保留缺口、磁盘满是三种不同的回答，绝非空历史 | `t16-private-queue.spec.ts`：answers an offline broker, a retention gap, and a full disk as three distinct results, never an empty history |

## 验证

在仓库根目录：

```sh
node_modules/.bin/vitest run packages/network/network-queue
```

## Model Experience

### 交给已订阅会话的一条网络消息

#### 模型看到的内容

只有本实例以 `sessionId` 订阅期间落入收件箱的消息：会话队列交付的 `text` 即发送者发布的 `body`，为 UTF-8 文本，交付的载荷在旁携带 `sender`、`messageId` 与 `queueRef`。[dsh-queue](../../queue/queue/README.md) 以自己的信封渲染该交付，其 `user/message` source 以 `network` 携带同样三项，于是会话日志无需读正文即可把外部消息与本机提示区分开。只待在收件箱里的消息，仅经由消费者读取它所用的工具或 Remote 抵达模型。

#### Token 影响

有条件：每条落地消息产生一次会话队列交付，大小取决于发送者的 `body`，以其信封的 262144 序列化字节为界。没有消息落地时没有，被拒为 `expired`、`unsubscribed` 或 `path-closed` 的消息也没有。

#### KV Cache 影响

只追加，与其他任何会话队列交付一样：交付在尾部并入会话日志，运行中的会话在其下一步边界取用它，此前的前缀均不改变。没有会话而留在收件箱里的消息不改变任何请求。

## Known Limitations and Deferred Work

- **消费者可见的缺口** — 根需要一条覆盖 `queue.*` 动作于自身的规则才能做 broker、发布、读取收件箱、订阅或审计；owner 未签发的网络在第一次许可处即应答 `DENIED`，因为权威对没有匹配规则的申请概不签发。
- **消费者可见的缺口** — `sessionId` 把落地消息交给会话队列，但不会让会话订阅主题 `network:<brokerId>:<queueId>`；会话只有在 dsh-queue 中持有该关系时才会被唤醒。
- **消费者可见的缺口** — 对已关闭队列的 `auditRead` 应答 `NOT_FOUND`，尽管其日志与审计记录被保留；本服务没有任何操作会再次读取该日志。
- **消费者可见的缺口** — 兄弟节点的 `auditRead` 应答 `NOT_FOUND` 而非 `DENIED`：兄弟节点的读域不持有该登记，因此在询问 broker 之前就无法解析队列。`DENIED` 只为持有登记却无权利的调用者（如后代）记录。
- **消费者可见的缺口** — 根无法经 `closeQueue` 关闭另一 broker 的队列，因为 `queue.close` 仅指名队列 id，而根在签名实例之下解析它。
- **维护者约束** — 无法抵达的接收方在每个间隔被重试且无退避，每次重试在根处耗费一枚 `queue.read` 许可；请按网络所预期的最慢接收方配置 `deliverIntervalMs`。
- **维护者约束** — 每个家只组合一行队列：存储域单次打开，第二行会挂载失败。
- **维护者约束** — 头 `dsh-queue-network` 是与 dsh-queue 的契约，由后者把它抬到所投递 user message 的 source 上；该字段在有类型的插件 source 之旁随行，经 dsh-queue 的 `networkProvenanceOf` 读回。
