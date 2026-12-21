# @deepseek-ai/dsh-network-transfer

[English](README.md) | 中文

以 Cordis 服务形式存在的实例网络传输（`ctx.networkTransfer`）：同一治理树内两个实例之间的大文件传输。两端的最近共同祖先负责协调，两个端点直接拷贝字节，本服务自身不保存任何治理状态：它读取[网络权威](../network-authority/README.md)已提交的快照，在每次受闸操作之前向权威申请许可，并在操作执行之处消费该许可。离开源的每一个字节都由根为恰好该分块签发的许可覆盖，任何东西都不会以另一对象已占用的名字抵达目的集合。未绑定网络的家既不能协调，也不能导出或导入。

## 协调

`request({ sourceId, exportRef: { collection, path }, destId, importCollection, name })` 在协调者处运行：协调者是 `lowestCommonAncestor` 就它此刻持有的快照为两端指名的实例，端点自身也算。不共享根的源与目的应答 `NO_COMMON_AUTHORITY`；不是最近共同祖先的实例应答 `DENIED`，detail 中写明真正的协调者，因此兄弟绝不替另外两方中转。`name` 是单个文件名，不含分隔符、路径段或控制字符，并拒绝 sidecar 后缀；`path` 相对于其集合，由源经真实文件系统解析，离开集合根的链接以 `DENIED` 拒绝。

协调者随后执行三步，每一步都在它为自己向根申请的许可之下：源在 `file.export` 下固定导出，应答 `{ objectId, size, sha256 }` 及其分块网格；目的在 `file.import` 下预留名字并提前拒绝（另一对象占用该名字为 `DEST_EXISTS`，集合或暂存区所在文件系统容纳不下该大小时为 `NO_SPACE`）；协调者以自己的身份密钥铸造能力票。票据以两端各自钉住的密钥、对象版本、分块网格、导出引用、目的集合与名字、两端路径上的开放准入、修订号及 `expiresAt` 绑定两端；签名覆盖 `harniverse-network-transfer-ticket/1:<规范 JSON 的 base64url SHA-256>`，且恰好只授予这一个对象进入这一个名字。票据先交给源、再交给目的，两端各自对照自己投影所钉住的密钥验证协调者的签名，检查自己是端点、票据未过期、自己的准入路径仍是票据所指的那条。两端都授权之后 `request` 才解析，记录处于 `authorized`；拷贝随后在目的后台运行，调用方轮询 `status`。拒绝票据的一端使传输在其被拒绝之前结束或暂停，而终结了传输的拒绝会被告知两端，于是各自记录它并放下所持之物。

`reauthorize(transferId)` 就同一对象、集合与名字铸造新票并再次交给两端；因票据过期而暂停的拷贝在目的授权之后从其 manifest 续传。终态传输的协调者原样取回其记录。

## 分块路由

由目的拉取。对每个分块，它以目的为行动者、源为执行者向根申请 `file.export` 许可，以自己的身份密钥对 `harniverse-network-transfer-request/1:<ticketDigest>:<offset>:<timestamp>:<nonce>` 签署证明，再经链路端口向源的业务路由请求 `GET /network/transfer/<transferId>/chunk?offset=<n>`，携带 `x-dsh-network-ticket`、`x-dsh-network-proof` 与 `x-dsh-network-permit`。该路由是管理 API 之外的原始路由，在任何字节离开之前自我守卫：票据必须是本传输授权时所用的那一张、未过期、且属于路径所指的传输；源自身的准入路径必须仍是票据所指的那条；证明必须是目的就此票据、偏移与时刻签署的新鲜签名（90 秒偏差）；偏移须落在分块网格上且在对象末尾之前（否则 `416`）；许可必须是根为恰在源处的这一个分块签发的 `file.export` 许可，并在此处消费，同时确认文件仍是固定的版本（否则 `SOURCE_CHANGED`）。源从其固定句柄读出分块，应答 `200`、原始字节与 `x-dsh-network-sha256`。有类型的拒绝以 `403` 应答 `{ reason, detail }`，未知传输为 `404`，畸形的路径或偏移为 `400`。

源以打开读句柄并流式计算摘要的方式固定导出；零长度对象合法。重启之后按票据的对象重新固定，不再摘要为票据对象的文件为 `SOURCE_CHANGED`。一个票据生命周期内没有票据认领的固定，由下一趟扫描释放。

