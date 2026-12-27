# @deepseek-ai/dsh-client-connection

Host half 还提供经过认证的 `POST /api/session/import`。它只允许把官方 foreign-session artifact（纯 JSONL 或 Zstandard 分帧）导入现有 workspace，调用方可以选择 supervised 或 unsupervised 的归档 posture；内容已经导入过的 artifact 以 409 加已有归档的 `sessionId` 应答；导入结果不会创建运行中的 Agent。

[English](README.md) | 中文

协议消费层：客户端插件的 apply 会挂载 `ctx.connection`（共享 API 客户端 + 当前页面的 loopback 状态 + 可观察且按 generation 生效的 `hostDescription` + 单消费方流循环启动器）；导出表层携带协议约定类型、`AbstractApiClient` 抽象，以及循环的 sink／配置类型。每次就绪握手成功后，都会在 `onConnected` 之前发布完整的 `host.describe` 值。连接序列开头的三次尝试允许慢速 Host：其打开与认证的截止时间是 30 秒而非 3 秒，重试间隔为一到两秒，超过常规截止时间的尝试会报告 `slow` 而不被放弃；明确失败的传输仍然立即失败，之后的尝试使用常规截止时间与退避。传输重连会保留上一次握手的值，直到下一次握手将其替换，因此同一身份的重连不会让依赖它的界面清空；显式 stop、目标切换与身份变更才会清空它。浏览器载体以 HTTP POST 发送 unary／respond，并为 `events.mux`、`events.host` 与 `events.streams` 各开一条只下行的 WebSocket；进程内载体满足同一抽象。Host half 持有唯一 `/api` route 及其 Fetch bridge；已注册的 Typert interceptor 会先认领自己的 Remote endpoint，未认领请求再回退 API Proxy。Loopback hostname 判定逻辑留在包内部。node 半侧认证每个网络请求，将已接受 principal 传入 HTTP 与 WebSocket 分发，并在选择 handler 前检查每个 legacy 或 Typert endpoint 所需的 capability。未知 endpoint 和缺少 policy 元数据的 endpoint 会被拒绝。认证 bypass 仍仅限回环并携带全部 capability。`POST /api/attachment/upload` 在同一栅栏与认证之后流式接收单个通用文件：额外要求 `harniverse.operate` capability（观察者不能向会话注入内容），先按附件存储的字节上限预检 `Content-Length`，分块请求体一旦越限立即截断，成功返回持久化的 `FileAttachmentRef` 回执；存储准入失败映射为 413／400／500。平台载体与 ConnectionController 循环属于包内部；apply 负责选择并驱动它们。下行边界见 [WebSocket 下行载体 Agent Note](../../../.agents/notes/implemented/architecture/2026-08-04-websocket-downlink-carrier.md)。

通道 handler 或 `/api` interceptor 收到的每个 RPC 调用（`ConnectionRpcInvocation`）都携带 `headers`：HTTP 请求头的只读快照，内容是 bridge 向后传递该请求时的请求头，并且与载体自己的请求对象相互独立。`get`、`has` 与迭代等读取操作按该请求作答，而 `append`、`delete` 与 `set` 抛出 `TypeError`。已注册的 Typert interceptor 会把该快照转发到它的 Remote 调用请求上。

`ctx.connection.authentication` 发布经 Host 校验、供本地管理使用的页面身份，并在远程目标断连与传输重连期间保留该身份；只有握手校验出另一身份时才会替换，消费方以这次替换作为身份转换并据此清空状态。绑定机器的 API 调用还要求自身的传输 generation 已完成身份匹配。每次 unary 调用都会捕获发起身份，并要求响应或 receipt 在任何消费者可见前携带同一身份；元数据缺失或不匹配会撤回受影响的身份并重启握手。每条下行流先发送一条由载体截获的 `connection.authenticated` 控制消息，就绪要求 unary、mux 与 host 身份精确一致。任一流刚打开便收到的业务帧会留在 generation 局部队列中，直到三方身份一致；匹配就绪后按各流顺序排空，不匹配或 generation 失败则直接丢弃，不会抵达 sink。每个队列默认最多保留 1,024 帧（`preReadyBufferMaxFrames`）；即使 `host.describe` 停滞，溢出也会使 generation 失败并重建。每个有 mutation 或因携带 secret 而 principal-bound 的 unary 还会把当前身份作为由 Host 强制执行的 expected-principal 前置条件。该边界只传输 `kind`、`grantId` 与 `grantRevision`。

