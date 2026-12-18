# @deepseek-ai/dsh-peer-host

[English](README.md) | 中文

实例配对的接受方：能力门控的 `peer/*` Remote——带钉住身份密钥与双向 peer 链路的 challenge/hello 配对、委派会话、续话投递与按 peer 枚举——已配对 peer 存储，以及 owner 对已配对 peer 的撤销。`PeerHost` 是默认导出的 `TypertRemoteService`，挂在 `ctx.peerHost`，线上命名空间为 `peer`，组合于 web-app bundle。配置项为 `dshHome` 与 `requireLink`（默认 `false`）。注入：无必需——agent 注册表、预设、模型服务与网络权威均经 `ctx.get` 解析；组合未提供 agent 注册表时委派以 `SESSION_BUSY` 失败关闭，而在配置或已挂载的 `networkAuthority` 要求链路与许可时，业务使用以 `PEER_LINK_REQUIRED` 或 `GOVERNANCE_DENIED` 失败关闭。

## Remote 面

| Method | 线上参数 | Capability | Result |
| --- | --- | --- | --- |
| `cancel(request)` | `{ request: PeerCancelRequest }` | `harniverse.peer` | `PeerRunResult` |
| `challenge()` | `{}` | `harniverse.peer` | `{ challenge }` |
| `hello(request)` | `{ request: PeerHelloRequest }` | `harniverse.peer` | `PeerHello` |
| `delegate(request)` | `{ request: PeerDelegateRequest }` | `harniverse.peer` | `PeerRunResult` |
| `followup(request)` | `{ request: PeerFollowupRequest }` | `harniverse.peer` | `PeerRunResult` |
| `result(request)` | `{ request: PeerResultRequest }` | `harniverse.peer` | `PeerRunResult` |
| `sessions(request)` | `{ request: PeerSessionsRequest }` | `harniverse.peer` | `{ sessions: PeerSessionSummary[] }` |
| `subscribe(request)` | `{ request: PeerSessionsRequest }` | `harniverse.peer` | `PeerSubscribeResult` |
| `upload(request)` | `{ request: PeerUploadBeginRequest }` | `harniverse.peer` | `PeerUploadBeginResult` |
| `append(request)` | `{ request: PeerUploadAppendRequest }` | `harniverse.peer` | `PeerUploadAppendResult` |
| `download(request)` | `{ request: PeerDownloadRequest }` | `harniverse.peer` | `PeerDownloadResult` |
| `revoke(input)` | `{ input: { instanceId: PeerInstanceId } }` | `harniverse.administer` | `PeerRecord` |

`challenge` 铸出一枚单次 nonce（五分钟 TTL，未决集有上界）。`hello` 验证发起方对 `(instanceId, challenge)` 的签名，首次配对时把 base64url SPKI `identityPublicKey` 钉入记录，此后每次 hello 都按钉住的密钥验签——换钥应答 `IDENTITY_MISMATCH`，已消费或未知 nonce 应答 `CHALLENGE_EXPIRED`。无钉钥的记录（前证明时代）在首个带证明的 hello 时钉钥。某 id 的首条记录发出 `peer/paired`；不带链路提议的 hello 访问已撤销记录以 `HELLO_REJECTED` 拒绝。没有 `instance.json` 的家在首次 hello 时铸造身份，而畸形文档仍以 `CORRUPT_INSTANCE` 应答。hello 可携带 `pairedVia: 'coordinator'`，声明发起方的 remote-hosts 协调器引导了其 Grant；该声明记录在首次配对上，既有记录保留其已记录的准入方式。每次调用在 VM 执行世界中以 `PEER_UNAVAILABLE_VM` 拒绝，且 web-app 组合在 `$DSH_EXEC_WORLD === 'vm'` 时整行禁用，因此真沙箱实例永远不会配对。

hello 可携带第五个键 `link: { linkId, consent }`：发起方对一条双向链路的同意，是以签署该 hello 的密钥对 `(linkId, left, right, expiresAt)` 作出的签名（`left` 为发起方，`right` 为本实例），并按该密钥验证。通过验证的同意由本家的 P-256 身份密钥（`peers/identity.pem`，首次使用时铸造）就同一链路消息会签，随记录自身的那次写入存为 `record.link`（含两份同意），并作为 `PeerHello.link` 应答。命名已存储开放链路的 hello 保留该链路的同意，并得到一份新的会签。在要求链路之处——`requireLink`，或报告已注册网络的 `networkAuthority`（`governed`，每次调用时读取）——不带提议的 hello 应答 `PEER_LINK_REQUIRED`。提议命名已关闭的已存储链路 id 应答 `PEER_LINK_CLOSED`；在开放链路之外提议另一个链路 id 应答 `PEER_LINK_OPEN`；在已关闭链路之外或对已撤销记录提议新的链路 id，则打开新链路并把记录重新置为 `active`。以另一把密钥、就另一配对或已过期限作出的同意应答 `INVALID_PROOF`，不带提议的 hello 访问链路已关闭的记录应答 `HELLO_REJECTED`；两者都不存储任何内容。