## 暂存、发布与恢复

目的把数据暂存于 `<stagingRoot>/<transferId>/data`，并维护 `{ transferId, nextOffset, chunkDigests, receivedBytes }` 的 `manifest.json`，每收到一个分块便原子重写。它总是请求 `nextOffset` 处的分块；长度或 SHA-256 与源所声称不符的分块被拒绝并重新请求，三次不符即以 `digest-mismatch` 终止传输。一次传输在每一端至多持有一个内存分块缓冲。

一旦 `receivedBytes` 等于大小，目的对照票据校验整个对象的 SHA-256（`DIGEST_MISMATCH` 使传输失败并丢弃暂存），通过在目的消费的 `file.import` 许可复核导入授权，并在该消费之内发布：先写 `{ transferId }` 的 sidecar `<collection>/<name>.dsh-transfer.json` 作为提交点，再把暂存数据链接或复制到 `<collection>/<name>`，绝不替换已存在者。已持有同一对象的名字保留其字节并获得 sidecar；持有其他任何东西的名字在预留时与发布时均为 `DEST_EXISTS`。

重启时读取 manifest 并从其偏移续传，只重新请求中断时正在进行的那一个分块。启动扫描与按需的 `sweep()` 释放陈旧的固定，补全被崩溃截断的发布（sidecar 指名一个活跃传输且对象已位于目的名字时，完成发布，传输变为 `committed`，协调者收到回执），把暂存早于 `stagingTtlMs` 的拷贝以 `staging-expired` 失败并丢弃，暂停票据已过期的拷贝，并让活跃的拷贝从其 manifest 续传。启动扫描在权威及其链路端口就位之后才运行，因此它续传的拷贝绝不会遇到传输缺失。被处置的服务立刻停止等待正在进行的那一个分块请求。票据在拷贝中途过期时，拷贝以暂停原因 `ticket-expired` 暂停于 `authorized`；绝不以过期票据继续。根不可达（`authority-unavailable`）、通往源的链路缺失或失败（`source-unavailable`），以及应答既非分块亦非有类型拒绝的路由，都以同样方式暂停拷贝并保留暂存。

## 状态、取消与撤回

`status(transferId)` 应答 `{ state, receivedBytes, transfer, terminal? }`：状态为 `authorized`、`copying`、`committed`、`cancelled`、`failed` 之一，字节数为目的所持有者（提交后为对象大小，其他家为零），并给出记录；未提交的传输另给出终态 `{ reason, at }`。目的把它抵达的每个状态经 `networkTransfer/settle` 报告给协调者，协调者以同一回执通知源，因此三个家站在同一张回执上。

`cancel(transferId)` 是任何一方的行为：后续分块与发布停止，暂存丢弃，源的固定释放，其他各方都收到回执。目的是线性的：提交之后落地的取消应答已提交的回执且不删除任何东西，取消之后落地的提交不发布任何东西。目的端在别处已记录取消之时完成的提交，是每个家所站的状态：目的端报告它，协调者与源让它取代那次取消，因为只有目的端决定自己的提交；没有任何东西能取代一次提交。协调者自身即目的端时，由它把终态回执告知源。`withdraw(ticket)` 是协调者在准入被撤出之后的行为：它不再签名，就在协调者所持的票据之上记录撤回，并以终态原因 `withdrawn` 通知两端。对终态传输的重复调用应答其已记录的回执。

终态原因是封闭集合：`cancelled` 与 `withdrawn` 指名谁结束了传输；`digest-mismatch`、`source-changed`、`dest-exists`、`no-space`、`staging-expired`、`permit-refused` 与 `copy-failed` 指名什么失败了。暂停原因为 `ticket-expired`、`authority-unavailable` 与 `source-unavailable`。

## 运行事实

`overview()` 应答管理页面所展示的本家传输的事实，按其记录与暂存的当下状态读取：不申请任何许可，不写入任何东西，也没有 Remote 承载它。应答为 `{ authorized, copying, committed, cancelled, failed, stagingBytes, expiredStagingBytes, pins, stagingTtlMs }`：本家在五种状态下各持有的记录数；其活跃入站拷贝的 manifest 所报告的字节数，尚未写出 manifest 的拷贝计为零；其中暂存已满 `stagingTtlMs` 的部分，其年龄按一趟扫描把暂存判为 `staging-expired` 失败之前所量度者；它为所服务的拷贝持有固定的导出数；以及暂存期本身。未绑定网络的家不记录、不暂存也不固定任何东西，以配置的期限应答全零。