`hostDescription.bootId` 标识一个 API Proxy 进程生命周期。它在同一 Host 服务的多个连接 generation 间保持稳定，并在重启后改变，使消费方能够隔离缓存的进程本地状态，而不会把重连误判为重启。

浏览器半侧消费[客户端认证](../authentication/README.md)来处理 HTTP 调用、上传接入及事件连接恢复。`health` 是认证快照与传输 generation 的只读投影；需要刷新的认证状态优先于仍打开的 socket。Host 对分发前的 HTTP 401 添加 `x-dsh-authentication: required` 和 `cache-control: no-store`。只有这种明确分类的拒绝才允许重试一次，网络故障和 403 不允许。上传重试保留 XHR 进度及取消能力，再次收到明确拒绝时需要手动重新认证。

浏览器 fixture（测试前置数据）在预置日志上实现[会话搜索范围](../../host/apiproxy/README.md)。它通过折叠日志取得当前消息和结果，直接从日志读取工具调用。工具错误的名称和代码也参与搜索。fixture 在内存中模拟排序；Web 浏览器测试使用 SQLite。

## /api 响应编码

Host bridge 会为每个带缓冲的 `/api` 响应协商 `content-encoding`：请求提供 `br` 时用 Brotli，否则用 gzip，两者都未提供时原样发送。以 `q=0` 提供的 token 视为拒绝。小于 1 KiB 的响应保持原样，因为该尺寸下编码省不出一个往返。每个带缓冲的响应即使原样发出也声明 `vary: accept-encoding`，使共享缓存不会把已编码正文发给从未提供该编码的客户端；上游的 `vary` 会被保留而非替换，而 `content-length` 始终描述实际写出的字节数。只有 `application/json` 会被缓冲，其余每种 content type 都原样流过：事件流必须逐帧到达浏览器，会话日志 ZIP 导出则在其自有的有界容量闸门下流式输出，以确保 Host 从不持有整个归档。该白名单使未来新增的流式 content type 无需在此处被记得也能保持正确。编码运行在 zlib 线程池而非同步执行，因为 Host 在同一事件循环上应答其他所有请求，数兆字节的历史页面否则会阻塞并发 RPC。Brotli 质量刻意低于其默认值：默认值会为这样一个页面多花约 60 ms 却只换来数个百分点的压缩率，等于把延迟从网络搬到 Host。这一点对冷历史页面最为重要，其中已结算的 `assistant/chunk` 事件压缩比约为十比一（[实测](../../../.agents/notes/implemented/architecture/2026-08-22-compaction-first-session-history.md)）。

## /api 浏览器信任栅栏

node 半侧在桥接或 upgrade 前守卫 `/api` 下的每个入口（`src/api-request-trust.ts`）。每个请求，无论是否带浏览器标记，`Host` 都必须是回环地址或匹配规范化的 `trustedHosts` authority；附带的 Origin 与 Fetch Metadata 也必须描述同源请求，除非准确 Origin 位于 `trustedOrigins`。即使显式配置了跨 Origin，Host 信任仍是必需条件。这仍是 DNS 重绑定与混淆代理人防御，而不是认证。独立认证提供方随后验证短期 Access Token 或浏览器 session，遭拒的 HTTP 或 WebSocket 接入不会进入 RPC 分发。非回环 listener 要求直接配置 TLS 证书与密钥，回环可以继续使用明文 HTTP；HTTPS 浏览器 session 使用 Secure `__Host-` cookie，认证响应不可缓存。非回环组合仍通过推导的 LAN 字面量或 `--trusted-host` 声明服务名称；Web profile 会打印生效的信任策略与非机密的连接通过／拒绝标记。决策记录：[api 浏览器信任边界](../../../.agents/notes/implemented/architecture/2026-07-28-api-browser-trust-boundary.md)与[公钥 Grant 认证](../../../.agents/notes/implemented/architecture/2026-08-17-public-key-grant-authentication.md) Agent Note。

## `/api` WebSocket 下行

`/api/events.mux`、`/api/events.host` 与 `/api/events.streams` 各接受一条 WebSocket upgrade，并只向浏览器发送传输认证控制消息及其后的对应 `ServerRequest` 文本消息；客户端不会在这些 socket 上发送业务数据。每个 generation 开始前，`ConnectionController` 会采样 runtime 当前按 Session 划分的连续游标，浏览器把非空游标表编码到 mux URL 的 `since` 查询中，并同时携带页面稳定的在场令牌 `page`（主机把该令牌绑定到这条流，使 `session/notify` 帧路由到认领会话的页面；令牌以 `pageToken` 暴露在连接句柄上）；Host 在 upgrade 前一并校验。任一 socket 结束都会使当前 connection generation 失败，并用新的游标采样重建两条流；连接就绪要求两条认证控制消息、匹配的 `host.describe` 响应身份以及流建立全部完成，随后带缓冲的业务帧才能抵达消费方。Host teardown 会终止两条 socket、中止各自的 source，并等待 source 清理完成后再返回。普通网络 GET 这些路径会返回 426，不保留 SSE（Server-Sent Events）回退；`toFetchHandler` 的 SSE 编解码只服务进程内同构载体。

