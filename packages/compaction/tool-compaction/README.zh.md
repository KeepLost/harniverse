# @deepseek-ai/dsh-tool-compaction

[English](README.md) | 中文

`ctx.compaction` 的 model-facing Consumer。它注册 direct `context_compact` 工具，让模型能在继续新阶段前压缩一段安全的较早会话前缀。

base 与 standalone headless 组合会在选定的 compaction Provider 旁加载它。Web 将它移入 standard、Cordis 和 orchestrator Agent preset；`code` preset 会省略它，因为 PTC 只能通过 nested dispatch 访问原生工具。

## 约定

工具接受非空的 `reason`（除非 `outline` 为 true，否则必填），以及可选的 `from`/`to` 位置用于指名要压缩的跨度：在已结束回合的消息中从最老的保留消息起按 1 起算，两者须成对提供。都省略时维持策略选段。`outline: true` 不压缩任何内容：它按“每段从一条 user 角色消息开始”列出这些位置，并引用该消息的开头文字，使模型能选择自己看得见的跨度。Provider 从受保护的执行身份取得调用方 Agent,应用已路由模型的保留策略,保持工具调用／结果配对,并将取消转发给摘要流程。显式跨度必须止于当前轮之前;边界向外向内吸附以保持工具配对(结果会报告吸附的位置数),解析后的跨度经编程式 `compactRegion()` 事务以 `agent-request` 归属执行。结果文本报告压缩条目数、遮蔽 token 数与保留上下文的估算规模,供模型判断后续调用。Provider 从受保护的执行身份取得调用方 Agent，应用已路由模型的保留策略，保持工具调用／结果配对，并将取消转发给摘要流程。

缺少活动 Agent 的调用会在后端运行前失败。嵌套在另一工具内的调用同样失败，但在运行于工具方案上的会话中除外：此时参数会被校验，每次调用排入一个请求，答复说明该请求将在下一次模型请求之前运行；`agent/request` 监听器在该边界清空队列，并为每个请求注入一条持久报告，失败也包含在内。该工具为 exclusive，因此不会与可能改变同一 Session surface 的同级调用重叠。

## 组合

在该 Consumer 前挂载一个 compaction Provider：

```yaml
- name: '@deepseek-ai/dsh-compaction-lossless'
- name: '@deepseek-ai/dsh-tool-compaction'
```

## Model Experience

### `context_compact`

#### What the model sees

[生成的 schema](../../../docs/tool-catalog.md#context_compact)暴露 `reason`、可选的 `from`/`to` 和 `outline`。成功调用会报告被压缩的位置、被替换历史条目数及其估算 token 数，不会重复私有摘要。提纲调用会列出可压缩位置及其开头消息。历史过短时返回 `No compactable older history is available yet.`，且不会开启压缩事务。

#### Token effect

schema 增加固定 request token。调用会追加其理由和简短结果；后端成功执行时，会用一个摘要检查点替换更大的较早前缀，并保留近期尾部。

#### KV Cache effect

只要组合不变，工具发现就保持稳定。no-op 只追加普通调用／结果尾部。成功替换会使从第一个已遮蔽历史 token 起的复用失效，而该范围之前未改变的前缀仍可复用。

## Known Limitations and Deferred Work

- **direct 调用，以及来自程序的排队请求** — 在工具方案之外 nested 与 PTC sub-dispatch 会失败，在方案上则排队到下一个请求边界；`code` preset 会省略该 Consumer。
- **仅限已结束回合的整条消息**：模型选择提纲列出的位置，不能压缩当前回合内部，也不能把工具调用与其结果拆开，且不能提供摘要文本；摘要与默认选段由 Provider policy 负责。
- **需要已路由容量**：保留尾部策略需要最新持久 provider/model route 的 context metadata。