## Remote 名称与链路端口

| Remote | 方法 | 应答 |
|---|---|---|
| `networkTransfer/prepare` | `prepare` | `{ object: { objectId, size, sha256 }, chunkBytes }` |
| `networkTransfer/reserve` | `reserve` | 无 |
| `networkTransfer/authorize` | `authorizeOverLink` | 授权之后本家持有的 `TransferStatus` |
| `networkTransfer/settle` | `settle` | 调用之后本家所站的 `TransferReceipt` |

每个 Remote 都要求 `harniverse.network` 能力，逐字段重建其参数对象，并把拒绝以 `RemoteError('network-failed', …)` 携上线，details 中带 `NetworkError` 的原因与重试类别。`prepare` 与 `reserve` 的请求者是许可的 `actorId`，在权威验证过根对整枚令牌的签名之后方可信，且必须是服务实例或其祖先之一；不是许可的一切为 `INVALID_PROOF`。[dsh-network-authority](../network-authority/README.md) 拥有许可。

跨实例传输属于[网络权威](../network-authority/README.md)。它的 `ctx.networkLinks` 端口（`NetworkLinks`）交出通往一个已登记实例的链路：该链路以控制源拨号根，以节点经 `endpoint.register` 登记的地址拨号其他节点，在首次调用前先在实例的业务登记路由（`POST /network/network-enroll`）登记，并在实例对调用方启用的认证之处乘坐在登记所铸造的 Grant 之上。本传输只读取该端口，对传输层别无所求：`invoke(method, params)` 把一个 Remote 作为一个 RPC 信封送到 `/api/<method>`，`request(path, init)` 把一个分块请求送到该路由。对端给出的有类型拒绝保留其原因。链路未带类型地报告的一切为 `AUTHORITY_UNAVAILABLE`：控制调用上它使传输暂停；分块路由上它使拷贝以 `source-unavailable`（`DIRECT_PATH_UNAVAILABLE`）暂停，因为既无法寻址、无法登记、也无法抵达源的链路意味着源不可达；权威手中没有已登记地址的实例正是这样的源。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `dshHome` | — | 存放暂存根与身份密钥的 Harness 家；缺省按标准 `DSH_HOME` 解析。 |
| `collections` | `{}` | 具名的受控集合及其绝对目录根；导出与导入均以名称寻址。 |
| `chunkBytes` | `4194304` | 源服务所用的分块网格，以字节计；至多 `4194304`。 |
| `ticketTtlMs` | `600000` | 票据的有效时长，以毫秒计。 |
| `stagingTtlMs` | `86400000` | 未完成暂存的存活时长，以毫秒计。 |
| `stagingRoot` | `<dshHome>/network-transfer` | 目的暂存其拷贝的位置。 |

## 验证

从仓库根目录：

```sh
CI=1 node_modules/.bin/vitest run packages/network/network-transfer
```

流式测试的大小取自 `DSH_TRANSFER_LARGE_BYTES`：未设置时，一条流是套件所跑小网格上的三个分块；设置后，它恰为那么多字节，跑在出厂的 4 MiB 网格上，于是一条 lane 练习大文件路径，而默认运行保持小体量：

```sh
DSH_TRANSFER_LARGE_BYTES=1073741824 node_modules/.bin/vitest run packages/network/network-transfer/tests/t17-lca-stream.spec.ts
```

## 验收覆盖

本套件在组合 lane 上跑智能体网络规格（`HARNIVERSE-AGENT-NETWORK-SPEC.md` 第 8、10 节）的验收行 T17、T18 与 T19：经回环的真实 Loader 家、权威的真实链路，以及在测试不向监听器发送原始请求之处的真实 Grant。下表每行列出所覆盖的子句、覆盖它们的测试、今日被权威契约挡住的一条子句，以及该行仍需真实机器之处。