`delegate`、`followup`、`cancel`、`result`、`subscribe` 与 `sessions` 对调用方带单次 nonce 的请求证明按钉住密钥验签，再检查对应的 `PeerSurface` 字段（否则 `SURFACE_DENIED`）。证明的 nonce 首次使用即被消费——偏差窗口内抓包重放以 `INVALID_PROOF (replayed nonce)` 拒绝。`delegate` 组建一个 `peer-<uuid>`、`origin: 'peer'` 的会话，工作目录解析在 `peer-work/<instanceId>/` 之下（仅相对路径；越界以 `INVALID_PAYLOAD` 拒绝），把提示词经 agent 收件箱投递，并在请求预算内等待回合结算——结算返回拼接的助手文本与结束原因，超时返回 `state: 'running'` 与会话 id。`followup` 向同一调用方自有的会话投递下一个 FIFO 回合（否则 `SESSION_NOT_FOUND`），无常驻 agent 时冷恢复。`cancel`（`delegate` 面）中止一个自有且常驻会话的当前回合：运行中的回合以 user 原因取消并返回其终态，空闲会话原样返回最新声明的结算，无常驻 agent 的会话应答 `SESSION_NOT_FOUND`。`result` 不投递新提示，只读一个自有轮次的结算——从活会话日志或冷会话持久化事件重新推导终态、回复与结束原因，轮次未完时应答 `running`；读取以 `list` 面门控。`sessions` 列出该调用方条目及推导的 `running`/`idle`/`ended` 状态。`subscribe`（同样 `list` 门控）铸出一枚单次流令牌，可在 `PEER_STREAM_TOKEN_TTL_MS` 内于事件流路由兑取。`surface`（与其余族面同样经证明认证）接收一份完整的目标能力面：纯收窄当场提交并顺带撤销任何已挂起请求，含任何扩张则把整份目标面挂入记录的单一 `pendingSurface` 槽位 —— 最新请求胜出、没有过期时间，owner 决定之前调用继续按现行能力面应答。封闭失败以 `RemoteError` code `peer-failed` 上线，`details.reason` 原样携带 peer 原因。

每个业务 Remote——`delegate`、`followup`、`result`、`sessions`、`cancel`、`subscribe`、`surface`、`upload`、`append` 与 `download`——在认证与能力面检查之后，于同一次使用授权之内运行其操作。在此要求链路之处（`requireLink`，或受治理的 `networkAuthority`），链路未开放的记录应答 `PEER_LINK_REQUIRED`。在此注册了网络之处，请求必须以 `permit` 成员携带根的许可，操作恰在 `networkAuthority.consume` 之内运行一次，并绑定 `executorId` = 本节点、`actorId` = 该 peer、动作 `peer.use` 以及请求规范使用描述的摘要——缺少许可应答 `GOVERNANCE_DENIED`，权威的拒绝以携带 `<reason>: <detail>` 的 `GOVERNANCE_DENIED` 应答。在其他任何地方，操作照原样运行，携带的 `permit` 被忽略。

工件三动词遵循同一消息纪律——peer 线是通信，绝不是存储侧门。`upload` 按本部署自己的附件文件上限校验清单（不支持通用文件应答 `ATTACHMENT_REFUSED`；超部署上限应答 `ATTACHMENT_TOO_LARGE`），并在瞬态暂存区 `.peer-uploads/<peerId>/` 预留一个槽位（十五分钟 TTL，每分钟清扫，宿主启动时清空——仅传输在途状态）。`append` 按绝对偏移承载一个规范 base64 分块，字节在任何落盘之前先计入该 peer 的月度 `monthlyBytes` 预算，槽位在完整字节与清单摘要一致时封口（`DIGEST_MISMATCH` 整体丢弃）。`delegate` 或 `followup` 请求经 `uploads`（至多四项）接纳已封口槽位：每个摘要复验后，字节经本实例自己的附件管线（`saveFile`）提交，投递的消息在 source 中携带持久引用、并附带命名文件的只读句柄块供模型的读取工具使用——存储策略与保留期完全属于本侧自己的附件配置。`download` 从调用者自己的 peer 根读取一个有界工作区文件（十六 MiB 单帧），拒绝绝对路径与逃逸路径，其投递字节计入同一桶。三个动词都要求面上的 `artifacts` 授权。

## 事件流

