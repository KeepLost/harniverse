# Agent Note: 出站 `fetch` 由 harness 自己拥有

Status: implemented

[English](2026-12-05-harness-owns-outbound-fetch.md) | 中文

## 问题

Node 的全局 `fetch` 在分发之前先套用浏览器的规则。它拒绝端口落在 Fetch 标准屏蔽名单上的任意 `http(s)` URL——共八十两个端口，例如 IRC 的 6665–6669、X11 的 6000、SIP 的 5060 与 5061、10080 等——报 `TypeError: fetch failed`，原因为 `bad port`。它忽略代理环境变量。它还经由一个全局符号读取 dispatcher，而任何被导入的 npm `undici` 副本都会重定义这个符号。对运营者而言，第一项是不透明的：`llm-pi-ai` 的一条路由，其网关监听在 `:6666`——一个 OpenCode 与 curl 都能毫无怨言地访问的地址——记录下一条又一条在三到十二毫秒内以 `Connection error.`（`TRANSPORT`）失败的 `llm/wire-attempt`，每次重试皆然，端点询问则回答 `could not reach …`（`DISCOVERY_FAILED`）。这份名单保护的是浏览器免受跨协议请求；运营者自己架在这种端口上的端点并不该受它牵连，而 `settings.yaml` 里没有任何东西能解除它。

第一个修复（#358）保留了 Node 的 `fetch`，并针对名单上的一份拷贝另加了第二条路径。它在下一个版本之前被撤回：那份名单是对一种这里无人拥有的运行时行为的拷贝，调用者得到哪种传输取决于其 URL 的一个偶然属性，而且只有记得第二个入口的调用者被覆盖，其余的照样失败。

## 决策

**一个出站客户端，在启动时挂载为进程的 `fetch`。** [`dsh-http-proxy`](../../../../packages/util/http-proxy/README.md)——本就拥有代理策略及其代理跳的包——承载 `policyFetch`，一个基于 Node `http`、`https` 与 `tls` 的、与 `fetch` 兼容的客户端。请求以 `new Request(input, init)` 解析，按 Node `fetch` 发出的 header 发送，按 `fetch` 的规则重定向、解码、限时与中止，每一跳都按当前策略走：经由策略点名的代理，或通过 keep-alive 连接池直连源站。`installOutboundTransport` 挂载它并从启动环境安装策略，位置正是启动器过去只安装策略的地方。HTTP(S) 之外的 URL 不触达网络，仍是 Node 自己的。没有任何消费者为它改动：LLM 适配器、web 搜索、chat 适配器、通知发送器以及每个 provider SDK 照旧调用 `fetch`。

有两处曾依赖只有 Node `fetch` 才提供的东西，现已迁移。过去通过 `fetch` 驱动已安装 dispatcher 的测试，现在按它自己的契约驱动；dispatcher 留给仍解析其符号的东西——`WebSocket` 升级。`dsh-peer-client` 过去通过作为 `dispatcher` 传入的 npm `undici` `Agent` 来钉住 peer 的 TLS 身份，现在在客户端的 `agent` 选项下传入一个 `https.Agent`：直连跳借用它的连接，经隧道的握手从它取 TLS 选项。至此工作区内没有任何包导入 npm `undici`，那个过去会替换 harness dispatcher 的导入也不复存在。

## 考虑过的替代方案

**为 Node 拒绝的端口另开一条路径。** 已在 #358 发布并撤回，理由见“问题”一节：一份拷贝的名单、一种由 URL 的偶然属性决定的行为，以及只有选择加入的调用者才有的覆盖。

**在运行时探测拒绝并回退。** 否决：没有名单，但仍是按请求二选一的两套引擎，选择依赖 undici 的错误文本，且失败的那次尝试仍会围绕只能读一次的 body 构造一个 `Request`。

**把 harness 跑在 Bun 上。** 否决：Bun 的 `fetch` 没有端口防线，但一旦导出 `HTTP_PROXY` 它就把回环地址发给代理，因此策略层仍要保留；运行时被桌面端 host 进程（以 `ELECTRON_RUN_AS_NODE` 跑在 Electron 的 Node 下）、被封存的远程制品以及测试运行器钉死；而且这是一个包就够用的地方去做运行时迁移。

**用 npm `undici` 的非 `fetch` 客户端做引擎。** 否决：被锁定的主版本的导入会在 Node `WebSocket` 所解析的符号后面装上它自己的 dispatcher，并且推翻“以原生方式承载传输”的决策。

**把传输留给每个调用者。** 否决：调用 `fetch` 的十九个包里的二十五个源文件都得各自记住这件事，每个 provider SDK 都要接好它的 `fetch` 选项，而下一个调用者又会从 Node 的 `fetch` 重新开始。

## 后果

进程内的每个 `fetch()`——harness 代码或 SDK——都经由一个客户端发送，监听在 `:6666` 的路由与其它路由一样能流式输出、能列出模型，且无论安装了何种代理策略。相对 Node 自己的 `fetch`，这个客户端放弃了什么，列在 [dsh-http-proxy § 已知限制](../../../../packages/util/http-proxy/README.md#known-limitations-and-deferred-work)：尾部 header、独立的十秒连接上限、重定向流式 body、以及经代理的连接池。影响范围是整个进程而非一条路由，“必需的验证”一节以让 host 测试项目跑在生产挂载的那个客户端上作答。`WebSocket` 升级仍解析 dispatcher 符号，因此导入 npm `undici@8` 的库会在下一次安装之前让升级失去策略；进程的 `fetch` 从不读取该符号。

## 必需的验证

所触及 `src` 的逐文件 100% 覆盖。[`fetch.spec.ts`](../../../../packages/util/http-proxy/tests/fetch.spec.ts) 针对 HTTP 与 HTTPS 上的真实回环源站运行：请求组帧与默认 header、每种 body 形态、流式、连接复用、重定向矩阵（follow、manual 与 error；方法改写；跨 origin 的凭据剥离；二十跳上限；流式 body；非 HTTP 目标；缺失的 `Location`）、内容编码（以及点名了编码却没有 body 的 `HEAD` 答复）、两个等待上限、各阶段的中止、失败形态、TLS 信任与调用者钉住的 agent、代理路由、HTTP(S) 之外的 URL、挂载与撤销，以及架在 Fetch 标准所屏蔽端口上的监听器。[`install.spec.ts`](../../../../packages/util/http-proxy/tests/install.spec.ts) 继续覆盖 dispatcher 与隧道，包括调用者的 agent 选项在 CONNECT 隧道内部生效。[`blocked-port.spec.ts`](../../../../packages/llm/llm-pi-ai/tests/blocked-port.spec.ts) 针对架在这种端口上的 provider 替身，驱动正式发布的适配器与端点询问。host 测试项目在 [`scripts/test-outbound-transport.ts`](../../../../scripts/test-outbound-transport.ts) 中挂载该客户端，因此每个触达本地服务器的套件都在生产运行的那套传输上运行。
