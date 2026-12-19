# Agent Note: 推理链丢弃被记录并告知模型

Status: implemented

[English](2026-12-19-reasoning-drop-visibility.md) | 中文

## Problem

较早的推理链有两种方式无法抵达模型，而两者都不会在 Session 日志中留下痕迹。当请求的路由无法回放较早的 assistant 推理时，`dsh-llm-pi-ai` 除了追加模型可见的[降级提示](2026-09-26-encrypted-reasoning-chain.md)之外什么也不做，因此阅读会话的用户看不到历史已被降级。当 OpenAI 或 Anthropic 在服务端移除推理并在响应中说明时，模型和日志都无从得知：OpenAI 的报告根本不会离开 pi-ai，而保留较早 thinking 的 Anthropic 模型面对被改动的前缀可能以 400 作答，而不是丢弃过期的块。2026-12-19 的思维链回传决策记录确立了原则——开源模型优先，闭源厂商的专用机制只在不妨碍开源模型时才支持——并决定每次丢弃都必须对用户可见，由提供方造成的还要对模型可见（D4），且只读响应、不改请求（D5）。

## Decision

- **一份提供方无关的报告。** `GenerateOptions.onReasoningDrop` 是仅限运行时使用的观察器；适配器在服务请求期间每观察到一次丢弃就调用它一次，传入 `LlmReasoningDrop`：请求的路由无法回放较早的 assistant 推理、已将其作为普通 assistant 文本发送时为 `origin: 'route'`（`count` 为被降级的、携带推理的 assistant 消息数）；提供方移除了推理并作了报告时为 `origin: 'provider'`（`count` 为被移除的 item 或块数；`reasons` 为提供方原样的原因码，每个点名了原因的被丢弃 item 对应一个）。`api` 标明报告的协议。丢弃不携带任何对话内容；调用方未提供观察器的请求按原样服务。
- **一个仅写日志的会话事件。** 循环把每条报告立即追加为 `llm/reasoning-drop`，并加上 `turn`、`step`、`provider` 与 `model`（`LlmReasoningDropEventData`，声明于 `dsh-session`）。该事件绝不进入 surface。会话不变量配套入口要求它点名的轮次与步骤处于开放状态，与 `llm/wire-attempt` 遵循同一规则。该事件是读取时必需的，而非 `ignorable`：面向模型的说明由这条记录派生，跳过它的读取方无从知晓日志还欠模型一条说明。
- **说明由日志派生，绝不写入日志。** 循环的每个请求都经 `modelRequestMessages(events, history)` 构建：派生历史，加上——在日志还欠这条说明时——一条位于末尾的 `user` 角色说明，其 source 为 `{ kind: 'plugin', plugin: '@deepseek-ai/dsh-agent-loop', form: 'system-injection' }`，标识为 `reasoning-drop-note-<所告知的最后一次丢弃的 seq>`。恰好当一次提供方丢弃记录在上一次已分发请求组装所依据的日志快照之后——即最后一条 `llm/wire-attempt` 的 `historyCutSeq`（[wire-attempt 诊断](2026-08-27-llm-wire-attempt-diagnostics.md)）——日志才欠这条说明。因此一个请求携带过说明，当且仅当 `drop.seq <= historyCutSeq`，与丢弃记录和 wire attempt 在日志中的先后顺序无关；没有历史截点的 wire attempt 是从空日志组装的，因此任何丢弃都在它之后。多次尚未告知的丢弃合并为一条说明，它至多点名 8 个互不相同的原因码，每个至多 64 个字符。
- **路由丢弃不触发说明。** 携带路由丢弃的那个请求本身已由适配器的降级提示作了说明。提供方报告的每次移除都会被告知，包括提供方按设计对较早轮次逐轮施加的 `turn_boundary` 移除。
- **读取提供方的报告。** 在终止 `done` 事件处，pi-ai 适配器读取 assistant 消息的 `diagnostics`。Anthropic 的 `anthropic_input_transformations` 把被移除的块（`thinking_dropped`）与校验失败后仍保留的块（`thinking_mismatch_allowed`）列在一起；只有被移除的计入。OpenAI 的 `input_transformations` 只有经 vendored pi-ai 补丁才能抵达适配器，该补丁的[台账](../bug-fix/2026-10-02-pi-ai-0-87-1-parse-once.md)记录了新增的 `openai_input_transformations` 诊断。
- **`compat.supportsMidConvoEffort` 以丢弃代替失败（D7）。** `PiAiCompatProfile` 只为 `anthropic-messages` 模型接受该开关，沿用 `openai-completions` 开关的优先级与协议规则；显式的 `false` 会覆盖 catalog 模型的标记。在携带标记的模型上，pi-ai 发送带 `block_binding.prefix_mismatch_behavior: "drop_block"` 的自适应思考以及两个绑定 beta，于是 Anthropic 移除不再匹配的 thinking 块，而不是让请求以 400 失败，随后把这次移除作为提供方丢弃报告出来；Anthropic 只为 extended-thinking 模型报告 transformation。
- **仅增量的会话契约。** `SESSION_FORMAT_VERSION` 保持 `0`：新增一个事件类型键和一个载荷接口，没有任何既有成员改变形状，`onReasoningDrop` 仅限运行时使用、绝不持久化。重新生成的基线 `docs/session-contract-digest.json` 列出了 `llm/reasoning-drop`，并把 `LlmReasoningDropEventData` 记为其载荷。

## Alternatives considered

