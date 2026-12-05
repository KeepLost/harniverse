# dsh-http-proxy

[English](README.md) | 中文

Harness 的**进程级出站代理策略**：从启动环境（`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`，任意大小写）解析出唯一一份策略，安装到 Node 全局 `fetch` 与 `WebSocket` 所解析的 dispatcher 符号之后，并向进程内所有表面——包括 web-fetch 传输——给出同一个路由答案。派生子进程永远看不到派生值：进程环境保持用户自己的拼写原样不动，隔离子进程基底则移除全部代理变量名。

Node 内置的 `fetch` 自身忽略代理环境变量，因此无论用户导出什么，每个 harness 请求都会直连。一次安装即可覆盖 LLM 适配器、web 搜索以及任何普通的 `fetch()` 调用者，而无需改动它们的代码：启动器（`dsh` profile boot）在第一个插件挂载之前完成解析与安装，且从启动环境快照而非 `process.env` 解析——这正是让声明在 `.env` 层中的代理得以生效的原因；`NODE_USE_ENV_PROXY` 做不到这一点，因为 Node 在进程启动时就采样了环境。

这是一个**库而非插件**：传输策略在进程内只有一个答案，没有可供组合挂载、替换或作用域化的东西。Harniverse 以**原生方式**承载它——不依赖 `undici`：安装的 dispatcher 遵循 Node 的分发约定，使用原生 HTTP 与 TLS 传输处理请求和升级。

全局 `fetch` 有一类请求永远到不了那个 dispatcher。端口被 Fetch 标准屏蔽的 URL——IRC 的 6665–6669、X11 的 6000、SIP 的 5060 与 5061，以及另外七十五个——会在分发之前以 `bad port` 被拒绝。这道防线保护的是浏览器免受跨协议请求；运营者自己架在这种端口上的端点并不该受它牵连。`fetchUnblocked` 就是去掉了这一项拒绝的全局 `fetch`：`fetch` 能服务的 URL 原样交给它，被拒绝的 URL 则交给当前策略自己的传输发送。

## API

```ts
import {
  clearedProxyEnv,
  fetchUnblocked,
  installProxyFromEnvironment,
  proxyRouteFor,
  requestViaProxy,
} from '@deepseek-ai/dsh-http-proxy'
```

| 导出 | 职责 |
|---|---|
| `installProxyFromEnvironment(env, report)` | 从启动环境解析策略、上报每一个被拒绝的值，并安装到全局 fetch 的 dispatcher 之后。返回恢复先前 dispatcher 与策略的处置函数；`process.env` 从不被改写。 |
| `proxyRouteFor(url)` | 单个请求应如何发送，从当前策略的一次读取作答：`{ proxied: true, proxy }` 或 `{ proxied: false }`。 |
| `requestViaProxy(proxyUrl, url, options)` | 唯一的共享代理跳：`http:` 目标用绝对形式请求，`https:` 目标走 `CONNECT` + TLS。返回最终响应与可中止整跳的句柄。 |
| `clearedProxyEnv()` | 每个代理变量名一条 `undefined` 记录，供隔离子进程基底以及必须直连自身夹具服务器的回放使用。 |
| `fetchUnblocked(input, init)` | 对其能服务的每个 URL 就是全局 `fetch`；端口被 Fetch 标准屏蔽的 URL 则交给当前策略自己的传输发送——它点名的代理，或一个直连 socket——并按源站给出的样子作答。 |
| `fetchRefuses(url)` | 全局 `fetch` 是否会因端口被 Fetch 标准屏蔽而在分发前拒绝某个 `http(s)` URL。 |

## 策略语义

