# dsh-http-proxy

[English](README.md) | 中文

Harness 的**进程级出站 HTTP 传输**：进程发请求用的那一个 `fetch`，以及为它路由的代理策略。启动器从启动环境（`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`，任意大小写）解析出唯一一份策略，把 `policyFetch` 挂载为进程的 `fetch`，并为 Node 的 `WebSocket` 升级仍然经由的全局 dispatcher 符号安装该策略。派生子进程永远看不到派生值：进程环境保持用户自己的拼写原样不动，隔离子进程基底则移除全部代理变量名。

Node 内置的 `fetch` 自身忽略代理环境变量，因此无论用户导出什么，每个 harness 请求都会直连。它还会在分发之前拒绝 Fetch 标准为其它协议保留的端口（IRC 的 6665–6669、X11 的 6000、10080 等）——那是浏览器的防线，运营者自己架在 `:6666` 上的网关并不该受它牵连——并且它经由一个全局符号读取 dispatcher，而任何被导入的 `undici` 副本都会重定义这个符号。一次挂载同时覆盖这三件事，LLM 适配器、web 搜索、provider SDK 以及任何普通的 `fetch()` 调用者都无需改动代码：启动器（`dsh` profile boot）在第一个插件挂载之前完成传输的解析与安装，且从启动环境快照而非 `process.env` 解析——这正是让声明在 `.env` 层中的代理得以生效的原因；`NODE_USE_ENV_PROXY` 做不到这一点，因为 Node 在进程启动时就采样了环境。

这是一个**库而非插件**：传输策略在进程内只有一个答案，没有可供组合挂载、替换或作用域化的东西。Harniverse 以**原生方式**承载它——不依赖 `undici`：客户端、代理跳与已安装的 dispatcher 说的都是 Node 自己的 `http`、`https` 与 `tls`。该库还承载**出站策略 seam**：进程内唯一的一份策略，每一个发送字节的操作在发送之前都要询问它，由治理出站流量的那个组合负责设置。

## API

```ts
import {
  clearedProxyEnv,
  installOutboundTransport,
  policyFetch,
  proxyRouteFor,
  requestDirect,
  requestViaProxy,
  setOutboundPolicy,
} from '@deepseek-ai/dsh-http-proxy'
```

| 导出 | 职责 |
|---|---|
| `installOutboundTransport(env, report)` | 启动器调用的那一个：把 `policyFetch` 挂载为进程的 `fetch`，并安装从 `env` 解析出的策略。返回一个处置函数，恢复原先的 `fetch`、先前的 dispatcher、策略与环境。 |
| `policyFetch(input, init)` | 此后每个调用者使用的 `fetch`：请求按 `fetch` 自己的规则解析、重定向、解码、限时与中止，每一跳都按当前策略发送。 |
| `createPolicyFetch(timeouts)` | 同一个客户端，换一套等待上限；挂载的那一个保持 Node `fetch` 的上限。 |
| `installProxyFromEnvironment(env, report)` | 从启动环境解析策略、上报每一个被拒绝的值，并安装到全局 dispatcher 之后——该 dispatcher 如今只服务 `WebSocket` 升级。返回恢复先前 dispatcher 与策略的处置函数；`process.env` 从不被改写。 |
| `setProxyOverride(policy)` | 启动之后切换进程级策略，供代理设置页使用；`null` 恢复启动时的策略。`fetch` 按跳读取策略，除此之外无需任何改动。 |
| `proxyRouteFor(url)` | 单个请求应如何发送，从当前策略的一次读取作答：`{ proxied: true, proxy }` 或 `{ proxied: false }`。 |
| `requestViaProxy(proxyUrl, url, options)` | 唯一的共享代理跳：`http:` 目标用绝对形式请求，`https:` 目标走 `CONNECT` + TLS。返回最终响应与可中止整跳的句柄。 |
| `requestDirect(url, options)` | 直连跳，与代理跳同样受门控：出站策略放行之前不会有任何东西离开。`pinnedTo` 指出调用者自行解析出的地址，URL 则继续提供 `host` header 与 TLS server name。返回最终响应与可中止整跳的句柄。 |
| `setOutboundPolicy(policy)` / `outboundPolicy()` | 设置、清除（`null`）或读取每次发送都要询问的那一份进程级出站策略。返回恢复先前策略的处置函数；设置策略时，若 dispatcher 符号后面没有已安装的代理 dispatcher，还会把策略自己的层放到该符号后面。 |
| `runWithOutboundScope(scope, body)` / `currentOutboundScope()` | 以一个作用域运行 `body`，其中每次发送都把该作用域交给策略，并跨越它内部的每一次 await。作用域只在 `body` 内部成立。 |
| `OutboundDeniedError` | 被拒绝的发送最终呈现的拒绝：一个携带策略 `reason` 与 `detail` 的 `TypeError`，也是 `fetch` 失败时的 `cause`。 |
| `clearedProxyEnv()` | 每个代理变量名一条 `undefined` 记录，供隔离子进程基底以及必须直连自身夹具服务器的回放使用。 |

