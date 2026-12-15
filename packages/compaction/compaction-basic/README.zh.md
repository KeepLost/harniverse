# @deepseek-ai/dsh-compaction-basic

[English](README.md) | 中文

**基础压缩（compaction）后端**：`BasicCompactionEngine` 实现 `@deepseek-ai/dsh-compaction` Service Definition，使用可复用的 `ctx.tokenMeter` 压力、token 预算保留与摘要。摘要是直接的一次性 `ctx.llm.stream()` 调用，它会回放会话前缀以复用提供方的 KV Cache（可在 `llm/stream` 处拦截），并通过临时进度事件把 reasoning 和摘要文本增量发送给已授权的 Web UI；中间内容不会写入 Session 日志。

本包承担压缩能力的 Service Provider 角色；其约定见 [Service Definition 包](../compaction/README.md)，设计见 [能力 seam Agent Note](../../../.agents/notes/implemented/feature/2026-06-18-compaction-capability-seam.md)。

摘要使用当前会话消息投影，包括持久化的图片卸载占位文本。通用 `llm/project-request` 边界在容量估算和请求发出前结算到龄图片；热缓存复用不得推迟到期。投影发生变化时，该前缀先前的提供方用量锚点失效。摘要过程中的提供方压力使用与普通对话相同的请求回调结算其他图片出现。

## 拥有的职责

该后端拥有压缩策略：