- **解析顺序**：scheme 自身的变量优先，然后是 `ALL_PROXY`，最后——仅对 HTTPS——回退到 HTTP 代理。被拒绝的槽位（非法 URL、SOCKS、不支持的协议）让该 scheme 保持直连；诊断与路由保持一致，任何回退都不会把请求发往用户从未指定的位置。
- **诊断不携带值**：代理 URL 可能内嵌 `user:password`，因此消息只点名变量。
- **回环永不走代理**（`localhost`、`127.0.0.0/8`、`::1`、IPv4 映射形式），且每份旁路名单都会并入这些条目。
- **`NO_PROXY` 匹配**：逗号/空白分隔；条目匹配主机及其全部子域；可选的 `:port` 必须等于有效端口；IPv4 CIDR 条目（`10.0.0.0/8`）覆盖范围内任意端口的全部 IPv4 字面量；`*` 旁路一切。并入回环条目后的合并名单只存在于策略对象内部，绝不作为环境值导出。
- **运营者豁免查询**：`operatorBypassed(url)` 判断某个目的地是否被运营者亲手写下的条目（不含回环基底、不含 `*`）显式点名——直连路径默认仅限公网的消费者（`dsh-web-fetch-http`）以此作为准入运营者点名目的地的豁免信号。
- **WebSocket 路由**：Node 全局 `WebSocket` 对 `ws:` 使用 HTTP 策略，对 `wss:` 使用 HTTPS 策略。回环与旁路升级交给被替换的 dispatcher；若不存在，则使用原生直连。代理升级使用 `CONNECT`；`wss:` 另加源站 TLS，并正常校验证书。代理凭据仅发送给代理。握手失败或取消会关闭尚未交付的连接；dispose（资源释放）等待未完成的握手，成功升级后的 socket 由调用者拥有并关闭。
- **未导出任何代理**：不安装任何东西、不触碰任何环境变量名——全局 `fetch` 逐字节保持 Node 内部默认传输。
- **被屏蔽的端口走策略自己的传输**：`fetchUnblocked` 按 `proxyRouteFor` 给每个调用者的答案路由这类 URL，因此已安装的策略能触达 dispatcher 永远看不到的端口。回复按源站给出的样子交回：重定向原样返回而不跟随，内容编码也不解码。

## 消费者

- `dsh` profile boot 在启动时安装策略，并在关机时处置。
- `dsh-web-fetch-http` 咨询 `proxyRouteFor` 并让代理 URL 走 `requestViaProxy`（不做本地 DNS 固定——由代理解析）；回环与旁路 URL 保持固定的直连传输。
- `dsh-subprocess` 在 `scrubbedParentEnv()` 中移除全部代理变量名（`clearedProxyEnv()`），隔离子进程基底与用户路由隔离；完全信任基底（`ambientEnv: 'full'`）复制 `process.env`——本包从不改写它——因此这些子进程逐字保留用户自己的变量。
- LLM 适配器（`dsh-llm-pi-ai`，discovery 与 provider 流）在原本调用 `globalThis.fetch` 的位置改用 `fetchUnblocked`：端口被 `fetch` 拒绝的路由——比如运营者架在 `:6666` 上的网关——经策略的传输抵达端点，其余路由照旧经由已安装的 dispatcher 解析。

## Model Experience

仅间接地通过出站路由产生影响：代理改变的是模型请求的网络路径，从不改变其模型可见词汇。

#### KV Cache effect

无；路由变化不携带请求前缀变化。

## Known Limitations and Deferred Work

- **无连接池**——每个代理跳自开 socket；在未替换任何 dispatcher 时，活跃策略下未代理的直连 URL 同样按请求开 socket，`fetchUnblocked` 发出的每个请求亦然。未安装策略时，Node 内部默认传输保持其连接池。
- **被屏蔽端口的回复既不重定向也不解码**——`fetchUnblocked` 按源站到达时的样子交回答复：3xx 以该状态原样返回而不跟随；除非调用者自行设置，否则不会在 `accept-encoding` 中声明任何编码，源站因此以 identity 编码作答。
- **自身没有空闲超时**——`fetch` 通过 undici 的 header 与 body 超时约束沉默的源站；`fetchUnblocked` 把这一约束交给调用者的 signal。`dsh-llm-pi-ai` 的流空闲看门狗仍包裹每个 provider 请求，因此需要留意的是询问调用：若端点可能挂起，请给它传一个 signal。
- **隧道仅 HTTP/1.1**——CONNECT 臂不协商 ALPN，因此要求 HTTP/2 多路复用的源站暂无法走代理。
- **不服务 worker 线程**——worker 拥有各自的 `globalThis` 与 dispatcher；在此安装无法触达，且模型脚本的运行时不得接收可能携带凭据的代理 URL。
