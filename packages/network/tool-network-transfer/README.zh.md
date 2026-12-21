# @deepseek-ai/dsh-tool-network-transfer

[English](README.md) | 中文

运行在实例网络传输服务（[`@deepseek-ai/dsh-network-transfer`](../network-transfer/README.md)，`ctx.networkTransfer`）之上的面向模型的 `network_transfer` 工具：请求在本实例网络的两个实例之间传输一个文件，随后按 id 读取、取消、撤回或重新授权它。本工具只拥有面向模型的 schema 与渲染；每一份许可、固定、票据与分块都留在服务与根的提交器那里，无论本工具是否挂载，它们都拒绝本家没有依据的请求。模型从不见到、也从不指名协调者的票据：它以 id 指名一次传输，服务拿到的是它自己持有的那张票据。

## 工具

| 工具 | 契约 |
|---|---|
| `network_transfer` | 一次调用提交一个 `operation`。`request` 以协调者身份请求一次传输，协调者是同时位于两端之上最近的那台实例，端点自身也算（`sourceId`、`exportCollection`、`exportPath`、`destId`、`importCollection`、`name`）；两端都授权后调用才返回，字节随后在后台拷贝。`status` 读取一次传输的状态、目的已持有的字节数、拷贝等待的原因或它结束的原因。`cancel` 让任何一方结束一次活跃传输。`withdraw` 让协调者在准入被撤出之后结束一次传输。`reauthorize` 为等待在过期票据上的拷贝签发新票。除 `request` 之外的每个操作都接收 `request` 应答过的 `transferId`。 |

结果是一个扁平对象，指名传输、其状态（`authorized`、`copying`、`committed`、`cancelled`、`failed`）、两端以及对象的 id、大小与 SHA-256；操作应答记录时，它还指名两个集合与文件名和票据的到期时刻，`status` 另给出已接收的字节数。等待中的拷贝报告其暂停原因，未提交的传输报告其终态原因，各自附带服务的简短 detail。服务的拒绝是点名封闭网络原因及该 detail 的工具错误：例如本实例不是最近共同祖先时为 `DENIED`，本家并非其一方时为 `NOT_FOUND`，另一对象占用目的名时为 `DEST_EXISTS`，此处未登记网络时为 `AUTHORITY_UNAVAILABLE`。

## 配置

| 方面 | 行为 |
|---|---|
| `toolName` | 工具面向模型的名字（默认 `network_transfer`）；使用策略小节与每条失败都点名它。 |
| 注入 | 依赖 `tools` 与 `systemPrompt`。 |
| 传输服务 | 不注入：服务来自挂载 [`@deepseek-ai/dsh-network-transfer`](../network-transfer/README.md) 的应用。本工具经 `ctx.get` 读取它；没有它的组合应答一条点名缺失服务的工具错误，不改变任何东西。 |
| 预设 | 本包的预设行决定其 agent 能否调用该工具；服务保持在宿主平面。 |
| 提示词 | 以 121 的顺序把使用策略登记为提示词小节，把工具限制在用户明确指名的传输上。 |

## 验证

`tests/transfer-tool.spec.ts` 基于脚本化服务覆盖每个操作：提交的参数、缺失字段与缺失服务的错误、服务的拒绝、扁平值、渲染、呈现以及策略小节。`tests/loader-composition.spec.ts` 通过真实 Loader 启动插件，单独启动并挨着应用的传输行启动，断言模型可见的输出与该行的卸载。`tests/invariant.spec.ts` 登记本包的不变量伴生插件。

## 模型体验

### 在两个实例之间移动文件

#### 模型所见

一个 `network_transfer` 工具，其 `operation` 选择 `request`、`status`、`cancel`、`withdraw` 或 `reauthorize`；一次调用渲染一两句话，指名传输 id、两端、状态、已接收的字节数，以及拷贝等待或传输结束的原因。协调者的票据从不出现：模型以其 `request` 应答过的 `transferId` 指名一次传输，再次调用 `status` 读取进度。

#### Token 效果

工具描述与参数是工具目录中固定的一部分，使用策略是一段固定的提示词小节；每次调用把它的参数与一个简短的结果块加入 Session 日志。

#### KV Cache 效果

目录条目与策略小节是位于稳定位置的静态文本，因此保持已可复用的前缀；每次调用追加自己的那一行，不改写更早的任何 token。

## 已知局限与遗留工作

- **消费者可见的缺口** —— 工具不提供手动驱动拷贝的操作：目的在授权票据后自行开始拷贝，暂停的拷贝由服务自己的扫描续传，因此模型只能请求、读取、重新授权、取消与撤回。
- **消费者可见的缺口** —— 撤回会读取记录以取得服务持有的票据；若在该次读取与撤回之间票据被重新签发，撤回以 `INVALID_PROOF` 被拒，须重复该调用。
