# @deepseek-ai/dsh-tool-network

中文 | [English](README.md)

面向模型的网络工具。`network_topology` 读取本 home 的网络向它展示的实例树——谁站在谁之下、哪些关系已被撤回、哪些业务地址与队列已注册。`network_relation` 以本实例的身份提交一条明确的关系操作,并报告根的提交者所作的决定。工具只拥有面向模型的 schema 与渲染:每一个决定都留在根的提交者 [`@deepseek-ai/dsh-network-authority`](../network-authority/README.md) 那里,无论是否挂载工具,它都拒绝调用方没有依据的操作。操作及其词汇属于 [`@deepseek-ai/dsh-network-governance`](../network-governance/README.md)。

## 工具面

| 工具 | 命名配置 | 参数 | 行为 |
|---|---|---|---|
| `network_topology` | `topologyToolName` | 可选 `nodeId` | 读取本 home 的投影在其修订版本上持有的树:整棵树,或给出 `nodeId` 时该节点及其下附着的一切。只读,不改变任何东西。 |
| `network_relation` | `relationToolName` | `operation` 及该操作读取的字段 | 以本 home 的身份经 `networkAuthority.command` 提交一条关系操作,并如实报告根的回执或拒绝。 |

一次拓扑读取自根起按深度优先列出节点,每层缩进两个空格,并标出根。每行点名节点、它的存亡状态、它的关系——开放准入之下则不显示,准入已关闭的关系显示 `relation withdrawn`,根、已脱离的节点或已销毁的节点显示 `no relation`——以及该节点注册的在用业务地址;已释放的地址不列出。头部点名网络、其修订版本,以及本 home 是否为其根。随后是已注册的队列及其 broker,已关闭的标注 `closed`,没有队列时显示 `No queue is registered.`。大于 `maxTopologyNodes` 的树会被截断,并附 `Listed <n> of <total> nodes; pass nodeId to read one subtree.` 脱离后再次加入的节点按当下成立的关系读取,而不按它留作出处的已结束关系读取。

`network_relation` 接受一个 `operation`:`admission.withdraw`(`admissionId`、`reason`)、`admission.changeMode`(`rule`、`basis`、`reason`、可选 `existing`)、`admission.readmit`(`edgeId`、`basis`)、`edge.detach`(`edgeId`、`reason`)、`node.destroy`(`nodeId`、`reason`)、`endpoint.register`(`endpointId`、可选 `instanceId`)或 `endpoint.release`(`endpointId`、`reason`)。工具只校验模型可能因遗漏而弄错的东西:某操作需要的字段缺失或为空时,调用以点名该字段的方式失败,且不提交任何东西。`admission.readmit` 铸造一个全新的准入 id,且不携带任何批准;`admission.changeMode` 签发一条 `allow` 规则,并把列出的开放准入接管为其决定方。结构化结果是 `{ committed, operation, opId, revision, affectedIds }`,或拒绝 `{ committed: false, operation, reason, detail, retry }`。拒绝是一次成功的调用,报告的是根的回答。权威自己抛出的拒绝转为点名原因的工具错误,其他任何失败原样向上传播。

每个工具还注册一段名为 `tool:<name>` 的使用策略提示词小节——拓扑工具为 118 序,关系工具为 119 序——把关系工具限制在用户明确提出的要求之内,并要求模型如实报告拒绝而不是绕开它。

## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `topologyToolName` | `network_topology` | 拓扑工具面向模型的名称;其策略小节以此命名并以此措辞。 |
| `relationToolName` | `network_relation` | 关系工具面向模型的名称;其策略小节以此命名并以此措辞。 |
| `maxTopologyNodes` | `200` | 一次拓扑读取最多列出的节点数;更大的树会被截断并附提示。至少为 1。 |

这些都是 Loader 校验的普通插件 `Config` 条目。重命名工具只是为了在某个组合中腾出名称;没有别处读取这个名称。

## 权威从何而来

