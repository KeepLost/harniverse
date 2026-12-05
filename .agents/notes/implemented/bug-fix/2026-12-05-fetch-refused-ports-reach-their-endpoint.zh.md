# Agent Note: 端口被 `fetch` 拒绝的路由照样抵达端点

Status: implemented

[English](2026-12-05-fetch-refused-ports-reach-their-endpoint.md) | 中文

## 问题

Node 的全局 `fetch` 会在分发之前拒绝端口落在 Fetch 标准屏蔽名单上的任意 `http(s)` URL——共八十两个端口，例如 IRC 的 6665–6669、X11 的 6000、SIP 的 5060 与 5061、10080 等——报 `TypeError: fetch failed`，原因为 `bad port`。这项检查位于 `fetch` 自身，先于 [`dsh-http-proxy`](../../../../packages/util/http-proxy/README.md) 所安装的 dispatcher 符号，因此无论已安装的代理策略还是其下的任何传输都看不到这类请求，`settings.yaml` 里也没有任何东西能解除它。对运营者而言，这个失败是不透明的：`llm-pi-ai` 的一条路由，其网关监听在 `:6666`——一个 OpenCode 与 curl 都能毫无怨言地访问的地址——记录下一条又一条在三到十二毫秒内以 `Connection error.`（`TRANSPORT`）失败的 `llm/wire-attempt`，每次重试皆然，端点询问则回答 `could not reach …`（`DISCOVERY_FAILED`）。这份名单是浏览器防跨协议请求（发往 SMTP、IRC 之类）的防线；运营者自己架在这种端口上的端点并不该受它牵连。

## 决策

**在 `dsh-http-proxy` 中提供 `fetchUnblocked`，LLM 适配器经由它发送。** 拥有出站路由的包新增一个与 `fetch` 兼容的函数：全局 `fetch` 能服务的 URL 原样交给它，而 `fetchRefuses(url)` 点名的 URL——`http(s)`、端口在 Fetch 标准名单上，该名单只写一处——交给策略自己的传输发送，也就是 `proxyRouteFor` 为每个原生消费者挑选的那一跳：`requestViaProxy` 或 `requestDirect`。请求以 `new Request(input, init)` 解析，与 `fetch` 的做法完全一致，随后按 `fetch` 的方式组帧：可计数的 body 携带 `content-length`（调用者自带的值被替换），`ReadableStream` 以分块方式发送并保留调用者给出的长度，无 body 的 `PUT`、`POST`、`PATCH`、`QUERY`、`PROPFIND` 或 `PROPPATCH` 以 `content-length: 0` 结束。失败时按 `fetch` 的样子拒绝——`TypeError('fetch failed', { cause })`——中止时以信号自身的原因拒绝。在 `dsh-llm-pi-ai` 中，交给 pi-ai 的 fetch 与端点询问都改用它，该包并把 `dsh-http-proxy` 声明为 peer。

生产代码中的端口名单在 `fetch.spec.ts` 里接受两个裁判的核对：Fetch 标准自己的名单——必须对每个端口都与之相等；以及正在运行的 Node 的 `fetch`——必须以 `bad port` 拒绝名单上的每个端口。

## 考虑过的替代方案

**把网关挪到别的端口。** 作为修复被否决，作为临时绕过保留：它修好一个端点，却让下一个端口——6000、10080、4045——以同样不透明的方式失败。

**经 npm `undici` 的 `request()` 发送。** 否决：仓库锁定 `undici@8`，其模块初始化在 `.2` 注册表符号未设置时会调用 `setGlobalDispatcher(new Agent())`，而该调用会一并重定义 Node `fetch` 所解析的旧 `.1` 符号——在 LLM 适配器里导入它，会在每个进程中替换 harness 已安装的 `ProxyDispatcher`，悄悄丢掉代理策略。它的分发契约也是 v2 版本，而非 harness dispatcher 所遵循的那一套。

**在启动时进程级替换 `globalThis.fetch`。** 否决：它能一次覆盖所有 SDK 与库，却也会在从未选择加入的代码底下更换传输，包括任何在导入时捕获了 `fetch` 或与之做比较的代码——这是一项 harness 级决策，其影响范围不是这个缺陷所能匹配的。

**经由符号背后的 Node 默认 dispatcher，配一个手写 handler 进行分发。** 否决：它需要一个自带背压的回调到流的桥接，依赖一个 Node 只在 `fetch` 首次运行时才物化的内部对象，而它所要复刻的基于路由的原生传输既已存在也已有测试。

**先调用 `fetch`，遇到 `bad port` 再重试。** 否决：它依赖匹配 undici 的错误文本，且失败的那次尝试仍会围绕调用者的 body 构造一个 `Request`——对 OpenAI SDK 发送的字符串 body 无害，对一次性的流则是隐患。

## 后果

监听在 `:6666` 的路由现在与其他路由一样能流式输出、能列出模型，且无论安装了何种代理策略：回环保持直连，非回环的被拒端口则走代理。全局 `fetch` 本就能服务的每条路由保持不变——该函数交给 `fetch` 的是它原本的参数。被拒端口这条路所放弃的：其答复按源站给出的样子返回，因此重定向以其状态原样返回而不跟随，内容编码也不解码，且其每个请求各开一个 socket。它自身也没有空闲超时，而 `fetch` 依靠的是 undici 的 header 与 body 超时：适配器的流空闲看门狗仍约束每个 provider 请求，询问调用则只受其调用者传入的 signal 约束。harness 中其它普通的 `fetch()` 调用者——MCP 传输、web hook、web fetch——仍会撞上这项拒绝；是否为它们解除，是逐个消费者的决定，不属于本笔记。

## 必需的验证

所触及 `src` 的逐文件 100% 覆盖。`packages/util/http-proxy/tests/fetch.spec.ts` 在一个被拒端口上绑定真实的回环监听器，覆盖流式答复、可计数／流式／无 body 三种请求组帧、无 body 状态码、重复的响应头、预先中止与进行中中止、不可达的源站、答复中途死掉的源站，以及经已安装策略的代理路由。`packages/llm/llm-pi-ai/tests/blocked-port.spec.ts` 针对架在被拒端口上的 provider 替身，驱动正式发布的适配器与端点询问；两套测试在使用该端口之前都先证明全局 `fetch` 确实拒绝它。

PR: #358