## 客户端

`policyFetch` 保留了服务端 harness 所需的那部分 `fetch` 契约，因此调用者——harness 代码，或被交给进程 `fetch` 的 provider SDK——什么都不用改：

- **解析交给平台。** 调用以 `new Request(input, init)` 读取：URL、header、方法与 body 的规则与 `fetch` 相同，违规时抛出的 `TypeError` 也相同。
- **每个 URL 都会被发送。** `http:` 或 `https:` 目标按当前策略走：经由策略点名的代理，或通过 keep-alive 连接池直连源站。没有任何端口被拒绝。其它 scheme 的 URL（`data:`、`blob:`）不触达网络，原样交给 Node 自己的 `fetch`。
- **请求的样子与 `fetch` 发出的一致。** 调用者未指定时补上 `accept: */*`、`accept-language: *`、`sec-fetch-mode: cors`、`user-agent: node` 与 `accept-encoding: gzip, deflate`。可计数的 body 携带 `content-length`，`ReadableStream` body 以分块发送并保留调用者给出的长度，无 body 的 `PUT`、`POST`、`PATCH`、`QUERY`、`PROPFIND` 或 `PROPPATCH` 以 `content-length: 0` 结束。
- **重定向遵循 `fetch` 的规则。** 默认的 `follow` 最多二十跳：303 把除 `HEAD` 外的一切变成 `GET`，301 或 302 把 `POST` 变成 `GET`，保持方法的请求会重发其可计数的 body，前往另一个 origin 的一跳会丢弃 `authorization`、`proxy-authorization`、`cookie` 与 `host`。`manual` 返回重定向本身，`error` 使调用失败，最终答复在 `response.url` 与 `response.redirected` 中带着它来自的 URL。
- **内容编码会被解码。** `gzip`、`x-gzip`、`deflate`、`br` 与 `zstd` 的答复按解码后读取，header 保持源站发送的样子；客户端不认识的编码按到达时的样子透传，`HEAD` 的答复——它点名一个编码和一个长度却不携带 body——则原样放过。
- **等待有上限。** 等待状态行满 300 秒即失败，等待中的读取者满 300 秒没有收到 chunk 时 body 失败——与 Node `fetch` 的上限相同。`createPolicyFetch` 可以替换它们。
- **失败的样子与 `fetch` 一致。** 传输失败以 `TypeError('fetch failed', { cause })` 拒绝；被中止的信号以信号自身的原因拒绝——无论是在任何东西发出之前、等待状态行期间，还是 body 传输中途。出站策略拒绝的一跳以同样的方式失败，`cause` 为 `OutboundDeniedError`，且不会有任何东西被发送。
- **调用者可以指定自己的连接池。** 通过 `agent`（本客户端唯一新增的选项，`PolicyFetchInit`），调用者传入一个 `https.Agent`：直连跳借用它的连接，经隧道的 `https:` 跳用它所携带的选项装扮 TLS 握手——peer 连接就是这样钉住服务器身份的。

## 策略语义

