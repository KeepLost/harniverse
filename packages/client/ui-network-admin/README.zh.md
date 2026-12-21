# `@deepseek-ai/dsh-client-ui-network-admin`

[English](README.md) | 中文

实例网络的 Web 管理页面。它提供仪表盘的「实例网络」标签页，消费生成式 `network` Remote 契约中 owner 的 administer 能力动词 —— `overview`、`relation`、`audit` 与 `create`，每个都在 `harniverse.administer` 能力之后 —— 并由转发的 `network/decision`、`network/ack` 宿主事件实时刷新。

标签页展示权威状态（服务模式及其只读时的恢复原因、网络 id、根 id、控制源、已提交修订、离线租约期限、继任网络，以及宿主的修订记忆）、树中的每个节点及其关系、存活、边类型、父节点、宿主账户、其开启准入的裁决者与确认状态、已注册的端点、队列注册及其旁的队列与传输数字、入口日志缺口，以及同伴链接。Owner 可以撤回开启的准入、以 root 为依据重新准入已撤回的边、断开 joined 边、销毁根以外的存活节点 —— 每个操作都要 owner 填写原因并经过内联确认步 —— 还可以注册或释放端点。未加入任何网络的 home 只提供一个动作：在本 home 上创建网络，同样需要确认。

队列审计是一项独立的权限。选择一条注册并填写读取原因后，页面向保存该队列的代理索取审计正文，而代理会为本实例取用 `queue.audit` 许可；抵达该 Remote 的 administer 能力本身并不构成审计权限，因此未持有相应规则的 home 会被拒绝。

规则是委派面。Owner 通过指定一个存活节点作为持有者、勾选规则覆盖的闭环网络动作（至少一个）、设置规则的有效天数来签发一条规则，并可选择允许持有者在本规则之下签发自己的规则；表单以 `delegated` 模式签发，目标交由宿主默认（持有者的自身节点），并以 `root` 作为签发依据。表格列出网络持有的每条规则 —— 持有者、签发者、依据、效果、模式、动作、目标与有效期 —— Owner 可以通过填写原因并经过与节点行相同的内联确认步来撤销一条生效中的规则。

闭环的网络错误原因 —— 治理内核从 `INVALID_COMMAND` 到 `ENTRY_LOG_UNAVAILABLE` 的全集，以及更广的宿主准入与同伴词汇（`HOST_NOT_ENFORCED`、`FREE_INSTANCE_CONFLICT`、`HOST_STATE_CHANGED`、`PEER_LINK_CLOSED`、`PEER_LINK_OPEN`、`IDENTITY_MISMATCH`、`LOCAL_CREDENTIALS_LOCKED`）—— 以本地化文案呈现，并写明其重试类别所指的下一步：刷新、重新连接，或等待批准。带内拒绝会在括号中附上宿主的 detail；词汇之外的原因保留线上消息。

## 组合

- 贡献一个 `dashboard.center.tab` 条目（id `network`，排在消息队列标签页之后）。
- `inject`：`slots`、`locale`、`remote`、`remote.network`。

## Model Experience

无。该浏览器侧管理面只暴露经过认证的 operator 动作，不注册任何模型上下文、工具、事件或请求字段。

#### KV Cache effect

无直接影响。该标签页不改变模型请求前缀。

## Known Limitations and Deferred Work

- 重新准入时填写的原因会随请求发出，但该治理操作本身不包含原因，因此根的决策记录不会携带它。
- 签发表单始终以 `root` 作为依据，而只有 root home 持有它：在节点 home 上签发会被根拒绝，且尚不支持以节点持有的规则为依据签发。
- 审计面板只列出已注册的队列；根未持有其注册的队列无法被选中，尽管它的日志仍可在其代理处读取。
- 数字是每次刷新时的快照：标签页不做轮询，宿主未通过转发事件告知的变化要到下一次手动刷新才会显示。
