# @deepseek-ai/dsh-web-fetch-http

[English](README.md) | 中文

一个匿名公共 HTTP(S) `WebFetchProvider`，用于 harness [web 能力 seam](../web/README.md)（`ctx.web`）。它获取具体 URL，返回状态码和长度受限的解码内容。

这是一个**实现**包：它向 `ctx.web` 注册提供方，不拥有该键，也不注册面向模型的工具。它是函数／命名空间插件（`inject: ['web']`）。

## 职责拆分

提供方拥有**安全资源获取**：在缝的[目标策略](../web/README.md)之上做 URL 验证并加上自身的长度上限、公共地址 DNS 解析与 IP 固定的 HTTP 传输、重定向策略、资源兜底超时、中止传播、字节上限、charset 解码、内容类型分类与二进制拒绝。`@deepseek-ai/dsh-tool-web` 拥有**呈现**（HTML→markdown、截断格式）。非 2xx HTTP 响应是*结果*（状态码 + 解码主体），不是错误；`WebError` 只用于无法安全获取或表示资源的失败。

提供方的 `timeoutMs` 是直接 `ctx.web.fetch()` 调用方和配置有误的部署所用的资源兜底，不是面向模型的工具调用预算。[`dsh-tool-call-timeout-policy`](../../guard/timeout-policy/README.md) 拥有 `web_fetch` 工具调用预算，并让 `exec.signal` 在超时时触发，以强制执行该预算。

已交付的 web 工具部署会把提供方兜底设为高于工具预算，因此模型调用通常返回 `TOOL_TIMEOUT`。如果外层截止期限先于提供方的兜底超时触发，提供方会报告 `WEB_ABORTED`，外层策略再将其替换为 `TOOL_TIMEOUT`。因此，`WEB_FETCH_TIMEOUT` 表明直接服务调用方的提供方预算已经耗尽。

## 传输卫生

- 只接受 `http:` 和 `https:` URL；拒绝 URL 中的凭据（`WEB_BLOCKED_URL`）以及过长／格式错误的 URL（`WEB_INVALID_URL`）。
- 拒绝字面量或 DNS 解析得到的非公共 IPv4／IPv6 地址，包括 loopback、私有、link-local、保留、multicast、metadata 和 IPv4-mapped IPv6 地址；除非运营者的 `no_proxy` 旁路名单显式点名了该目的地（主机、IP 或 IPv4 CIDR 网段）——这是运营者的豁免，直连钉死路径保持不变、仅放行被点名的私有范围。DNS 错误、空答案、无效答案以及公共／非公共混合答案依旧 fail closed。
- 在每次请求前解析主机名，并把 socket 直接连接到已验证的地址，同时保留 URL 主机名作为 HTTP `Host` 标头和 HTTPS TLS server name。当进程级出站代理策略让该 URL 走代理时，该跳改走策略的共享隧道且不做本地地址解析——由代理解析源站——回环与旁路名单中的 URL 仍走固定的直连路径。两条路径都经由 `dsh-http-proxy` 受门控的传输发送。
- 每一跳之前询问进程的出站策略，与 `dsh-http-proxy` 对其每条传输的门控一致：被拒绝的跳从不连接，并以 `WEB_PROVIDER_ERROR` 失败，其 `cause` 为策略的 `OutboundDeniedError`；放行所授予的 header 随该跳同行。未设置策略时不询问任何东西。
- 强制执行 URL 最大长度、响应字节上限（`WEB_FETCH_TOO_LARGE`）、解码主体字符上限、超时（`WEB_FETCH_TIMEOUT`）以及有界的重定向预算。
- 把调用方的中止信号（`WEB_ABORTED`）传播到网络请求与流式读取。
- 跟随 HTTP 重定向（包括跨源——请求是匿名的，没有可转发的凭证），不超过 `maxRedirects` 跳数预算；每一跳都重新执行完整的 URL 卫生与公共地址验证，超预算时报 `WEB_REDIRECT_BLOCKED`，抓取结果如实报告最终落地的 URL。
- 发送显式的产品 `User-Agent`，绝不伪装成浏览器。
- 不受支持的内容类型（例如二进制）以 `WEB_UNSUPPORTED_CONTENT_TYPE` 拒绝。

## 配置

| 配置键 | 默认值 | 含义 |
|---|---|---|
| `maxUrlLength` | `2048` | 接受的请求 URL 最大长度。 |
| `maxResponseBytes` | `5_000_000` | 响应主体最大字节数。 |
| `maxBodyChars` | `100_000` | 解码主体最大字符数。 |
| `timeoutMs` | `30_000` | Node 定时器范围内的抓取超时：直接 `ctx.web.fetch()` 调用方的资源兜底，而非面向模型的工具调用预算（后者属于 `dsh-tool-call-timeout-policy`）。 |
| `maxRedirects` | `5` | 跟随的最大重定向跳数（`0` 表示一律不跟随）。每一跳都重新执行 URL、DNS 与公共地址验证。 |
| `userAgent` | `harniverse/<version>` | `User-Agent` 标头。 |

数值限制会在插件构造时验证：每个上限都必须是正的有限数；`maxRedirects` 必须是非负整数。无效值会抛出异常，不会静默构造限制荒谬的提供方。

## 模型体验

通过 [`dsh-tool-web`](../tool-web/README.md) 间接影响；该工具把此提供方经 `maxBodyChars` 限制的解码文本或由 HTML 转换得到的 markdown 置于抓取结果包装层中，并保留提供方失败；重定向、标头与传输机制保持隐藏。

#### KV Cache 影响

不会直接导致 KV Cache 失效；请求前缀变更由上述消费方负责。

## 已知限制与暂缓事项

- **公共地址策略有意保持严格**：主机名只有在每个 DNS 答案都是有效公共地址时才可用，直接请求会把 socket 固定到其中一个已验证答案。唯一的豁免属于运营者：被当前 `no_proxy` 名单显式点名（主机、IP 或 IPv4 CIDR 条目）的目的地保持钉死直连路径，同时放行其私有范围。不会跟随重定向；调用方必须在目标 URL 独立通过 URL 与 DNS 策略后重新抓取。
- **只解码文本内容**：包括 html/xhtml 与 `text/*` 加 JSON/XML 家族；缺少 `Content-Type` 或任何二进制类型都会抛出 `WEB_UNSUPPORTED_CONTENT_TYPE`，可提取文本的 PDF 解码属于明确的暂缓工作。
- **charset 只来自 `Content-Type` 标头**（默认为 UTF-8）：HTML `<meta charset>` 声明会被忽略；声明但无法识别的 charset 标签会抛出异常，而非回退。畸形的多标签声明只有在其中一个标签表示 UTF-8 时才恢复（fatal 解码器：非法字节以 `WEB_UNSUPPORTED_CONTENT_TYPE` 拒绝而不是产生乱码）；不含 UTF-8 标签的声明仍然不支持。
