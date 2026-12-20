# @deepseek-ai/dsh-tool-network-queue

[English](README.md) | 中文

位于[实例网络队列](../network-queue/README.md)服务（`ctx.networkQueue`）之上的面向模型的 `network_queue` 工具：登记一个本实例做 broker 的队列、关闭一个、以本实例身份发布一条消息、读取收件箱、确认本实例已处理的部分，以及审计队列日志的一段范围。本工具只拥有面向模型的 schema 与渲染；每一次许可、提交与拒绝都留在网络权威与队列服务那里，无论是否挂载本工具，它们都同样拒绝本实例没有依据的操作。

## 工具面

注册一个工具（名称可配置，默认 `network_queue`）与一段 order 为 120 的使用策略提示词小节——排在 `network_topology` 与 `network_relation` 两个工具之后——把它限制在用户明确点名的队列上。

| 操作 | 参数 | 应答 |
|---|---|---|
| `create` | `queueId`；可选 `deliverMs`、`basis` | 登记后的队列：`networkId`、`brokerId`、`queueId` |
| `close` | `networkId`、`brokerId`、`queueId`、`reason` | 该队列 |
| `publish` | `networkId`、`brokerId`、`queueId`、`messageId`、`body`；可选 `target`、`deliverUntil` | 该队列、`messageId`，以及消息提交所在的 `offset` |
| `readInbox` | 可选 `after`、`limit` | `inbox`：本实例收到的消息，每条带其队列、到达序号、状态与跳过原因 |
| `ack` | `networkId`、`brokerId`、`queueId`、`through` | 该队列与现在生效的游标 `through` |
| `audit` | `networkId`、`brokerId`、`queueId`、`fromOffset`、`toOffset`、`reason` | `entries`：日志的一页，以及 `audit`：本次读取的记录 |

每个操作都是对含义相同的服务方法的一次调用：`createQueue`、`closeQueue`、`publish`、`readInbox`、`ack` 与 `auditRead`。输出是每个操作一个扁平的 JSON 对象，以 `operation` 区分；渲染文本是一份紧凑摘要，收件箱消息或日志条目各占一行，其下是消息正文。某个操作需要而模型遗漏的字段，会在发出任何请求之前使调用失败并点名该字段。网络的拒绝以 `network_queue: <reason> — <detail>` 的形式报告，例如 `NOT_FOUND — unknown queue` 或 `DENIED — the queue is closed`。`readInbox` 返回到达序号大于 `after`（默认 `0`）的条目，至多 `limit` 条（默认 `50`，至多 `500`）；`audit` 读取一段包含端点、至多 64 个偏移的范围。服务的链路侧方法与投递循环（`*OverLink`、`deliver`、`flush`），以及它的订阅与拉取操作，都不暴露：那些由传输层与 owner 驱动。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `toolName` | `network_queue` | 工具面向模型的名称。 |

队列服务不是本包的一部分。应用在网络权威及其存储之旁挂载 [`@deepseek-ai/dsh-network-queue`](../network-queue/README.md)，本工具经 `ctx.get` 可选地读取该服务。没有挂载它的组合同样会注册本工具，而每次调用都以一条点名缺失服务的错误结果作答；没有任何东西越出工具注册表。未绑定网络的家应答网络自己的拒绝 `AUTHORITY_UNAVAILABLE`；根需要一条覆盖 `queue.*` 动作于自身的规则才能做 broker、发布、接收或审计，与服务 README 所述完全一致。

## 事件

无；本工具不注册自己的 Session 事件。每次调用都是会话日志中普通的一行工具记录。

## 验证

`tests/queue-tool.spec.ts` 在脚本化的队列服务上驱动每个操作：每个操作发出的调用、规范化值与渲染文本、缺失字段错误、没有该服务的组合、网络的拒绝与服务自身的缺陷、schema 级参数校验、位于其 order 的使用策略小节，以及 fiber 卸载。`tests/loader-composition.spec.ts` 通过真实 Loader 在真实的存储、权威与队列服务之旁启动本工具，以模型所见驱动一个队列走完其生命周期，从工具行取得工具名称，随其行卸载，并读取这次运行留下的持久记录。`tests/invariant.spec.ts` 注册本包的空 invariant 伴生插件。

## Model Experience

### 操作网络的队列

#### 模型看到的内容

一个 `network_queue` 工具，以 `operation` 选择它做什么：`create`、`close`、`publish`、`readInbox`、`ack` 或 `audit`，各自读取其描述点名的字段。结果是一份紧凑摘要：登记后的队列、消息提交所在的偏移、收件箱各消息及其发送者、状态与正文、确认游标，或日志的一段审计范围连同本次读取的记录。拒绝会点名网络的原因，如 `DENIED` 或 `NOT_FOUND`，并附根的简短细节。使用策略把该工具限制在用户明确问及的队列上。

#### Token 影响

工具描述及其十六个参数计入工具可见的每次请求的工具目录，使用策略是一段简短的系统提示词小节。每次调用以一行工具记录进入日志一次，其渲染文本携带它读到或审计到的消息正文，以服务的页大小为界（收件箱 `500` 条，日志 `64` 条）。

#### KV Cache 影响

只追加：调用的结果在尾部并入会话日志，此前的前缀均不改变。挂载本工具会改变下一次请求的工具目录与系统提示词，那一次会开启新的缓存前缀。

## Known Limitations and Deferred Work

- **消费者可见的缺口** — `subscribe`、`unsubscribe` 与 `pull` 不是本工具的操作：会话的订阅经服务或其 owner 完成，broker 无法推送到的实例经服务拉取。升级触发点：出现把落地消息交给会话、或排空 broker 无法抵达的队列的面向模型的需求。
- **消费者可见的缺口** — 渲染文本携带所读页面的全部正文；一页大消息以服务的信封大小与页大小为界，而非以工具为界。升级触发点：没有工具结果保留消费者的组合报告结果超限。
- **维护者约束** — 参数描述以字面量陈述服务的各项上限（收件箱 `500` 条、审计 `64` 个偏移、理由 `1024` 个字符）；服务的常量未被导入，那里变更一项上限，这里就要变更描述与 README。