工具经 `ctx.get` 读取可选的 `networkAuthority` 服务,自己不提供任何服务。预设不挂载权威:由应用来叠加——被主机准入服务判定为 `managed` 的启动,会在其他每一层之上组合 `network-authority` 行([`@deepseek-ai/dsh-app-boot`](../../../packages/boot/app-boot/README.md))。没有组合权威,或 home 未绑定任何网络时,两个工具都回答 `Error: <tool>: this instance is bound to no network` 且不提交任何东西;读取一个网络从未注册的节点会以点名该节点的方式失败。组合本身保持完整。

## 在预设中的用法

`standard`、`code` 与 `orchestrator` agent 预设以一个 `tool-network` 行挂载本插件,使用默认名称与节点上限,因此由它们之一组合出的 agent 同时带有两个工具与两段策略小节。要去掉它们,复制该预设并在副本中禁用这一行。

## 事件

无;本工具不注册自己的 Session 事件。已提交的操作是权威的决定,记录在权威记账之处。

## 验证

`tests/network-tool.spec.ts` 对脚本化权威驱动两个工具:多层树、聚焦子树、节点上限及其默认值、队列、作为根或节点的读取方、再次加入的节点、每一条关系操作的精确提交与每一个缺失字段错误、拒绝与提交的渲染、抛出拒绝的映射,以及策略小节及其顺序。`tests/loader-composition.spec.ts` 通过真实 Loader 启动插件:两个工具与小节均已注册,未组合权威时给出错误结果而不是崩溃,行配置生效,并随其行卸载。挂载它的预设,其组装级行为由 `apps/cli` 的 agent 预设组合测试钉定。

## 模型体验

### 读取与变更网络关系

#### 模型所见

两个工具。`network_topology` 接受可选的 `nodeId`,返回带头部的缩进树,头部为 `Network <id> at revision <n>; this instance is <node> (its root).` 或 `(a node)`。`network_relation` 接受 `operation` 及该操作的字段,返回 `Committed <operation> as revision <n> (operation <opId>); affected: <ids>.` 或 `The root refused <operation>: <REASON> — <detail>.`,仅当根给出的建议不是 `never` 时再附 `Retry advice: <retry>.`。

#### Token 效果

对目录而言是固定的:两段描述及其参数各进入工具目录一次,两段策略小节各向系统提示词加入一小段。每次调用,一次读取的成本是每个列出节点一行,以 `maxTopologyNodes` 为上限;一次关系结果是一句话。

#### KV Cache 效果

前缀稳定:目录条目与策略小节对一个组合是静态的,因此挂载工具只改变一次缓存前缀,而不在每轮改变。结果是追加到对话中的普通工具行;不驱逐任何东西。

### 系统提示词中的使用策略

#### 模型所见

默认名称下:

##### 拓扑工具策略

```markdown
Use the network_topology tool when the user asks who is in this instance's network, how the instances stand under one another, or which business addresses are registered. It reads the tree only.
```

##### 关系工具策略

```markdown
Use the network_relation tool ONLY when the user explicitly asks to change a relation in this instance's network: withdraw or readmit an admission, change who decides admissions, detach a relation, destroy a node, or register or release a business address. Name the node, admission, relation, or address the user named, and report a refusal as it stands instead of working around it.
```

#### Token 效果

固定且简短:即上面两段,以本组合配置的工具名称措辞。

#### KV Cache 效果

稳定:这些小节在会话的每一轮读起来都一样。

## 已知局限与遗留工作

- **模型无法给出批准**——`individual` 规则下的 `admission.readmit` 需要本工具无法取得的批准,根以 `APPROVAL_REQUIRED` 拒绝;`admission.changeMode` 只签发 `allow` 规则。
- **一次读取只是某个 home 的投影**——节点读取整棵树时,列出的是它的祖先路径与它自己的子树,即其读取域向它展示的范围,不会更多。`nodeId` 读取只列出该节点之下附着的东西,因此在其之下已结束的关系不会出现在那次读取中,而整树读取仍会显示它。
- **已脱离的节点在列表中保留原来的位置**——关系已结束的节点列在其原父节点之下并标 `no relation`,其 `parentId` 点名的是那个原父节点,而不是 `null`。