- **测量**：单例 `ctx.tokenMeter` 会在同一个已消费日志 revision 上，计量最新一份规范化已记录 envelope 与当前表层的 token 用量。因此，步骤边界的压力计量会包含实际系统提示词、工具、路由、assistant 完成、工具结果、缓冲上下文与 steering（中途引导）。
- **路由策略**：主动压力与 agent-request 压缩从拥有最新持久提供方／模型路由的适配器解析容量，再将默认策略与可选的精确目标覆盖缩放为具体 token 预算。模型发现仍仅供参考，不参与此处的策略解析。
- **不依赖模型的剪枝**：随附组合会禁用可选的 [`ctx.toolResultPruner`](../compaction-tool-result-pruner/README.md) 服务，因此 compaction-basic 通常直接摘要，不会先改写工具结果。显式选择启用后，该服务会在压力或规范溢出符合条件之后、选择范围之前改写超大工具结果。Compact-basic 随后通过 `ctx.tokenMeter` 重新测量；如果压力已回到安全范围，就跳过摘要，否则对已剪枝的表层进行摘要。低于压力的步骤检查与 agent request 绝不剪枝。之后禁用该服务只会停止新的剪枝；已经追加到会话日志的替换事件及其持久表层效果不会撤销。
- **保留**：压缩最旧的完整表层单元，同时保留近期尾部，并通过 [`dsh-compaction` 边界 helper](../compaction/README.md#tool-pairing-boundaries) 将切分点调整到工具调用／结果配对平衡的位置。轮次边界不会保护失控轮次内的旧步骤。尚未闭合且不可分的尾部会在闭合前拒绝压缩。当闭合的超大工具单元以文本型结果为可移除主体时，可选 pruner 可以修复它；不可分的非工具单元与不可剪枝的工具剩余部分不在范围内。
- **收敛**：压力最多按 `compactionRetries` 重试头部检查点压缩；agent request 最多执行一次保留尾部替换。所有触发都拒绝不能缩小源内容的摘要；如果压力重试仍无法回到阈值以下，则抛出异常。
- **摘要**：直接 `llm/stream` 调用使用已配置的提供方／模型对与上限，回退到产生最新 assistant 消息的模型，再回退到会话持久的 model-policy 目标，然后是最新已记录请求目标，最后回退到 agent（智能体）目标，而不运行仅用于 agent loop 的 `agent/request` 扩展点。生效输出上限取压缩策略、匹配的对话上限、适配器在可用时解析出的模型输出能力与请求默认值，以及回放输入加最多 4,096 token 安全余量后剩余上下文空间中的最小值。摘要沿用对话模型时，会从最近一次匹配的 Provider usage 中减去未选尾部的启发式价格，把结果投影到所选前缀，再与直接估算取较大者；不同摘要模型不能复用这份与 tokenizer 相关的锚点。该调用会逐字回放会话自身的系统提示词、工具与已遮蔽区域消息（包括图片引用），并将压缩指令作为最后一条 user 消息追加，从而复用提供方的热前缀 cache，而非使它失效。所选适配器必须解析或明确拒绝这些图片。它将 `GenerateOptions.purpose` 设为 `compaction`，适配器可将其作为请求归因转发（DeepSeek 适配器发送 `x-deepseek-harness-compact: 1`），但不会触碰模型可见的请求体。reasoning 和摘要文本会在运行中通过临时进度事件增量发送给已授权的 Web UI，最终检查点仍只保留安全文本摘要。 应答模型来自 `compactionAnsweredRoute`——引擎向 `ctx.sessionProjections` 注册的 host-only 会话投影；挂载本引擎的组合须同时挂载该注册表。
- **框定**：替换 user 消息使用 `<compacted-summary>` 标签标记已建立的检查点上下文。原始摘要保留在 `compaction/summary` 事件上，后续自动周期会合并之前的检查点。
- **生命周期**：所有入口点共享一个先记录标记的区域事务。它会验证范围与活动锁，同步追加 `compaction/start`，准备并等待摘要，重新验证，再追加 `compaction/summary` 和替换，最后恰好进行一次闭合尝试。压力检查既发生在派生 step 之前，也发生在当前输入追加后；后者可以在发起请求前压缩，并从已提交的替换重新构建请求历史。request listener 会把 `maxTokens` 限制在模型剩余容量内；规范提供方溢出经由 `agent/request-error` 进入，先将显式输出上限减半并重试，之后才以强制压缩兜底。`compactNow()` 会等待正在运行的 agent 收敛，再预留空闲接纳，使用 `turn: null`，允许所选 span 之外追加仅追加上下文，flush 每次已闭合尝试，并在 `finally` 中释放接纳预留。
- **路由适配预检** —— 请求监听器还会在注定失败的请求发出*之前*恢复:当测得会话超过路由窗口减去固定 1,024 token 预留时,分层循环按最老优先压缩,保留预算逐层折半(无法收缩的层——孤立检查点或看不到新跨度的预算——是反馈而非失败,继续折半),因此后续层合法地总结先前检查点并保持可传递溯源。小于等于预留的窗口只在已溢出的信封上触发。循环耗尽预算仍装不下的信封警告一次,把失败留给 provider 路径。这是模型切换与静默截断的本地 provider 的恢复路径。
- **输出上限续写**：`agent/max-tokens` 用同一套度量回应被提供方在单次请求输出上限处截断的回复：低于阈值时委托给默认行为，由循环排入续写提示；达到或超过阈值时返回 `continue`，不添加提示，让下一步的压力压缩先执行；历史已超出路由窗口时返回带 `CONTEXT_WINDOW_EXCEEDED` 的 `fail`，结束轮次而不是向其中注入。该 listener 只在 `auto` 开启时注册。
- **溢出恢复**：提供方已确认的溢出不需容量元数据。它会绕过常规压力与保留，执行剪枝，再尝试一次最大平衡头部缩减，并留下最新不可分单元。只要 `surface.replaceGeneration` 前进，就允许重试，包括剪枝在后续摘要工作抛出异常前已落地的情况。如果没有替换、目标特定上限已耗尽、已取消，或遇到未知／非规范错误，则保留原始提供方失败。
- **失败处理**：活动的未匹配 `compaction/start` 是持久锁。位于较新 `session/end-seed` 之前的未匹配标记，是先前生命周期留下的陈旧证据，不会阻塞；位于该边界之后的标记报告 `busy`。摘要和 span 变更失败会以错误闭合，并保持会话表层不变，但日志中仍保留该尝试。闭合失败会有意留下阻塞性的未匹配标记。压力检查中的运行故障会发出警告并继续；只有此前没有替换推进表层时，溢出恢复失败才保留原始提供方错误。完成清理与持久化后，取消仍具有最终决定权。

受保护的 `summarize()` 方法是唯一的子类钩子。基于模板或远程摘要器的子类可以覆盖该方法，同时压力、保留、被引用的源事件、缩减验证与已遮蔽 token 计量仍由 `ctx.tokenMeter` 负责。钩子返回安全摘要，以及完整提供方输出、调用 envelope 和可用时的 usage（`{ summary, rawOutput?, llmStreamCall?, provider, model, maxTokens?, usage? }`）；`llmStreamCall: true` 表示生成该结果时恰好通过此上下文的 `ctx.llm.stream()` 发起了一次调用，且必须提供完整的 `rawOutput`；未带标记的 `rawOutput` 并不能判定调用路径。事务会在 `compaction/summary` 上保留这些字段。

## 配置（`BasicCompactionConfig`）

所有设置都可选。顶层策略字段是每个已路由模型的默认值；`modelPolicies` 对精确提供方／模型对应用部分覆盖。可选的根层 `compaction` Settings 分节会在每次新决策中覆盖顶层 `thresholdRatio`，而精确模型策略仍拥有最高优先级。若全局阈值不高于某个 Profile 的比例保留值，该 Profile 会忽略这项不兼容的覆盖。出现压力或 agent request 时，compaction-basic 会先对有效策略取一次快照，再等待所属 LLM（大语言模型）适配器提供该路由的上下文容量并解析绝对预算。无法识别的配置键、重复目标、互斥保留形式，以及合并后的 `retainRatio` 不低于 `thresholdRatio`，都会使插件加载失败。不低于缩放后阈值的绝对 `retainTokens` 预算会在首次解析出目标时导致失败，因为该比较需要模型容量。

| Key | 必填 | 含义 |
|---|---|---|
| `thresholdRatio` | 否（默认 `0.8`） | 在 `floor(routedContextWindow × ratio)` 处压缩。 |
| `retainRatio` | 否（默认 `0.16`） | 以已路由上下文窗口的一部分表示逐字保留的近期表层预算；与 `retainTokens` 互斥。 |
| `retainTokens` | 否 | 逐字保留的近期表层绝对预算；与 `retainRatio` 互斥，并且必须低于已解析阈值。 |
| `summarizationProvider` | 否（默认 `''`） | 与 `summarizationModel` 一起设置；空对会依次使用产生最新 assistant 消息的模型、会话持久的 model-policy 目标、最新已记录请求目标，最后回退到 `AgentOptions` 对。 |
| `summarizationModel` | 否（默认 `''`） | 与 `summarizationProvider` 一起设置；空对会依次使用产生最新 assistant 消息的模型、会话持久的 model-policy 目标、最新已记录请求目标，最后回退到 `AgentOptions` 对。 |
| `maxTokens` | 否（默认 `32768`） | 摘要调用的上限；匹配的请求策略、模型输出能力与由 Provider 锚定的安全上下文空间可以进一步降低它。可包含推理 token。 |
| `compactionRetries` | 否（默认 `1`） | 压力仍高于阈值时，在首次尝试后进行的额外尝试次数。 |
| `maxOverflowRetries` | 否（默认 `1`） | 规范上下文窗口溢出后的最大重试次数；`0` 只禁用恢复。 |
| `modelPolicies` | 否（默认 `[]`） | 精确的 `{ provider, model, ...partialPolicy }` 覆盖；匹配使用两个字段，不依赖 `listModels()`。 |
| `auto` | 否（默认 `true`） | 注册步骤边界压力与溢出恢复 listener。设为 `false` 则仅手动执行。 |

每个 `modelPolicies` 配置项都接受上述策略字段，但不接受 `auto` 和 `modelPolicies` 自身。如果配置项提供任意一个保留字段，就替换默认策略的保留选择；否则继承保留设置。摘要提供方／模型在每个配置项内仍然成对。

适配器可能无法为有效动态路由返回容量，已解析容量也可能暴露无效的绝对保留预算。此时压力与 agent-request 检查会抛出目标特定配置错误；自动 listener 会对该精确目标警告一次，并携带完整历史继续。不相关的操作性失败仍会独立可见。规范提供方溢出仍会尝试恢复，因为提供方已确立压缩的必要性。

## 用法

`BasicCompactionEngine` 需要 `ctx.llm`、`ctx.tokenMeter` 和 `ctx.sessions`。以下组合从其宿主接收 `ctx.llm`，并安装另外两项服务：

```ts
import type { Context } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import SessionStore from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

export const name = 'compaction-basic'
export const inject = ['llm']

export function apply(ctx: Context): void {
  ctx.plugin(SessionStore)
  ctx.plugin(TokenMeter)
  ctx.plugin(BasicCompactionEngine)
}
```

加载插件会注册 `ctx.compaction`。随附默认配置不会启用 pruner，因此符合条件的压缩会直接进入摘要。请在该插件之前显式启用同级 [`dsh-compaction-tool-result-pruner`](../compaction-tool-result-pruner/README.md)，以添加不依赖模型的压力与溢出处理阶段。该选择启用可以减少或避免摘要器输入成本并降低溢出风险，但会改写较早的模型可见表层内容，并使从首个变更 token 起的 KV Cache 复用失效。当 `auto: true`（默认）时，compaction-basic 会在 token 压力下自动压缩。同级 [`dsh-tool-compaction`](../tool-compaction/README.md) 与 [`dsh-command-compact`](../command-compact/README.md) 分别请求活动 agent 与空闲 agent 压缩；编程调用方也可以直接使用任一 seam 操作。

例如，同一个压缩插件可以安全服务于容量不同的模型，并应用一项目标特定策略：

```yaml
- name: '@deepseek-ai/dsh-compaction-basic'
  config:
    thresholdRatio: 0.8
    retainRatio: 0.16
    modelPolicies:
      - provider: local
        model: small-context
        thresholdRatio: 0.7
        retainTokens: 2048
```

## 模型体验

### 会话历史

#### 模型看到的内容

成功步骤越过阈值，或 agent request 选择出有效的保留尾部前缀后，随附的仅摘要组合会直接进入摘要。当部署显式启用可选 pruner 时，压力与溢出可先改写超大工具结果；agent request 不会这样做。如果仍需摘要，下一个请求会收到下方检查点前导、一个空行、`<compacted-summary>`、根据数据生成的摘要以及 `</compacted-summary>`。溢出恢复会根据使表层前进的任何替换重建立即重试。检查点会替换已选较早范围，后面跟随已保留的近期单元。之后禁用 pruner 时，已剪枝的替换仍是持久表层的一部分。

##### 会话检查点前导

```markdown
This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.
```

#### Token 影响

未显式选择剪枝时，摘要器会读取所选的原始表层。不依赖模型的剪枝可以完全避免辅助调用；否则它会在摘要替换较早范围之前缩减该调用的 transcript（文本记录）、成本与溢出风险。替换会缩减未来输入历史，而非追加第二份副本。摘要会保留到后续压缩将其替换，但不可分的非工具单元仍可能超出预算。

#### KV Cache 影响

它是替换，而非仅追加。每个检查点都会使从第一个已替换历史 token 起的复用失效；该范围之前未更改的请求前缀仍可复用。启用剪枝可能比仅摘要压缩更早地使复用失效，因为工具结果替换可能位于所选摘要范围之前。

### 辅助摘要器请求

#### 模型看到的内容

摘要模型会接收逐字回放的会话：与上次已路由请求为已遮蔽区域发送的相同系统提示词、工具 schema 与消息，后面跟随一条最终 user 消息，即下方压缩指令。会话模型绝不会看到该私有请求或其推理；只有返回文本会被存储。

##### 压缩指令（最终 user 消息）

```markdown
You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.

Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.

## Primary Request and Intent
- [the user's original and evolving goals; quote verbatim where the exact wording matters]

## Key Technical Concepts
- [technologies, frameworks, patterns, and conventions in play]

## Files and Code
- [exact path: why it matters, key changes or snippets]

## Errors and Fixes
- [error: how it was resolved, plus any related user feedback]

## Pending Jobs
- [explicitly requested work not yet completed]

## Current Work
- [precisely what was in progress at this checkpoint]

## Next Step
- [the single next action, directly in line with the most recent request, or "(none)"]

## Critical Context
- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]

Rules:
- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.
- Capture user feedback and explicit instructions faithfully, especially corrections.
- Do NOT mention this summarization request or that the context was compacted.
- Output only the checkpoint text: do not call any tool or take any other action.
- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.
```

#### Token 影响

这是一次独立模型调用：输入是已回放会话前缀加固定指令，输出受 `maxTokens` 限制。收敛重试可能多次支付这项成本。

#### KV Cache 影响

已回放系统提示词、工具与已遮蔽区域消息与会话最后一个已路由请求逐字匹配，因此提供方的热前缀 cache 可复用至尾随指令之前；只有该指令与摘要输出未缓存。将摘要器路由到不同提供方／模型，或压缩非头部范围，都会放弃该复用。

## 已知限制与暂缓事项

- **不可用的应答模型不会被跳过**：会话一旦持有 assistant 消息，所有摘要（包括 `/compact` 与溢出恢复）都会交给产生最新一条消息的模型，并使用该模型的摘要设置，即使该模型已无法再提供服务。新选定的模型在应答一次之前，其摘要会在之前的模型上失败；请先发送一条提示让新模型应答，或设置优先级更高的 `summarizationProvider` 与 `summarizationModel`。
- **没有匹配 usage 锚点时，计量准确度取决于固定启发式规则**：换用另一摘要模型或日志缺少可复用 Provider usage 时，会回退到字符数加结构开销及有界安全余量，而不是精确 token 化。
- **溢出分类由适配器维护**：提供方措辞可能改变；两个 DeepSeek 适配器将当前可识别的上下文限制失败规范化为 `CONTEXT_WINDOW_EXCEEDED`。
- **部分不可分单元与仅 envelope 溢出仍不在表层压缩范围内**：恢复无法缩减系统／工具／前缀、拆分不可分的非工具节点，或修复不可剪枝剩余部分仍超出窗口的工具单元。可选 pruner 可以缩减原本不可分工具对内的文本型工具结果主体。
- **`compactRegion` 要求存在未结束的轮次**：在完全关闭的会话上手动调用会抛出异常（「no open turn」），而不是执行压缩。
- **摘要失败会保留最新持久表层**：任何替换前，自动路径会记录警告，并携带完整超预算历史继续。如果剪枝已落地，后续摘要失败会从该持久剪枝表层继续。因达到 `maxTokens` 而发生的摘要截断（隐藏推理 token 可能会耗尽该额度）遵循同一规则。