| 行 | 此处由……覆盖 | 仍需真实机器之处 |
|---|---|---|
| T17 | `tests/t17-lca-stream.spec.ts`：在族 `R → A → {S, D}` 中，最近共同祖先 `A` 以自己的密钥签署协调记录，根的密钥无法冒充，根不持有记录也未接到传输调用；两个兄弟端点经各自登记铸得的 Grant 直接从源自己的监听器拷贝流，谁也不持有对方的凭据，目的端摘要与长度等于源的，两端站在同一张回执上；在协调者本身是端点的枝 `R → A → S` 中，同一次拷贝符合第 8 节的高水位：每一端至多持有一个分块缓冲，协调者与根都不持有。`tests/composition.spec.ts` 在小网格上重跑枝上的拷贝。 | 在各有独立账号边界的机器之间、经真实网络链路，传输超过 1 GiB 的流。 |
| T18 | `tests/t18-recovery.spec.ts`：中途断链从已确认偏移续传且不请求此前的任何分块；携带另一偏移字节的分块终止传输且不发布任何东西；重启在对象落地与回执之间截断的发布恰好完成一次；最终发布后丢失的回执在协调者再次交出票据时补齐，且不发生第二次发布；摘要错、越界目标与不通的直接路径不留下可见文件，也不把字节中转到别处（本包不声明任何 SSH 或远程运行时依赖）；未经同意离开前往另一棵树的一端，在真实的 `edge.detach` 切分之后应答 `NO_COMMON_AUTHORITY`。`tests/composition.spec.ts` 覆盖目的端在两个分块之间重启、源在两次尝试之间重启，二者都重新请求中断的分块且只追加一次。 | 在两次分块写入之间、以及对象落地之后被杀死的进程（此处崩溃状态被布置在活动的文件系统上，家在进程内重启），以及真实网络上的断链。 |
| T19 | `tests/t19-cancel-and-withdrawal.spec.ts`：传到一半撤出准入，拒绝目的端的下一个分块并清理暂存，协调者在再次交出票据时收敛；已撤回的票据在两端都启动不了任何东西、不向另一目的集合提交任何东西，并被源的路由拒绝；最后一个分块与提交之间的取消不发布任何东西，提交之后的取消应答已提交的回执且不删除任何东西，与提交竞争的取消让每个家站在目的端的终态上而已发布的文件完好。`tests/composition.spec.ts` 覆盖源的准入在传输中途被撤出或重新签发。 | 撤回或取消在目的端提交之时落于另一台机器（此处竞争在进程内排序）。 |

## Model Experience

### 两个实例之间移动的一个文件

#### 模型看到的内容

本包没有任何东西进入模型请求。驱动 `request`、`status`、`cancel` 与 `withdraw` 的消费者决定展示什么；服务应答朴素的记录与回执，拒绝是一个 `NetworkError`，其 `reason` 与 `detail` 指名被拒绝的是什么。

#### Token 影响

无：本服务不注册任何提示、工具或 Session 事件，没有任何传输字节抵达模型请求。

#### KV Cache 影响

无：一次传输不改变任何会话日志，故没有请求的前缀改变。

## Known Limitations and Deferred Work

- **消费者可见的缺口** — 协调者的通知无法抵达某一端时，该端留待下次联系时收敛：从未听到取消的目的会一直拷贝，直到源拒绝其下一个分块；从未听到提交的源会一直持有固定，直到票据的生命周期过去。启动与扫描只再次交出等待中的传输，故从未听到结局的一端在 `reauthorize` 再次交出票据时收敛。
- **消费者可见的缺口** — 每个分块在根处耗费一枚 `file.export` 许可，提交时目的还需自己的 `file.import` 许可，因此根不可达时传输无法推进；拷贝改为暂停，待根应答后在下一趟扫描续传。
- **消费者可见的缺口** — `occupant` 以对目的名字处既有文件整读摘要的方式来判断它是否已是本对象，因此在一个既有大对象之上预留名字要耗费一次完整读取。
- **消费者可见的缺口** — 在不再服务导入集合的目的端上显式 `run`，会先拉取整个对象，提交才在该集合上失败；启动扫描则让这样的记录保持原状。
- **维护者约束** — 每个家只组合一个传输行：存储域单次打开，第二行无法挂载。
- **维护者约束** — 源只在挂有 web 服务器之处服务分块，因为它要登记链路所拨号的地址：没有它的组合可以协调与导入，但导不出任何东西。
- **维护者约束** — manifest 每块携带一个摘要，并在每块之后整体重写，因此极小的 `chunkBytes` 配上极大的对象会使 manifest 的写入呈平方级；默认网格下一个 1 GiB 的对象为 256 条。
