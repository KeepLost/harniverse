# @deepseek-ai/dsh-mcp-client

[English](README.md) | 中文

MCP 客户端桥接插件：连接外部 [Model Context Protocol](https://modelcontextprotocol.io/) 服务器，把它们的工具注册到 `ctx.tools`，使模型能够通过服务器限定名称（`mcp__<serverName>__<rawName>`）将其作为原生工具使用。组合了 `dsh-mcp-resources` 时，每个连接还会在 `ctx.mcpResources` 上发布其资源、把服务器 instructions 作为 runtime context 公开，并向 capability descriptor 贡献资源成员。

组装了 `ctx.capabilities` 时，该实例还会注册一个 effect-owned `mcp-server` descriptor，并为当前发现的每个公开工具、资源 URI 或 URI 模板提供一项不可修改定义的成员。命令参数、环境、header、凭据和任意 server metadata 保持私有。Profile 可以卸载整台 server，或保留显式成员 allowlist；刷新后的 generation 会把同一策略应用到后续发现的工具和资源，而不会断开 Host 共享 server 进程。Profile 自有 MCP 行仍可由 Profile 配方编译器实际选择。

本包还拥有 MCP 身份、可见性与刷新契约：`MCP_SERVER_NAME_PATTERN`/`isMcpServerName`（保留的服务器命名空间）、`McpResourceIdentity`/`isMcpResourceIdentity` 与 `mcpServerCapabilityId`/`mcpResourceMemberId`/`mcpResourceTemplateMemberId`（服务器、资源与模板的稳定 capability id）、`resolveMcpMemberVisibility`（收窄 Profile 应用的纯规则——未选中的服务器拒绝全部成员；显式成员 allowlist 只允许标记为可见的成员），以及 `classifyMcpRefresh`（重连和工具/资源同步是运行中 Session 已捕获 capability generation 内的 `'topology'` 刷新；只有 Profile 成员或选择编辑才是为后续组装产生新 generation 的 `'composition'` 变更）。可见性在 wire 层强制执行：读取不可见 URI 会在 dispatch 前拒绝，`resources/list` 与 `resources/templates/list` 均过滤为可见成员；URI 模板读取使用 SDK 匹配器。

## 用法

`cordis.yml` 中每个 MCP 服务器使用一个插件实例：

```yaml
- id: mcp-github
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: github
    transport: stdio
    command: npx
    args: ['-y', '@modelcontextprotocol/server-github']
    env:
      GITHUB_TOKEN: !!js process.env.GITHUB_TOKEN

- id: mcp-web
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: web
    transport: streamable-http
    url: http://localhost:3000/mcp
    headers:
      Authorization: !!js '`Bearer ${process.env.MCP_TOKEN}`'
```

模型会看到 `mcp__github__create_issue`、`mcp__web__search` 等工具，这与 Claude Code 和 Codex 使用的服务器限定形状相同。HMR（热模块替换）支持热替换：编辑配置项会触发断开 + 重新连接，无需重启进程；`serverName` 不变时会生成完全相同的工具名称。

## 共享连接

上面的直接 `cordis.yml` 配置行是独立模式：一个插件实例拥有自己的传输层，并在自己的 `ctx.tools` 上注册工具。本包还导出由 `dsh-mcp-user-config` 组合的宿主共享连接核心：

- `McpConnectionsRegistry`（服务名 `mcpConnections`，合并为 `ctx.mcpConnections`）为整个宿主上的每个已配置服务器维护一个监督器，以设置 id 为键。监督器只负责传输：连接、重连与工具清单同步；它从不自行注册工具。
- `McpOwnerPlugin` 将一个共享监督器作为子 fiber 挂载（配置 = 一条服务器行及其设置 `serverId`）。激活在首次连接尝试结束之前就返回——监督器在后台连接，慢的或不可达的服务器绝不会拖慢组合启动，机群内的连接并行建立而不是逐条串行。启动失败由所属机群遏制，与 `failOnStartupError` 无关——该开关只作用于独立模式的激活；该行的状态仍通过注册表暴露。
- `McpRegistrarPlugin` 按 `serverId` 附接到一条已在运行的共享连接上，并把工具清单投影到注册器自己的作用域 `ctx.tools` 层，公共命名、暴露与能力规则与独立模式完全一致。多个注册器——每个预设生成一个——可以共乘同一条连接；它们的成员选择彼此独立，而传输与发现只付出一次代价。
- `probeServer(config, options)` 是一次性配置测试：连接、读取服务器身份、在显式上限下（`timeoutMs` 整体预算、`maxPages`、`maxToolNames`、`signal`）分页列出工具名、在有界宽限内关闭。它不注册任何东西、不占用命名空间；失败以阶段分类的 `McpProbeResult`（`./types`）返回，并附独立结算的关闭结果，而不是抛出异常。`mcpManagement.probe` 以它服务设置页。
- `exposeScopedServer` 是两种模式共享的唯一暴露路径：服务器提示上下文、能力适配器与资源发布都派生自相同的描述符，因此注册器的模型可见表面与同一服务器的独立实例逐字节一致。

## OAuth

配置了 `oauth` 的 Streamable HTTP 条目通过 OAuth 2.1 认证，而非静态标头；其连接是被动的：绝不打开浏览器、注册客户端或重定向。它经由凭据 seam（`ctx.credentials`，以结构化方式读取）按引用 `mcp_oauth_<服务器键的十六进制>` 为每台服务器读取一条授权记录——共享 owner 使用其设置 id，独立行使用其 `serverName`。该记录是一份自包含、带版本的 JSON 文档，把 endpoint URL、授权服务器、客户端信息与 token 彼此绑定；任何 token 都绝不会出示给其他 endpoint 或其他授权服务器。

- 没有可用授权时，连接停在 `waiting-authorization` 而不重试。原因包括 `missing`、`expired`、`binding`（授权是为其他 endpoint、客户端 id 或 scope 签发的）、`rejected` 或 `scope`；工具与资源调用以 `McpLocalError` 失败，其 code 为 `MCP_AUTHORIZATION_REQUIRED`，消息为 `MCP OAuth requires authorization: <reason>`，而最后成功的工具清单保持列出。
- 访问 token 超过刷新期限后，会在下一次请求前刷新。刷新在整个进程内按授权引用单飞且串行，退出登录或新提交的授权会排在同一记录的刷新之后；确定性拒绝使连接进入 `waiting-authorization`，瞬时失败则仍走普通重连循环。
- 被 401 拒绝的请求会在一次强制刷新后重试一次：再次 401 记为 `rejected`，403 `insufficient_scope` 记为 `scope`。只有发往 endpoint 自身 origin 的请求携带 bearer 与配置的标头；OAuth 协议请求两者都不携带。
- 每个 OAuth 请求与重定向 URI 都必须是 HTTPS，或者是回环主机上的 HTTP；endpoint 为其他主机明文 HTTP 的 `oauth` 条目在配置解析时即被拒绝。
- 调用方提供凭据 seam 时，`probeServer(config, { oauth })` 附带已存储的授权，否则把缺失授权报告为连接失败；探测绝不发起授权。
- 显式授权提交后，连接的 `oauth.resume()` 让 supervisor 重新判定授权并再次连接；退出登录清除授权，并经等待钩子使已连接的一代下线。

显式授权本身——发现、动态客户端注册或配置的 `clientId`、PKCE 授权请求以及授权码交换——由 [`dsh-mcp-user-config`](../mcp-user-config/README.md) 拥有，并经由共享连接的 `oauth` 能力到达本包。

## 配置

| 字段 | 传输 | 必填 | 描述 |
|---|---|---|---|
| `transport` | 两者 | 是 | `"stdio"` 或 `"streamable-http"` |
| `serverName` | 两者 | 是 | 该服务器面向模型工具名称的 namespace；`[A-Za-z0-9_-]{1,32}`，在存活实例中唯一 |
| `reservationKey` | 两者 | 否 | 供 consumer 将同一公开 namespace 投影到不同 scoped registry 时使用的内部 owner key |
| `command` | stdio | 是 | 要 spawn 的可执行文件 |
| `args` | stdio | 否 | 传给命令的参数 |
| `env` | stdio | 否 | 合并到 stdio 服务器继承的环境之上的额外环境变量，即子进程 seam 的默认环境基底（父环境去掉 `DSH_*` 与代理名称，用户凭据按交互式 shell 的原样保留；见[未脱敏子进程环境 Agent Note](../../../.agents/notes/implemented/architecture/2026-12-15-unredacted-child-environments.md)） |
| `cwd` | stdio | 否 | 子进程工作目录 |
| `url` | http | 是 | MCP 服务器 URL |
| `headers` | http | 否 | 额外标头（例如认证 token）；不能与 `oauth` 同时配置 `Authorization` 标头 |
| `oauth` | http | 否 | OAuth 2.1 授权：`true` 选用全部默认值；对象可设置 `clientId`、`scope`、`requestTimeoutMs`（默认 10000）与 `authorizationTimeoutMs`（默认 600000） |
| `toolCallTimeoutMs` | 两者 | 否 | 每次 `callTool` 调用的超时（默认 60000） |
| `maxInstructionBytes` | 两者 | 否 | 服务器 instructions 的字节预算，含归属 header（默认 32768） |
| `failOnStartupError` | 两者 | 否 | 初始连接或工具同步失败时拒绝插件激活（默认 `false`） |
| `reconnect.enabled` | 两者 | 否 | 连接丢失后自动重新连接（默认 `true`） |
| `reconnect.initialDelayMs` | 两者 | 否 | 首次重连延迟（毫秒）；每次连续失败尝试翻倍（默认 500） |
| `reconnect.maxDelayMs` | 两者 | 否 | 退避上限（毫秒）；同时也是重置尝试预算所需的正常运行时长（默认 30000） |
| `reconnect.maxAttempts` | 两者 | 否 | 每次中断期间连续失败尝试次数上限，超出后彻底放弃（默认 10） |

## 工具命名

每个 MCP 工具都有两个名称：通过 `tools/call` 在协议上传送的原始 MCP 名称，以及公开名称 `mcp__<serverName>__<rawName>`，后者注册到 `ctx.tools`。公开名称会规范化为 DeepSeek 函数名称约定（64 个字符、`[A-Za-z0-9_-]`）；如果替换或截断改变名称，就会追加 `(serverName, rawName)` 的确定性 12 位十六进制 hash，确保不同工具绝不会折叠为同一个名称。名称是 `(serverName, rawName)` 的纯函数：连接顺序、重新同步和其他服务器永远不会重命名工具。

- 发布相同原始名称（例如 `search`）的两个服务器会在各自 namespace 下共存。
- 直接存活实例中的重复 `serverName` 会使后加载的插件实例失败。embedding consumer 若有意在不同 scoped registry 中呈现同一公开 namespace，可以提供不同的 `reservationKey`。
- 服务器在工具列表中两次列出同一工具名称时，该列表会作为无效工具列表被拒绝。
- 外部注册抢占该服务器 namespace 时，会回滚整个世代（绝不保留部分集合），并明确报错。

## 行为

- 连接时：插件激活会等待 `listTools()`，并在组合开始首个轮次前通过 `ctx.tools.register()` 以公开名称注册每个工具。初始连接、发现或注册失败始终会记录日志；`failOnStartupError` 为 true 时拒绝激活，否则插件仍会激活但不注册工具。
- 监听 `notifications/tools/list_changed` → 重新同步；获取阶段失败时保留上一世代的注册，注册冲突则会回滚本次尝试的世代，并且不保留该服务器的任何工具。
- 工具执行：`client.callTool({ name: rawName, arguments }, { signal })`，支持超时 + 中止；公开名称绝不会发给服务器。
- 服务器 instructions：连接与发现成功后，捕获服务器 initialize 返回的 instructions 字面文本，添加归属（`### MCP server: <serverName>`），再通过 server-context 注册为逐字的 `mcp:<serverName>` runtime-context 贡献（registrar 挂载预约连接时为 `mcp:<reservationKey>:<serverName>`，因此一个预约键服务多台服务器时每台各占一个上下文）。它随每个会话当前的 runtime-context 快照送达；会话中途到达或变化的 instructions 会在下一步发布，不触动系统提示词。超过 `maxInstructionBytes` 的载荷会像其他同步错误一样使本次尝试失败；重连彻底放弃时会清除该贡献。
- 资源发现：服务器声明 resources 能力时，连接在每次同步后排空分页的 `resources/list` 与 `resources/templates/list` 到排序缓存；两个列表原子发布，发现失败被抑制（记录日志、保留旧缓存）。缓存的 URI 与模板供 capability snapshot 和触发运行中拓扑刷新的变化检测使用。
- 分页防护：工具、资源与模板的每个 continuation-cursor 排空都会在下一次请求前拒绝 malformed cursor、重复 cursor 和超过 128 页的链路，而不是死循环；空 cursor 仍作为不透明值传递。
- 资源请求：`resources.request` 在存活连接上路由 `resources/list`、`resources/templates/list` 与 `resources/read`（connected 守卫、`toolCallTimeoutMs` 超时、支持中止）并返回原始 JSON 值；由 `mcp-resources` 的工具渲染。Profile 成员可见性在该表面强制执行（见上）。
- 规范成功值是 `{ content: JsonValue[], structuredContent? }`；完整的 JSON MCP 块会保留给编程调用方。受支持且已声明的 `outputSchema` 会验证 `structuredContent`；不受支持的 schema 词汇会回退为不受约束的 `JsonValue`。
- Native／模型渲染保留现有文本投影：文本块以换行连接，图片、音频、资源和不受支持的块会变成占位符。
- 断开／崩溃时：supervisor 以指数退避（`reconnect.initialDelayMs` 逐次翻倍，上限 `reconnect.maxDelayMs`）重启原始服务器配置，成功后重新执行发现——恢复的世代会替换前一个，因此工具既不会重复也不会泄漏。中断期间最后一个正常世代保持注册；针对它的调用在恢复前会失败。远程服务器不再接受该连接的 Streamable HTTP 会话时——POST 请求被以 HTTP 404，或提到会话／服务器未初始化的 HTTP 400 拒绝，例如服务器重启之后——supervisor 按同样方式重连。过期的连接在重连延迟内保持打开，因此每个请求都会收到自己的应答：被服务器拒绝的调用没有执行，会在新连接上重发一次；重连开始时仍未收到应答的调用失败一次且不会重发；之后的调用使用新会话。
- 重连按中断预算控制：连续失败达到 `reconnect.maxAttempts` 次后，该服务器的工具会被注销，重连停止，直到 HMR 重载或重启 Host。连接存活超过 `maxDelayMs` 会重置预算，因此偶尔崩溃的服务器可以无限恢复，而崩溃循环的服务器——即使短暂连接成功——仍会耗尽上限而非永远重启。
- 重连状态在日志中对用户可见：reconnecting（warn，含尝试次数和延迟）、recovered（info）、最终失败和 disabled-loss（error）。dispose（资源释放）会取消任何待执行的重连。设置 `reconnect.enabled: false` 时，连接丢失后工具保持注册但调用失败，直到重载——即手动恢复行为。

只有当一个公开名称能被无歧义地读回时才原样使用：任一部分含 `__`、原始名称不以字母或数字开头、含有契约会替换的字符、名称超过 64 个字符，或原始名称本身已以别名样式结尾，都会加上身份哈希，因此不同的 `(serverName, rawName)` 对永远不会共享同一个公开名称。每个已注册的定义都携带 `providerId`（`mcp:<服务器 id>`）与 `operationId`（原始名称）作为其稳定身份；来自已被替换或移除的那一代的定义会以过期失败，不会有任何调用到达传输层。

## 消费的服务

| 服务 | 用途 |
|---|---|
| `ctx.tools` | 注册／注销 MCP 工具 |
| `ctx.capabilities` | 可选地发布 server identity 并应用 Profile generation 选择 |
| `ctx.mcpResources` | 可选地发布该服务器的资源提供者（经 `dsh-mcp-resources`） |
| `ctx.systemPrompt` | 可选地注册归属后的服务器 instructions 上下文 |
| `ctx.credentials` | 可选地存储并读取 OAuth 授权记录（以结构化方式读取；无包依赖） |

## 模型体验

### 已发现的 MCP 工具

#### 模型看到的内容

初始发现成功后，每个已声明的 MCP 工具都会显示为名为 `mcp__<serverName>__<rawName>`（或其确定性规范化形式）的原生工具，并携带服务器提供的描述和输入 schema。成功的重新同步——包括自动重连后的同步——会替换整个世代；对插件执行 dispose（资源释放）或重连预算耗尽会移除该世代。

#### Token 影响

工具注册期间，每次请求都会承担数据相关的 schema 成本。重新同步会替换而非累积 schema，服务器限定名称也会为每个工具定义和调用增加 token。

#### KV Cache 影响

只要已发现工具集合及其 schema 不变，前缀就保持稳定。增加、移除、重命名或更改工具的重新同步会替换定义，并可能使从第一个变化的 schema token 起的复用失效；恢复了未变列表的重连会生成完全相同的定义，前缀保持稳定。

### 工具调用历史与结果

#### 模型看到的内容

公开工具名称和 JSON 参数会保留在 assistant 历史中。文本结果块会以换行连接为一个保留的 Native 文本结果；图片、音频、资源和不受支持的块在其中变为简短占位符。它们的完整 JSON 块及可选结构化内容保留在执行局部的规范值中；MCP `isError` 会通过注册表的错误路径拒绝调用。配置了 OAuth 的服务器等待授权期间，其调用以 `MCP OAuth requires authorization: <reason>` 失败。因 Streamable HTTP 会话过期而被服务器拒绝的调用没有执行：重连后它会重发一次，否则模型看到 `Error: MCP server session expired; this call was not run. A new call may succeed after the client reconnects. State the server kept for the expired session may be lost.`

#### Token 影响

参数和映射后的文本会保留到压缩（compaction）发生时。二进制与资源载荷会被丢弃，而不会加入上下文。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不会使现有 KV-cache 条目失效。

### 服务器 instructions 与资源成员

#### 模型看到的内容

已选中的服务器若发送 initialize instructions，会在会话的 runtime context（而非系统提示词）中贡献一个逐字的 `### MCP server: <serverName>` 块，花括号不做插值。具体资源 URI 与 URI 模板使用不同的 capability 成员 id，并遵循当前 Profile 世代捕获的 allowlist，包括继承的全局授权。模板读取使用 SDK 的 URI 模板匹配器。服务器与读取权限在网络请求前检查，资源和模板列表均会过滤；被排除服务器的名称与 instructions 不进入该 Agent 的 runtime context。

#### Token 影响

instructions 块受 `maxInstructionBytes`（默认 32 KiB）约束；重连退避期间保留最后成功的快照，释放或重试耗尽时移除。发现过程最多保留 1,024 个资源及模板标识和累计 1 MiB 的分页数据。每次分页最多 128 页，重复 cursor 在下一次请求前被拒绝；空 cursor 仍作为不透明值传递。完整解码资源结果上限为 1 MiB，共享工具渲染上限为 32 KiB，包含归属与截断提示。二进制载荷及协议 metadata 不进入模型文本。

#### KV Cache 影响

instructions 走 runtime-context 平面，因此无论它们如何变化，系统提示词都保持前缀稳定；文本未变时不发布新快照。恢复了相同 instructions 的重连会生成相同的上下文文本；Profile 成员编辑是为后续组装重写 descriptor 的 composition 变更。

## 已知限制与暂缓事项

- **不桥接 MCP Prompts**：工具与资源已桥接；服务器自定义 prompts（斜杠命令式）没有 harness 消费接口，暂缓实现。
- **无资源内容订阅**：`notifications/resources/list_changed` 会刷新 URI 与模板发现；不桥接 `resources/subscribe` 或单个资源内容通知。两个发现列表原子发布，失败时保留最后成功的列表。
- **SDK 负责解码**：结果大小限制在传输层解码 JSON 后执行，约束保留与渲染结果，不约束 SDK 的临时接收内存。协议协商与不支持版本的拒绝由 SDK 负责；仅提供资源的服务器无需 tools capability。
- **启动超时继承自 MCP SDK**：DSH 尚未公开连接／发现超时。每次 initialize 请求或分页 `tools/list` 请求都使用 SDK 默认的 60 秒，因此在初始同步完成期间，无响应的 server 或 cursor chain 可能同时延迟激活与 teardown。
- **重连在传输关闭或 Streamable HTTP 会话过期时触发**：崩溃的 stdio 子进程会触发重连；服务器因会话拒绝请求时（HTTP 404，或响应体提到会话或服务器未初始化的 HTTP 400）同样触发，并使用配置的重连预算。仅事件流 GET 被拒绝不改变任何状态：supervisor 发送一次 ping，只有 ping 也因会话被拒绝才开始重连。自身请求被服务器拒绝的工具调用没有执行，会在新连接上重发一次；它在新会话中执行，结果不带“服务器为旧会话保存的状态可能已丢失”的提示。重连被禁用、下一次连接尝试失败或耗时超过 `toolCallTimeoutMs`、该工具不再列出，或新会话同样被拒绝时，这次调用不会重发，而是以“模型看到的内容”一节引用的未执行消息失败。延迟结束时仍未收到应答的请求以 SDK 的连接关闭错误失败一次且不会重发，因此多个并行调用中一部分会重发，其余的失败一次。被拒绝的资源请求报告同样的未执行失败，不会重发。服务器以 HTTP 200 加 JSON-RPC 错误报告会话过期时无法识别。其他 HTTP 请求失败仍通过每次请求以及 SDK 传输自身的 SSE（Server-Sent Events）流恢复机制暴露，因此不可达的 HTTP 服务器会按调用重试，而非由 supervisor 重新 spawn。
- **Native 非文本渲染有损**：图片、音频与资源载荷在模型上下文中会变成占位符，即使执行局部的规范值保留了其 JSON 块。更丰富的 Native 多媒体投影暂缓实现。
- **不强制执行不受支持的 MCP 输出 schema**：已声明 schema 使用 harness 子集之外的词汇时，`structuredContent` 会回退到 `JsonValue`。
- **独立行没有进程内授权路径**：`cordis.yml` 中带 `oauth` 的行只使用已存储在其 `serverName` 下的授权；设置页仅授权机群条目。
- **授权绑定其 endpoint 与 OAuth 选项**：更改 `url`、`clientId` 或 `scope` 会使连接进入 `waiting-authorization`，原因为 `binding`，直到用户重新授权；退出登录会清除过期授权。
- **连接等待期间不会观察到授权记录的外部编辑**：不消费凭据变更事件，连接在下一次挂载或 `resume()` 时重新判定授权。