- **解析顺序**：scheme 自身的变量优先，然后是 `ALL_PROXY`，最后——仅对 HTTPS——回退到 HTTP 代理。被拒绝的槽位（非法 URL、SOCKS、不支持的协议）让该 scheme 保持直连；诊断与路由保持一致，任何回退都不会把请求发往用户从未指定的位置。
- **诊断不携带值**：代理 URL 可能内嵌 `user:password`，因此消息只点名变量。
- **回环永不走代理**（`localhost`、`127.0.0.0/8`、`::1`、IPv4 映射形式），且每份旁路名单都会并入这些条目。
- **`NO_PROXY` 匹配**：逗号/空白分隔；条目匹配主机及其全部子域；可选的 `:port` 必须等于有效端口；IPv4 CIDR 条目（`10.0.0.0/8`）覆盖范围内任意端口的全部 IPv4 字面量；`*` 旁路一切。并入回环条目后的合并名单只存在于策略对象内部，绝不作为环境值导出。
- **运营者豁免查询**：`operatorBypassed(url)` 判断某个目的地是否被运营者亲手写下的条目（不含回环基底、不含 `*`）显式点名——直连路径默认仅限公网的消费者（`dsh-web-fetch-http`）以此作为准入运营者点名目的地的豁免信号。
- **策略按跳读取**：每个请求在发出时询问 `proxyRouteFor`，每次重定向之后再问一次，因此一次覆盖或一次处置落在下一跳上，从不改道已经出发的那一跳。
- **WebSocket 路由**：Node 全局 `WebSocket` 对 `ws:` 使用 HTTP 策略，对 `wss:` 使用 HTTPS 策略。回环与旁路升级交给被替换的 dispatcher；若不存在，则使用原生直连。代理升级使用 `CONNECT`；`wss:` 另加源站 TLS，并正常校验证书。代理凭据仅发送给代理。握手失败或取消会关闭尚未交付的连接；dispose（资源释放）等待未完成的握手，成功升级后的 socket 由调用者拥有并关闭。每个升级在发送之前都由出站策略裁决。
- **未导出任何代理**：代理安装不往 dispatcher 符号后面安装任何东西、不触碰任何环境变量名；`policyFetch` 照常发送，直连每个源站。此时唯一可能站在该符号后面的是出站策略自己的层，见“出站策略”一节。

## 出站策略

进程内唯一的一份策略，在每一个发送字节的操作内部被询问。本包不决定谁可以连接到哪里：治理出站流量的组合调用 `setOutboundPolicy` 传入一个 `OutboundPolicy`——其 `decide(request)` 回答 `{ kind: 'allow', headers? }` 或 `{ kind: 'deny', reason, detail }`——并在停止治理时处置返回的处置函数。未设置策略时什么都不询问、不叠加任何 dispatcher，每次发送的运行方式与没有这条 seam 时完全相同。

- **`policyFetch` 在每一跳之前询问。** 首次发送与每一个重定向跳各自受裁决，因为重定向的目标是另一个目的地。放行的 `headers` 覆盖到这一个请求的 header 上，同名 header 不分大小写一律替换；后一跳会重新询问。拒绝以 `TypeError('fetch failed')` 拒绝，其 `cause` 为 `OutboundDeniedError`，且发生在任何东西被写出之前。
- **传输在发送时询问。** `requestViaProxy`、`requestDirect` 以及 `WebSocket` 背后的升级请求各自也会询问，因此无论客户端是否先问过，导出传输的调用者与经由代理 dispatcher 的升级都被覆盖。策略裁决的是请求所指的源站，从不裁决承载它的代理。同一个请求被询问两次无害；拒绝永远胜出。
- **没有代理时 dispatcher 符号同样被覆盖。** 设置了策略且没有安装代理 dispatcher 期间，一个 `PolicyDispatcher` 站在 `undici.globalDispatcher.1` 后面，裁决每一次 dispatch——方法、origin 与路径，包括升级——再把放行的那次连同授予的 header 交给原先在位的 dispatcher；原先没有时则交给原生直连跳。已安装的代理 dispatcher 不需要这一层：它自己裁决每一次 dispatch，包括它交给被自己替换的 dispatcher 的直连 URL。每一次代理安装、覆盖与处置都让这一层保持同步，清除策略则把它取走，恢复原先在位的 dispatcher。
- **请求要么是 `http`，要么是 `dial`。** `{ kind: 'http', url, method }` 是即将发往某个 URL 的请求；Node 把经由该符号的 `ws:` 或 `wss:` 升级解析为一个普通的 `http:` 或 `https:` 请求，策略看到的就是它。`{ kind: 'dial', host, port }` 是由消费者自行中继的连接，`dsh-vm-qemu-local` 为 guest 拨号做的正是这件事。二者在发送发生于 `runWithOutboundScope` 之内时都携带 `scope`：该运行代表远端实例发起（`origin`），或把 API 调用转发给 SSH forward 背后的实例（`forward`），作用域跨越运行内部的每一次 await，且不会泄漏到运行之外。
- **只有放行才发送。** 策略拒绝执行，或回答了 `OutboundDecision` 之外的形状，都与拒绝一样让请求失败且不发送任何东西；只有 `deny` 携带 `OutboundDeniedError`。被拒绝的 `fetch` 以它为 `cause` 失败，被拒绝的传输以它拒绝；被拒绝的全局 `WebSocket` 升级以关闭码 `1006` 失败，从不触达其源站——Node 交给脚本的是一个光秃秃的 `TypeError`，而非策略的错误。

