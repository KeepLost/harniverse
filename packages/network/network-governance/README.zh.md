# @deepseek-ai/dsh-network-governance

[English](README.md) | 中文

实例网络（instance network）的权威模型，以纯库形式提供：带签名的命令信封、拓扑记录、规则求值，以及每棵受管树都要应用的状态转移。它不挂载插件、不声明 Config、不持有存储；持久化并对外暴露这些函数的根提交器和节点投影都构建在它之上。类型声明见[网络子系统](../../../docs/subsystems/network.md)，设计理由见[实例网络 Agent Note](../../../.agents/notes/implemented/architecture/2026-12-16-instance-network-authority-and-gating.md)。

## 状态与命令

一个 `NetworkState` 就是一棵树：它的 `Network`、`NetworkNode`、`ParentEdge`、`Admission` 与 `NetworkRule` 列表，以及仅追加的 `NetworkDecision` 历史。`createNetwork(seed)` 返回只含存活根节点的状态；版本号等于已提交决定的个数，因此第一条命令应写 `0`。没有任何事实被保存两次：祖先、子树、一条边的开放准入以及准入路径，都在每次调用时由[网络子系统](../../../docs/subsystems/network.md#derived-views)的函数推导得出。

每次变更都是一条 `NetworkCommand`，即 `{ v, networkId, opId, expectedRevision, actorId, audience, operation }`，连同行动者的分离签名一起放在 `NetworkEnvelope` 里提交。`applyNetworkCommand(state, envelope, now)` 处理一次提交：

1. 它从不可信 JSON 重建命令；未知字段、枚举、版本或畸形取值一律 `INVALID_COMMAND`，指向另一个网络的命令同样如此。
2. 它核对行动者是已登记的存活节点、受众是本网络，并且签名覆盖 `commandMessage(command)`；任何不符都是 `INVALID_PROOF`。
3. 它先检查操作号，再检查版本。操作号按行动者限定作用域：同样的字节重复提交返回原回执并带 `replayed: true`，同一操作号配不同内容是 `OP_ID_CONFLICT`，基于旧版本写出的命令是 `STALE_REVISION`，并携带 `observedRevision` 与 `retry: 'refresh'`。
4. 它应用该操作并追加一条 `NetworkDecision`，或者拒绝且不改动状态。

每个拒绝都是一个 `NetworkRejection`：封闭的 `NetworkErrorReason`、不含机密的 `detail`、命令解析成功后的 `opId`，以及 `never`、`refresh` 或 `afterApproval` 三者之一的 `retry` 类别。

`initiation` 是签名命令的一部分，也是提交它的决定的一部分。`session` 入口记运行所在的会话及其日志位置；`caller` 入口可以带一个 `CallerEntry`，即入口边界认证的 principal 及其认证方式，例如 `{ principal: 'uid:1000', auth: 'home-lease' }`。解析器把二者都当作有界的可见 ASCII 名称，而 `session` 入口上的 `caller` 以 `INVALID_COMMAND` 拒绝。在签名前记录每个本地入口的提交器，在其入口记录容纳不下时以 `ENTRY_LOG_UNAVAILABLE` 拒绝，因此绝不为未记录的本地操作签名任何内容。登记计划以可选的 `record` 钩子携带这一记录：`enrollBirth`、`enrollJoin` 与 `enrollMerge` 在签名任何内容之前，把派生出的操作连同计划的操作号交给它；它的拒绝会在任何占位被持有之前结束序列。

## 签名

`signMessage(privateKeyPem, message)` 用实例的 P-256 密钥签名，输出 base64url 的 IEEE-P1363 ECDSA/SHA-256，与 [dsh-peer-protocol](../../peer/peer-protocol/README.md) 为配对钉住的密钥相同；验签复用该包的 `verifyPeerSignature`。命令消息是 `harniverse-network-command/1:` 域标签加上 `commandDigest(command)`，即命令规范 JSON 的 base64url SHA-256。

批准与 join 的同意是针对 `approvalMessage(networkId, operation, role, expiresAt)` 的 `ApprovalProof`：`harniverse-network-approval/1:` 域标签、网络与操作提案字段的摘要、角色以及截止时刻。摘要从不覆盖随提案一并携带的证明，因此一份批准只绑定一个确切请求：换一台主机、换一条出生条款或换一个受众都会验签失败，而这份批准对它自己的请求依然可用。一旦 `now >= expiresAt`，证明即失效。

## 操作

| 操作 | 效果 | 主要拒绝原因 |
|---|---|---|
| `child.create` | 在签名的父节点下登记一个新身份，建立 born 边和一条开放准入。 | `EXISTING_IDENTITY`、`DENIED`、`APPROVAL_REQUIRED`、`QUOTA_EXCEEDED` |
| `child.join` | 在父节点下登记或重新挂接一个身份；未签名的另一端给出同意。 | `PARENT_CONFLICT`、`CYCLE`、`HAS_SUBTREE`、`INVALID_PROOF` |
| `admission.readmit` | 在上游路径开放的 attached 边上开启一条新准入。 | `DENIED`、`NOT_FOUND`、`INVALID_COMMAND` |
| `admission.withdraw` | 关闭一条开放准入；边和每一条记录都保留。 | `NOT_DECIDER`、`ADMISSION_CLOSED` |
| `admission.changeMode` | 签发约束某一范围内未来准入的规则，并把列明的准入移交给行动者。 | `SCOPE_VIOLATION`、`ADMISSION_CLOSED`、`NOT_FOUND` |
| `rule.delegate` | 在签发者的子树内、在其依据规则的范围、期限和限额之内签发一条规则。 | `DENIED`、`SCOPE_VIOLATION`、`EXPIRED` |
| `rule.revoke` | 把签发者的规则标记为已撤销；依赖它的规则随之失效。 | `NOT_DECIDER`、`NOT_FOUND` |
| `edge.detach` | 任一端请求时结束一条 joined 边，并关闭其准入。 | `BIRTH_IMMUTABLE`、`DENIED` |
| `node.destroy` | 把一个身份变成墓碑，并逐条应用子边的出生约定：`cascade` 继续销毁，`survive` 与 `detach` 让子节点存活。 | `DENIED`、`ALREADY_DESTROYED`、`NOT_FOUND` |

谁可以做什么由记录决定，从不取决于调用方的声称。出生的行动者必须是父节点；非根的行动者必须依据一条它持有的、与该动作和某个类型化目标相匹配的 allow 规则；撤出由准入当前的 `deciderId` 签名；对一条准入的转制由它的决定者或其祖先签名。

## 准入决定

`authorize(state, request)` 针对一个动作和一组目标，求值某个行动者持有的有效规则并给出判定：deny 规则命中或行动者的准入路径已关闭时为 `deny`；`individual` 的 allow 命中时为 `individual`，此时判定列出该请求需要的每一位签发者的批准，离根最近者在前；只有 `delegated` 的 allow 命中时为 `delegated`；什么都没命中时为 `none`。一条规则有效，当且仅当它未被撤销、未过期、签发者的准入路径开放，且它依据的规则同样有效。

在 `individual` 命中下开启的准入，把离根最近的签发者记为 `deciderId`，把全部签发者记入 `approvers`；每位必须恰好签名一次，无人需要的批准是 `INVALID_PROOF`。`targetCovers` 判定范围成员关系：subtree 目标覆盖其内的每个节点，node 或 host 目标只覆盖自身；`scopeWithin` 把它用于转授，因此被转授的规则只能收窄。

## 验证

在仓库根目录执行：

```sh
node_modules/.bin/vitest run packages/network/network-governance
node_modules/.bin/tsc -p packages/network/network-governance/tsconfig.json --noEmit --incremental false --composite false
node_modules/.bin/oxlint --config .oxlintrc.json packages/network/network-governance
```

## Model Experience

无：该库不注册任何工具、提示或 Session 事件；网络工具与 Remote 属于构建于其上的包。

#### KV Cache effect

无；该包不组装任何模型输入。

## Known Limitations and Deferred Work(已知限制与后续工作)

- **消费方可见的缺口** —— 状态把每条决定留在内存里，不写任何东西；持久化日志并从丢失写入中恢复的根提交器是另一个包。
- **消费方可见的缺口** —— 宿主预留、peer 链接、子树合并与离线租约尚未建模；它们各自随能够验证它的组件一起落地。
- **维护者约束** —— 规范 JSON 只接受字符串、布尔值、null 和安全整数；需要其他数字或子集之外嵌套值的字段，会改变每一个签名的摘要。