## 实体流下行与连接预算

`/api/events.streams` 是第三条下行：页面作用域的载体（必填的 `page` 查询令牌，upgrade 前校验），把全部按实体划分的流家族——终端跟随、终端保活、浏览器跟随、工作区文件监视——多路复用为可寻址的子流，页面持有的长连接数量因此恒定，与监视的目录数、终端数、工作区数无关。浏览器同源 HTTP/1.1 连接池约六条且跨标签页共享；原先"每实体一条 GET"的流会饿死该连接池（见[实体流下行 Agent Note](../../../.agents/notes/implemented/architecture/2026-10-28-entity-stream-downlink-channel.md)记录的事故）。子流的开关走普通 `events.streams.open`／`events.streams.close` unary POST（capability 为 `harniverse.observe`，与各家族自身的流同一栅栏）；帧按订阅标记为 `sub/ready`→`sub/frame`→`sub/end`。下行严格只下行；socket 掉线会把每个子流以传输失败终结，由各消费方自己的恢复阶梯重新打开；页面最后一条下行退出时，服务端会回收其残余子流（即流中止即解除挂接的子流形态）。浏览器 GET（携带 `Sec-Fetch-Site`）访问四条遗留按实体流路径一律回答 410，不做 SSE 回退；一等方非浏览器客户端（desktop 主进程、脚本）与进程内同构载体保留各家族 SSE 路由——与 mux/host 的 SSE 形态完全一致。

客户端持有长连接账本（`connection-budget`）：页面打开的每条 WebSocket 与每条长寿命 SSE 流都会计数，越过六连接线时在控制台告警一次。乘上实体流下行的页面恰好持有三条事件 WebSocket、零条悬挂 SSE GET——e2e 连接预算场景用 CDP 级断言钉住这一不变量。

## 远程主机目标

`ctx.connection.target` 发布当前选中的机器：`{ kind: 'host' }` 或 `{ kind: 'remote', id }`。`switchTarget(target)` 在同一文档内切换，不导航也不修改浏览器 URL。它取消旧机器的请求、上传和事件流，同步调用流消费方的 `onTargetChange`，并在消费方清理完成后启动新流。返回的 Promise 不等待网络就绪，因此远程机器不可用时仍可返回本机；重复选择同一目标会保留当前 generation。`api` 为根级消费者保留稳定接口；`captureApi()` 把机器所属对象绑定到当前 generation，并在其结束后拒绝继续调用。

认证、远程主机管理、设置和凭据留在原始 Host。普通 `/api` 请求、上传和事件流通过已连接的 SSH 协调器发送，`dshRemoteHost` 仅作为传输路径参数使用。Host 在本地认证浏览器、检查 endpoint capability、移除本地 hop-by-hop 凭据，并把远程响应身份改写为本地身份。附件上传与会话导入两个 exact 路由遵守同一参数：目标格式非法以 400 拒绝、协调器路由不可用以 503 失败，绝不在本地 Host 上落盘。协调器持有 SSH Access Token 并负责远程连接清理；切换浏览器目标不会断开 SSH 或停止远程进程。

## 模型体验

无。协议消费层只在浏览器与主机之间搬运已经组合好的消息；这里没有任何内容进入模型请求。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

## 已知限制与暂缓事项

- **浏览器 WebSocket inbox 没有独立的字节上限**：Host 流队列有帧数限制，并从持久游标重连，但单个超大帧或永久落后的浏览器回调仍可能保留大量客户端内存。
- **`/api` 桥把每个请求体整体缓冲在内存里**：`maxRequestBodyBytes`（默认 160 MiB，按默认 100 MiB 图片总量上限经 base64 膨胀加信封余量得出）因此同时是单请求的驻留内存上界；要降低它而不缩小图片限额，需要流式请求体路径。
- **远程浏览器目标要求本地协调器已连接**：页面不会重新建立 SSH，也不会暴露远端 Access Token；模型和搜索设置仍由本地负责，并在显式 connect 时同步。