## 消费者

- `dsh` profile boot 与 remote server 在启动时调用 `installOutboundTransport`，并在关机时处置。
- `dsh-web-fetch-http` 咨询 `proxyRouteFor`，每一跳都经由受门控的传输发送：代理 URL 走 `requestViaProxy`（不做本地 DNS 固定——由代理解析），回环、旁路以及运营者点名的 URL 走 `requestDirect`，固定到它自己验证过的地址，因此 web 抓取无法绕过门控离开。
- `dsh-vm-qemu-local` 在其 egress 中继连接 guest 拨号之前，以 `{ kind: 'dial', host, port }` 询问策略——在拨号 origin 的审批来源之后；拒绝即它的 `EgressDeniedError`，且不打开任何 socket。
- `dsh-subprocess` 在 `scrubbedParentEnv()` 中移除全部代理变量名（`clearedProxyEnv()`），隔离子进程基底与用户路由隔离；完全信任基底（`ambientEnv: 'full'`）复制 `process.env`——本包从不改写它——因此这些子进程逐字保留用户自己的变量。
- `dsh-peer-client` 通过 `agent` 选项传入一个 `https.Agent` 来钉住 peer 的 TLS 身份，钉住校验随策略选中的那一跳同行。
- LLM 适配器、web 搜索、chat 适配器、通知发送器以及每个 provider SDK 都无需改动：它们的 `fetch()` 调用就是 `policyFetch`。

## Model Experience

仅间接地通过出站路由产生影响：代理改变的是模型请求的网络路径，出站策略改变的是它是否被发送——被拒绝的发送呈现为调用者寻常的传输失败；二者都不改变模型可见词汇。

#### KV Cache effect

无；路由变化不携带请求前缀变化。

## Known Limitations and Deferred Work

- **代理跳各自开一个 socket**——经隧道或绝对形式的跳从不入池；只有直连跳复用到源站的连接。
- **隧道仅 HTTP/1.1**——CONNECT 臂不协商 ALPN，因此要求 HTTP/2 多路复用的源站暂无法走代理。
- **重定向无法重发流式 body**——body 为 `ReadableStream` 的请求遇到 307 或 308 会使调用失败，与 `fetch` 下的表现一致；可计数的 body 会被重发。
- **建连与状态行共用一个上限**——Node 的 `fetch` 在 header 超时之前另有一个十秒的连接超时；本客户端给这两者一个共用的 300 秒上限。
- **尾部 header 被丢弃**——答复的 trailing header 不会暴露在 `Response` 上。
- **WebSocket 升级仍依赖 dispatcher 符号**——导入 npm `undici@8` 的库会重定义该符号，升级在下一次安装之前会失去策略；进程的 `fetch` 从不读取该符号，不受影响。工作区内没有任何包导入 `undici`。
- **`fetch` 的一跳消耗两次决策**——客户端裁决这一跳，以便让放行的 header 随行；发送这一跳的传输又裁决一次。按决策消耗某种东西的策略，每一跳会消耗两次。
- **永不作答的策略会扣住它的请求**——发送等待决策；决策到达后，调用者的中止或状态行上限会被遵守，但没有任何东西能打断永不结算的策略。
- **dispatcher 符号只承载一层策略层**——在策略设置之后替换该符号后面 dispatcher 的库，会移除这一层，直到下一次代理安装、覆盖或策略变更；进程的 `fetch` 与导出的传输仍会询问。
- **不服务 worker 线程**——worker 拥有各自的 `globalThis`：dispatcher 与挂载的 `fetch` 都触达不到它，且模型脚本的运行时不得接收可能携带凭据的代理 URL。