**比较凭据以预测绑定不匹配（D1）。** 否决：OpenAI 把加密思维链绑定到模型家族、组织或用户，换 key 而不换组织没有任何影响；上游按身份判定的不匹配，无论如何都会被上游丢弃。harness 不采取任何对策。

**跨模型回放加密思维链（D3）。** 否决：并非所有上游都接受它，Gemini 的工具调用签名在切换模型时同样被丢弃。同模型回放保持原样（D2）；切换模型时丢弃思维链并降级为文本。

**为保持前缀而改写闭源专用请求（D5）。** 否决：不做追加式的档位变更，不做工具变更，也不为保持前缀而改造请求。压缩、`/plan` 和改档位都会改动前缀；闭源模型在这些操作之后可能被上游丢掉部分推理，开源模型不受影响。

**只把意料之外的移除告知模型。** 否决，按 owner 的决定：每次被报告的移除都会告知，因此每轮都移除较早轮次推理（`turn_boundary`）的提供方会让之后的每个请求都带一条说明。

**路由丢弃也通过说明告知。** 否决：携带路由丢弃的请求本身已由适配器的降级提示收尾，下一次请求再来一条说明只会重复它。

**按日志先后判断说明是否已告知。** 否决：适配器相对于其 wire attempt 在何时报告丢弃，是适配器自己的事——pi-ai 在 wire attempt 记录之前报告——因此事件顺序说不出哪个请求本可以携带说明。历史截点点明的是请求组装所依据的日志快照，而这正是所需的事实。

**把说明作为持久消息写入日志。** 否决：说明报告的是一个由下一次请求一次结清的事实。写入日志的消息会留在历史中，在之后每个请求里被重发；在每次构建时派生说明，使它只活一个请求，恢复的会话也得到同样的行为。

**让 Anthropic 继续以 400 失败。** 否决：该开关遵循本决策其余部分相同的原则，只作用于 `anthropic-messages`，不触及开源模型。

## Consequences

- 任何读取 `session/event` 的东西都能在日志中看到丢弃，模型对每次提供方移除被告知一次。网页的 Trajectory 检查器会在报告该丢弃的请求下列出每条记录。
- `turn_boundary` 提供方在之后的每一轮都会收到说明，每条都消耗自身简短的文本。
- 已分发的请求会让说明退场，无论模型是否读到它：丢弃之后的第一个请求若在线上失败，它记录的 `llm/wire-attempt` 仍算作已告知，说明不会重复。
- 在携带 `supportsMidConvoEffort` 的模型上，pi-ai 把请求级 effort 固定为 `high`，绝不发送 temperature，也不再让 `off` 关闭思考；手工声明模型所选的强度被忽略，且没有任何环节验证端点接受绑定控制项。较早 assistant 消息的思考档位标记不会被回放，因为适配器的回放状态不携带它们。
- 只有调用 `onReasoningDrop` 的适配器才报告丢弃：`dsh-llm-pi-ai` 报告，`dsh-llm-deepseek` 不报告。
- [可重建请求](../architecture/2026-07-05-reconstructable-requests.md)的请求重建不变量通过 `modelRequestMessages(events, session.deriveMessages())` 重建每个循环请求，因此遗漏了应带的说明、重复已退场的说明或携带凭空捏造的说明的请求都通不过检查。
- 早于本次改动的 harness 会拒绝包含 `llm/reasoning-drop` 的日志，与[会话日志版本机制](../architecture/2026-08-10-session-log-version-mechanism.md)对任何未知的非 `ignorable` 事件的规定一致。

## Testing

线级测试是把得出该决策时所用的抓包探针固化而成的无密钥回归（D6）。

- `packages/llm/llm-pi-ai/tests/reasoning-drop.spec.ts` 用 mock server 驱动适配器：同一模型回放加密的 reasoning item；切换后的模型不回放，得到降级提示，并报告一次路由丢弃；Anthropic 的 transformation 产生一次只计入 `thinking_dropped` 的提供方丢弃；OpenAI 的 `input_transformations` 产生提供方丢弃，在输出上限处被截断的回复上也是如此；未提供观察器的请求不报告任何内容。
- `packages/core/agent-loop/tests/reasoning-drop.spec.ts` 钉住带 turn、step、provider 与 model 的持久记录位于 surface 之外，以及说明恰好搭载下一次请求并位于末尾——无论丢弃记录与 wire attempt 哪个先入日志——之后每次移除各一次、路由丢弃之后从不出现，并在以丢弃为最后一条记录事实的恢复会话上出现一次。
- `packages/core/agent-loop/tests/reasoning-drop-note.spec.ts` 钉住 `modelRequestMessages` 是日志的函数：说明何时应当携带、何时退场，路由丢弃被忽略，多次丢弃合并为一条说明，以及八个原因、每个 64 字符的上界。
- `packages/core/agent-loop/tests/invariant.spec.ts` 与 `request-reconstruction.spec.ts` 钉住重建不变量只接受确切派生的说明，以及每个请求仅凭日志即可逐字节重建。
- `packages/core/session/tests/invariant.spec.ts` 钉住该事件必须点名开放的轮次与步骤。
- `packages/llm/llm-pi-ai/tests/catalog.spec.ts` 与 `config.spec.ts` 钉住该开关的协议规则、优先级以及显式 `false` 的覆盖。
- `verify-session-contract-digest` 对照 `docs/session-contract-digest.json` 检查源声明；本决策对基线的改动就是新增的那一个事件类型。
