# @deepseek-ai/dsh-network-gate

[English](README.md) | 中文

一个 Harness 家的网络闸门：函数插件（`network-gate`），受治理的实例经由它在网络副作用离开或进入进程之处应答其[网络权威](../network-authority/README.md)。权威挂载之处它就挂载：web-app bundle 把该行组合在 `network-authority` 旁，受管启动则经由 [dsh-app-boot](../../boot/app-boot/README.md) 把两者一并组合。闸门不持有任何记录，也不发出任何事件；每个决定都是权威的，并在调用时读取。未绑定网络的家不发生任何变化：它不要求 peer 链路，原样发出一切，也不审查任何调用。

## Peer 调用

闸门经由 [dsh-peer-client](../../peer/peer-client/README.md) 安装其家的 peer 调用闸门。`linkRequired` 即此处是否登记了网络，每次调用时读取；在未绑定网络的家上，`authorize` 不给出许可，`linkOpened` 也不提交任何内容。在受治理的家上，`authorize({ target, method, resource })` 请求 `networkAuthority.authorize({ actorId: self, action: 'peer.use', targets: [{ kind: 'node', id: target.targetInstanceId }], resource, approvals: [] }, { executorId: target.targetInstanceId })`。许可就是该调用以其 `permit` 携带的令牌；取得许可之后，闸门还为同一请求向 `networkAuthority.lease` 发起请求，那里的拒绝被忽略，因为根只为配置的期限签发租约。当权威应答 `AUTHORITY_UNAVAILABLE`，或以 `NetworkError` 抛出它时，闸门转而应答本家仍持有的、对应 `{ executorId: target, actorId: self, action: 'peer.use', resourceDigest }` 的租约，一份也没有时抛出 `PeerError('AUTHORITY_UNAVAILABLE')`。其余每一种拒绝都是 `PeerError('GOVERNANCE_DENIED', '<reason>: <detail>')`，权威抛出的 `NetworkError` 亦然。接受方 [dsh-peer-host](../../peer/peer-host/README.md) 随该次使用把许可花掉。

`linkOpened(link, counter)` 在一次 hello 存下新链路之后运行。在受治理的家上，它经 `networkAuthority.command` 提交 `{ type: 'peer.open', linkId, left, right, basis: 'root', approvals: [], consent: { endpointId: counter.instanceId, expiresAt, signature } }`，并忽略应答——拒绝与根不可达一视同仁——因为链路在两端都已持久。闸门以 basis `root` 提交，因为它无法知道哪条规则覆盖该链路；根只接受根本身使用这一 basis，于是节点的提交以 `DENIED` 被拒。只有发起提议的端点的闸门会提交，所以链路只在根提议它时才被登记。网络从未登记的端点是 `NOT_FOUND`。

## 出站发送

闸门设置 [dsh-http-proxy](../../util/http-proxy/README.md) 那进程级的唯一出站策略；该 effect 随插件离去，并恢复此前设置的策略。`decide(request)` 按以下顺序应答：

1. 未绑定网络的家放行一切。
2. 节点借此抵达其根的控制通道被放行：Grant 的 `auth/challenge` 与 `auth/token` 交换、`network/control-enroll`，以及 `api/network/{authorize,apply,changes,ack,operation}` 各路由，只要发往权威报告的 control origin。
3. 代表远端实例执行的运行所发出的请求（`scope.origin`）以 `DENIED` 拒绝。
4. 非转发的环回 HTTP 请求就是本机，放行；发往环回主机的 dial 亦然。
5. 根发出的非转发 HTTP 请求放行：owner 自己的出站由本地执行策略决定。
6. 非转发、发往网络已登记端点的 HTTP 请求，若是业务调用则放行：`network/network-enroll`、`api/networkQueue/` 与 `api/networkTransfer/` 服务，或 `network/transfer/` 分块路由。那端的服务会消费调用方携带的许可，故闸门不再另行索取 `rest.call`；发往该端点的其他路由仍按下条判断。
7. 其余一切都是闸门替根请求的 `rest.call`。

HTTP 请求以 `{ kind: 'endpoint', id: normalizeOrigin(url.origin), method, path: url.pathname }` 为目标，转发指名某个实例时再加上 `{ kind: 'node', id }`，并绑定 `{ via: 'http', origin, method, path }`，转发时则是 `{ via: 'ssh-forward', instanceId, action }`。dial 以裸端点 origin 为目标——端口 443 是 `https://host`，端口 80 是 `http://host`，其他端口保留其端口——并绑定 `{ via: 'dial', host, port }`。`ws:` 或 `wss:` 升级以其所依托的 HTTP(S) origin 命名；其他 scheme 以 `INVALID_COMMAND` 拒绝。执行者在自身出站时是本实例，在转发时是被转发的实例。转发所指的实例若已被某个节点登记为它的端点（`instance:<id>`，见 [dsh-network-authority](../../network/network-authority/README.md) 的 `endpoint.register`），则由该节点执行，并以它为节点目标，绑定的改为 `{ via: 'ssh-forward', endpoint, action }`；发往没有实例 id 的运行时的转发不指名任何节点，由根拒绝。令牌的取得与 peer 调用相同，只是以 `rest.call` 取代 `peer.use`。对转发，决定是 `{ kind: 'allow', headers: { 'x-dsh-network-permit': <token as JSON> } }`，由接收实例花掉；否则令牌在同一次调用中经 `networkAuthority.consume(token, { expected: { executorId: self, actorId: self, action: 'rest.call', resourceDigest } }, () => true)` 花掉，随后放行发送。拒绝是携带网络原因的 `{ kind: 'deny', reason, detail }`，策略 `fetch` 在什么都没发出之后把它作为 `fetch failed` 的 cause 浮现。