组合了 web server 时，服务注册精确路由 `GET /api/peer/events?token=<streamToken>`——精确路由优先于共享的 `/api` 前缀，`peer/subscribe` 铸出的不可猜询单次令牌即是该路由的全部鉴权。每条订阅服务一个 `text/event-stream` 响应：该 peer 自有会话的 `turn/end` 事件推送 `{"kind":"settled","sessionId"}` 数据帧，心跳注释按 `PEER_STREAM_HEARTBEAT_MS` 流动（该节拍同时从注册表刷新自有会话过滤集）。帧只是唤醒信号——结算以 `peer/result` 确认；订阅被拒或流断开对调用方没有任何影响。令牌单次有效：每次重连都经鉴权 Remote 重新订阅，因此每条流之前都有一枚带新 nonce 的证明。关闭 peer 的链路会撤销该 peer 未兑取的流令牌并结束其存活的事件流，因此已撤销 peer 的令牌无一可兑取，其流也不会比链路活得更久。

## 存储

家下的 `peers.json` 是已配对 peer 的权威：严格形态校验、按插入序的记录、经 `writePeerStore` 的属主专有原子写，以及每条记录可选的 `link`（持有双向链路的两份同意）。`peer-sessions.json` 以同样方式持有委派会话注册表。`peer/paired`、`peer/removed` 与 `peer/revoked` 事件是活进程观察；带外 CLI 变更不发出它们。`removePeer(instanceId)` 删除一条不持有开放链路的记录——否则 `PEER_LINK_OPEN`，因为有链路的 peer 只被撤销、绝不被删除，否则其旧链路 id 可能再次配对——丢弃该 peer 的注册表条目，从真空闲关闭其常驻 agent，并发出 `peer/removed`；打包的 CLI 另行撤销对应 Grant。

`revokePeer(instanceId)` 以 `peer/revoke` 暴露给 owner，位于 `harniverse.administer` 之后，是单方关闭：已存储的链路关闭且记录转为 `revoked` 的那次持久写入先行，然后丢弃该 peer 的委派会话、撤销其未兑取的流令牌并中止其存活的事件流，再由 `peer/revoked` 携带已关闭的记录，而在已注册网络之处随后尽最大努力向根提交 `peer.close`——根的拒绝不改变本地任何状态。已关闭的记录作为墓碑留存，使旧链路 id 持续被拒；再次撤销应答 `PEER_LINK_CLOSED`，无链路的记录应答 `PEER_LINK_REQUIRED`。`revokeStoredPeer(home, instanceId, now)` 自本包及其 `./store` 入口导出，为 CLI 无需服务即执行同样的持久关闭。`closeLink(linkId)` 是本端对根所决定关闭的副本：以同样方式关闭该 id 的已存储链路，应答已关闭的记录，没有已存储链路持有该 id 时应答 `undefined`。

## 事件

`peer/paired(record: PeerRecord)`、`peer/removed(record: PeerRecord)` 与 `peer/revoked(record: PeerRecord)` 仅在服务进程内、于存储提交之后发出；已撤销的记录携带 `status: 'revoked'` 与一条已关闭的链路。包 invariant 断言每个发出记录的协调性。

## 验证

在仓库根目录：

```sh
node_modules/.bin/vitest run --config packages/peer/vitest.config.ts
node_modules/.bin/tsc -p packages/peer/peer-host/tsconfig.json --noEmit --incremental false --composite false
node_modules/.bin/oxlint --config .oxlintrc.json packages/peer/peer-host
```

## Model Experience

### 被委派回合

#### What the model sees

一条 `peer/delegate` 或 `peer/followup` 提示词以普通用户消息进入被委派会话自身的日志；agent 运行与同文本本地提示词完全相同的回合，模型可见面上没有任何 peer 特有标记。

#### Token effect

与同文本本地提示词一致；接受方自己的会话永远看不到 peer 提示词。

#### KV Cache effect

每个被委派会话携带自己的对话与缓存前缀，peer 回合不会复用或逐出本地会话的前缀。

## Known Limitations and Deferred Work（已知限制与后续工作）

- `removePeer` 与 `revokePeer` 只从真空闲关闭忙碌的被委派 agent；运行中的回合会在其会话记录消失前跑完。
- Owner 治理 Remote（`list`、`removePeer`、`revoke`、`setSurface`、`approveSurface`、`rejectSurface`、`setBudget`、`audit`）共用 `peer` 命名空间但要求 `harniverse.administer` 能力；回合预算存于 `peer-governance.json`，为每同伴可选的月度上限，按已被接受的投递回合计数，达到周期上限后以 `BUDGET_EXCEEDED` 拒绝。移除不发出任何流帧：配对侧从下一次失败的调用得知。
- 待审能力面槽位没有过期时间；更新的扩张请求将其覆盖，owner 编辑、批准、拒绝或同伴侧的收窄提交都会将其清除。
- 事件流不持有重放游标：断线丢帧由下一次 `peer/result` 读取覆盖，而非流断点续传；每次重连经一枚新证明铸出新令牌。
- 已消费 nonce 的保留按 peer 设上界；超出上界的突发会让最老的 nonce 在偏差窗口内提前退出重放保护。
