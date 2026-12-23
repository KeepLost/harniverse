# compaction/ — 压缩能力家族

[English](README.md) | 中文

一个压缩（compaction）能力家族（参见[能力 seam](../../.agents/notes/implemented/architecture/2026-06-13-capability-seams.md)）：Service Definition、两个互斥摘要 provider、主动与回溯模型 Consumer、无模型工具结果修剪配套工具、用户命令 Consumer，以及压缩后告知 Consumer。这些全是**产品**包。

| 包 | 职责 | ctx key |
|---|---|---|
| [`compaction/`](compaction/README.md) | 压缩 seam 与事件词汇 | `ctx.compaction` |
| [`compaction-basic/`](compaction-basic/README.md) | token 压力与摘要后端 | 注册 `ctx.compaction` |
| [`compaction-settings/`](compaction-settings/README.md) | 根层持有的全局压力阈值设置 | 注册 `compaction` Settings 命名空间 |
| [`compaction-lossless/`](compaction-lossless/README.md) | 自动后端与已提交 summary DAG projection | 注册 `ctx.compaction`、`ctx.compactionHistory` |
| [`tool-compaction/`](tool-compaction/README.md) | 模型 direct 请求的保留尾部压缩 | 注册到 `ctx.tools` |
| [`tool-compaction-history/`](tool-compaction-history/README.md) | 面向模型的当前 Session summary 搜索与展开 | 注册到 `ctx.tools` |
| [`compaction-tool-result-pruner/`](compaction-tool-result-pruner/README.md) | 可选的无模型工具结果修剪 | `ctx.toolResultPruner` |
| [`command-compact/`](command-compact/README.md) | 用户压缩命令 | 注册到 `ctx.commands` |
| [`compaction-notice/`](compaction-notice/README.md) | 每次已提交压缩后面向模型的告知 | 消费 `compaction/end` |

组合会选择一个后端，并通过该 seam 加载可选修剪器、告知、主动、回溯与用户 Consumer；token 测量仍是独立的 LLM（大语言模型）家族服务。[压缩能力 seam Agent Note](../../.agents/notes/implemented/feature/2026-06-18-compaction-capability-seam.md)负责说明依赖关系，[模型请求压缩 Agent Note](../../.agents/notes/implemented/feature/2026-08-21-model-requested-context-compaction.md)负责说明主动触发，[summary DAG Agent Note](../../.agents/notes/implemented/feature/2026-08-18-summary-dag-compaction-history.md)负责说明回溯设计。

子系统参考——`compaction/*` 事件、`CompactionResult`、服务、修剪结果——见 [docs/subsystems/compaction.md](../../docs/subsystems/compaction.md)；seam 有意依赖 `dsh-session`/`dsh-llm` 的决定记录在[压缩能力 seam Agent Note](../../.agents/notes/implemented/feature/2026-06-18-compaction-capability-seam.md)。
