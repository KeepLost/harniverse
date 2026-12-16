# @deepseek-ai/dsh-tool-peer

中文 | [English](README.md)

面向模型的 `peer` 工具:在另一台 Harniverse 实例——已配对的实例,或本部署配置的 SSH 远程主机——上运行一条提示词并返回结算回复,或续聊既有的委派会话。它拥有面向模型的 schema、目标解析、预算与结果渲染;一切协议关注点——请求证明、Grant 传输、direct、SSH 或协调器会话拨号——都在 [`@deepseek-ai/dsh-peer-client`](../peer-client/README.md) 中,配对通道加固时模型所见不变。

## 工具面

注册一个工具(名称可配置,默认 `peer`)与一段使用策略提示词小节,把它限制在用户点名的已配对实例与远程主机上。参数:`target`(显示名、远程主机的配置名称或精确 instance id;id 优先于歧义名)、`prompt`(至多 32768 字符,与接受方主机的上限一致)、可选 `session`(要续聊的委派会话 id)、可选 `timeoutMs`(结算预算,默认值与上限都是 120000,钳制在 1000–120000;传输层多等 5 秒,预算到期仍在运行的回合因此能返回 `running`)、可选 `attachFiles`(随提示词投递的可读本地文件的绝对路径,至多四个;更长的列表会使调用失败)、可选 `fetchFiles`(回合结束后从配对实例工作区复制回来的相对路径)。

一次调用从配置 home 下的 `peer-targets.json` 解析目标。由 remote-hosts 协调器会话承载的已记录配对,以及没有命中配对却命中某台已配置远程主机的选择器,都经由 [`@deepseek-ai/dsh-remote-peers`](../remote-peers/README.md):主机被按需连接,配对在调用前得到确认,因此模型可以在任何配对存在之前就以名称寻址一台已配置的主机。未命中时两个目录都会被点名。随后调用签出时间窗请求证明,并经 `peer/delegate`(新会话)或 `peer/followup`(续聊)投递提示词。结构化输出携带 `sessionId`、`state` 与结算的 `reply`;渲染文本总是点名 session id,模型可据此续聊。超过预算仍在运行的回合返回 `state: 'running'` 与续查引导,而不是阻塞轮次。结束原因不是 `completed` 的结算回合,以及每一个封闭 peer 原因(`SESSION_NOT_FOUND`、`TRANSPORT_FAILED`……)都转为点名原因的工具错误。超限回复在配置上限(默认 50000 字符)处截断并附提示。`attachFiles` 把每个可读的本地文件经分块上传通路暂存,并在投递的消息中引用;目标自己的附件上限与面上的 `artifacts` 授权生效。`fetchFiles` 在回合之后运行:每个路径经有界下载 Remote 读回,落到本 home 的 `peer-downloads/<目标-instance-id>/` 下,渲染回复列出本地副本;失败的 fetch 转为点名 peer 原因的工具错误。

## 配置

工具行之外无配置:`toolName`、`dshHome`、`defaultTimeoutMs`、`maxResultChars` 都是 Loader 校验的普通插件 `Config` 条目。已配对目标的可达性就是配对边界本身——工具只拨号 home 属主配对的目标——远程主机的可达性则是属主在“远程主机”界面配置的那一台;接受实例的 surface 字段仍在彼端约束每个 peer 能做什么。可选的 `remotePeers` 服务经 `ctx.get` 读取;没有它的组合只能寻址已记录的配对。

## 事件

无;本工具不注册自己的 Session 事件。委派回合存于接受实例的会话库,带 `origin: 'peer'`。

## 验证

`tests/peer-tool.spec.ts` 覆盖目标解析矩阵(id 优先、歧义与未知名称、非活跃记录)、预算两端钳制、running/settled/error 渲染、截断、schema 级参数校验与 fiber 卸载。`tests/loader-composition.spec.ts` 通过真实 Loader 启动插件、对脚本化配对目标断言模型可见的结果文本。组装级行为由 [acp-agent 示例](../../../examples/acp-agent/README.md)的 ACP 快照场景钉定,其组合包含本工具。

## 模型体验

### 委派到已配对实例

#### 模型所见

一个带 `target`、`prompt`、可选 `session`/`timeoutMs` 与可选 `attachFiles`/`fetchFiles` 数组参数的 `peer` 工具;结果点名委派 `sessionId`,并逐字携带 peer 实例的回复文本(超上限截断)。用户点名的远程主机在首次调用前被连接并配对;运行时需要部署时,这可能耗时数分钟。超出预算仍在运行的回合返回 `running` 与续查引导;当部署组合了 [`@deepseek-ai/dsh-peer-outbox`](../peer-outbox/README.md) 时,该轮次同时进入台账,结算回复稍后以一条排队 user 消息送达调用会话,模型可以继续干活、等它落地再处理。

#### Token 效果

工具描述与参数计入发起方工具目录;每次调用的提示词与回复以一次工具调用进入本地日志各一份。提示词本身投递到——并计入——接受实例上的委派会话,不重复进入任何本地会话。

#### KV Cache 效果

`peer` 调用不会在接受实例上扩展或唤起本地缓存前缀:委派会话在那里持有自己的前缀。在发起方,这次工具调用是本地会话中普通的一行工具记录。

## 已知局限与遗留工作

- 组合中没有 outbox 服务时,结算保持在预算内同步,运行中的回合返回手动续查引导;台账从不排队提示词,结算期不可达的目标在同刻复探一次后即终态失败。
- 父步骤中止不会取消进行中的 peer 调用;单次调用传输超时约束等待时长,活跃通道的取消随会话化通道一起推迟。
- **已记录的远程主机配对需要 Web 应用的协调器**——传输层只拨号已附着的协调器会话,从不主动连接,因此 headless CLI 与 `dsh peer run` 对这类目标以 `TRANSPORT_FAILED` 失败;请先经 Web 应用连接该主机。
