# @deepseek-ai/dsh-peer-client

[English](README.md) | 中文

实例配对的发起方:家粒度 P-256 签名身份、`peer-targets.json` 存储、"注册—兑换—hello"编排、委派与取消调用,以及事件流读取器。纯库——无插件、无 Config——由 [dsh-peer-app](../../bundle/peer-app/README.md) 与 [dsh-peer-outbox](../peer-outbox/README.md) 消费。

## 签名身份

`ensurePeerIdentityKey(home)` 加载或铸造 `peers/identity.pem`——每家一把、属主专有权限的 PKCS#8 P-256 密钥——并返回 base64url SPKI 公素材与 IEEE-P1363 SHA-256 签名回调。密钥对每个目标只登记一次;持有性通过标准挑战交换证明(`GrantAccess`,来自 [dsh-sdk-client](../../sdk/client/README.md))。

## 配对编排

`pairWithGrant({ instanceId?, displayName, grantName, grantId, home, origin, fetch?, timeoutMs?, transport })` 针对 peer Grant 已存在的目标完成配对,并在 hello 上声明协调器准入:可带一个回读必须确认的已钉 `instanceId`,不带时记录应答的任何身份。`pairWithPeer({ invite, home, origin, fetch?, timeoutMs?, transport? })` 对一个目标跑完整邀请流程:确保身份与密钥,然后要么复用已记录的活跃 Grant(幂等重配对完全跳过登记),要么以 `peer-<instanceId>` 登记、兑换邀请并保留已批准的 Grant id。每次运行用签名挑战换短时 Access Token,取回一枚 `peer/challenge` nonce,并携带对 `(instanceId, nonce)` 的签名经 Connection RPC 信封调用 `peer/hello`;若目标作答的身份与邀请声称不符则以 `IDENTITY_MISMATCH` 中止。持久化目标把端点、传输、Grant 名与 id、TLS 钉、状态记入 `peer-targets.json`。携带 `tlsFingerprint` 的目标必须经 HTTPS 拨号:`pinnedFetchFor` 为传输 fetch 构造一个 `checkServerIdentity`,凡不哈希到钉值的证书一律拒绝(`PIN_MISMATCH`);SSH 转发接受 `https://127.0.0.1:<port>` 端点,同一校验因此可以贯穿隧道;未钉指纹的目标保持 Node 信任根。

## 委派调用

`runPeerDelegate`、`runPeerFollowup`、`runPeerCancel`、`runPeerResult`、`runPeerSessions` 与 `runPeerSubscribe` 共享 `{ target, home, origin }` 选项与解析出的 `{ instanceId, key }` 身份:每次调用铸造带单次 nonce 的请求证明、从存储的 Grant id 重建 `GrantAccess`,并经同一信封投递。携带 code `peer-failed` 的线上失败映射回封闭 peer 原因(`SURFACE_DENIED`、`INVALID_PROOF`、`SESSION_NOT_FOUND`、`SESSION_BUSY` 等);回读在使用前重新校验。`runPeerResult` 按会话与消息 id 只读一个已拥有轮次的结算,不投递新提示;`runPeerCancel` 中止一个已拥有会话的当前回合并返回其终态;`runPeerSubscribe` 铸出单次流令牌;`runPeerSurface` 投递一份完整的目标能力面,并回报现行能力面与该意愿是否待 owner 审批。`runPeerDelegate` 与 `runPeerFollowup` 还接受 `files` —— 完整的本地工件(`PeerLocalFile`:名称、可选媒体类型、字节):调用先经 `peer/upload` 加有序 `peer/append` 分块循环暂存每个工件(遵循目标通告的分块上限,begin 回读畸形时快速失败),再在请求的 `uploads` 中引用已封口槽位。`downloadPeerFile({ target, home, origin }, identity, path)` 从调用者的 peer 根读取一个有界工作区文件,并在交回字节前核验返回的摘要。

已存储的 `remote-host` 目标经协调器拨号:`withRemoteHost(ctx, host, body)` 取该主机已连接会话的回环 origin,等待进行中的重连至多一个请求超时,主机未连接或组合不提供远程主机时以 `TRANSPORT_FAILED` 失败。该拨号从不部署或启动运行时;配对服务按需连接主机。`findPeerTargetBySelector(targets, selector)` 是供调用方自行报告未命中的不抛错查找。`openPeerEventStream({ target, home, origin, fetch?, signal }, streamToken, onFrame)` 把订阅的 `text/event-stream` 读到流结束或中止:经 `parsePeerEventFrame` 解析 `data:` 帧、忽略心跳注释,abort 触发时安静结束,被拒的流与畸形帧以 `TRANSPORT_FAILED` 报告。目标拒绝的 Grant 挑战或令牌交换——重配对遇撤销的 Grant——以 `EXCHANGE_FAILED` 呈现并附带"删除后重新邀请"指引,而不是裸的 sdk-client 错误;传输层抛错归类为 `TRANSPORT_FAILED`(配对期间为 `HELLO_REJECTED`),调用方因此只需做一次可达性分类。

各阶段报告封闭原因:`TRANSPORT_FAILED`、`ENROLLMENT_REJECTED`、`REDEEM_REJECTED`、`EXCHANGE_FAILED`、`HELLO_REJECTED`、`IDENTITY_MISMATCH`、`CHALLENGE_EXPIRED`、`INVALID_PROOF`、`SURFACE_DENIED`、`SESSION_NOT_FOUND`、`SESSION_BUSY`、`PIN_MISMATCH`、`STORE_FAILED`。origin 必须是 HTTPS 或环回 HTTP,与邀请编解码的规则一致。

## 验证

在仓库根目录:

```sh
node_modules/.bin/vitest run --config packages/peer/vitest.config.ts
node_modules/.bin/tsc -p packages/peer/peer-client/tsconfig.json --noEmit --incremental false --composite false
node_modules/.bin/oxlint --config .oxlintrc.json packages/peer/peer-client
```

## Model Experience

无:该库不注册任何工具、提示或 Session 事件;发起面通过未来的委派与消息包到达模型。

#### KV Cache effect

无;本包不组装任何模型输入。

## Known Limitations and Deferred Work(已知限制与后续工作)

- 幂等重配对复用已记录的 Grant;已撤销的 Grant 应答 `EXCHANGE_FAILED`,操作者需在删除陈旧目标记录后重新邀请——不存在静默重新登记。
- Access Token 仅存进程内存;每次新调用重建 `GrantAccess`,事件流不携带令牌续期——每次重连都经一枚新证明重新订阅。
- 委派调用是同步的:`state: 'running'` 的结果把回合留在目标上继续,调用方经 `result` 再问;配对契约禁止在目标不可达时排队待发。
- 钉校验在每条拨号连接上验证证书,但不做证书透明度或 OCSP 检查。
- **`remote-host` 目标需要组合内有 remote-hosts 协调器**——拨号读取 `ctx.get('remoteHosts')`,因此 headless 组合把这类目标报为 `TRANSPORT_FAILED`。