## 转发的 Remote 调用

[dsh-api-gateway](../../api/gateway/README.md) 的可选 `typertGatewayReviewer` 在插件的生存期内提供，并随其 fiber 撤回。`review(request, endpoint, proceed)` 对未绑定网络的家、对不是 Grant 的调用者都不改变什么。携带 `x-dsh-network-permit` 的调用总会把许可花掉：`networkAuthority.consume(JSON.parse(header), { expected: { executorId: self, actorId: <令牌自身的 actorId>, action: 'rest.call', resourceDigest: resourceDigestOf({ via: 'ssh-forward', instanceId: self, action: 'POST /api/<endpoint>' }) } }, proceed)` 在消费之内运行该调用，所以许可恰好花一次。`NetworkError` 变为 `TypertGatewayError('authorization-denied', endpoint, '<reason>: <detail>')`；其他任何失败保持其身份。没有该头时，名为 `remote-host-*` 且持有 `harniverse.administer` 的 Grant，在除控制端点（`remoteRuntime/*`、`network/*`、`peer/challenge` 与 `peer/hello`）之外的每个端点上以 `authorization-denied` 被拒；本地 owner 与 peer 保持各自的检查。

## 被关闭的链路

delta 为 `peerLink.closed` 且链路以本实例为一个端点的 `network/decision`，会关闭两份本地副本：接受方经 `ctx.get('peerHost')?.closeLink(linkId)`，发起方经 `closePeerTargetLink(home, other, self, now)`。目标存储里没有另一端点的记录，只是这一端未曾发起，予以吞掉；其他任何失败记为告警，绝不抵达发出该决定的代码。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `dshHome` | — | 根关闭链路时闸门要关闭其 peer 目标的 Harness 家；缺省即标准的 `DSH_HOME` 解析。 |

## 验证

在仓库根目录：

```sh
node_modules/.bin/vitest run packages/network/network-gate
```

## Model Experience

### 经调用工具转达的受治理发送与调用的拒绝

#### 模型看到的内容

没有直接内容：本包不注册任何工具，也不注入任何提示词。它作出的拒绝只经由提出请求的工具或 Remote 调用的结果抵达模型：没有令牌的出站发送以 `fetch failed` 失败，网络原因是其 cause；peer 业务调用以 `GOVERNANCE_DENIED` 或 `AUTHORITY_UNAVAILABLE` 失败；转发的业务调用应答 `authorization-denied`。

#### Token 影响

自身没有：上述每条消息都由调用工具的结果携带，且仅在调用被拒时出现。

#### KV Cache 影响

独立于每一次模型请求；本插件不改变任何请求前缀，一次拒绝只改变被拒调用的结果。

## Known Limitations and Deferred Work

- **消费者可见的缺口** — 随转发抵达网络之外运行时的许可不会在那里被消费：只有受治理的实例才核验许可，因此对这类运行时，owner 的登记与根对该 owner 的规则就是闸门的全部。
- **消费者可见的缺口** — 根需要一条 `rest.call` 规则才能把业务端点转发给受治理的节点；没有它，转发在发出任何内容之前即被拒绝。
- **消费者可见的缺口** — 代表远端实例执行的运行没有出站，控制通道除外：它请求的每次发送都被拒绝。
- **消费者可见的缺口** — `ws` 的裸套接字与子进程在策略之外；经共享传输发出的升级按其所依托的 HTTP origin 裁决。
- **消费者可见的缺口** — 节点无法在根处登记 peer 链路：只有发起提议的端点的闸门会提交，而它以 basis `root` 提交 `peer.open`，根只接受来自自身的这一 basis。两个已登记节点之间的业务使用会被根拒绝，直到它们的链路被登记，而这只在根提议该链路时发生。改为指名规则需要一次对树的读取，而权威没有向闸门提供。
- **维护者约束** — 控制通道凭一份路由清单与权威报告的 control origin 放行；权威新增的路由必须列在此处，否则节点无法抵达其根。
- **维护者约束** — 每个作用域只组合一行闸门：第二行会接管第一行的 peer 调用闸门与出站策略，随后因 gateway 审查者已被提供而挂载失败。
