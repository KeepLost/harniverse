# Agent Note: peer 预算、未知参数、预设对齐与工具命名一致性

Status: implemented

[English](2026-12-13-peer-budget-unknown-arguments-and-preset-parity.md) | 中文

## Problem

工具审计里有四条发现关乎约定，而不是措辞。

`peer` 宣称 `timeoutMs` 的上限是 900000，发起方自己的 HTTP 请求却在 120000 处被切断，所以任何超过两分钟的预算都无法兑现。更糟的是，在默认预算下两边的定时器同时到期，而发起方的先开始：走真实传输时，一个没有结算的回合以 `peer: TRANSPORT_FAILED (The operation was aborted due to timeout)` 失败，而不是报告 `running`，于是 outbox 从未被要求跟踪它。接受方主机还保留着自己的 600000 默认预算和 900000 上限。

所有第一方工具都接受开放的参数根对象，这是上游的设计，所以拼错的可选参数（比如把 `query` 写成 `queries`）被静默丢弃，工具按默认值执行。

`code` 与 `cordis` 两个预设自称具备 `standard` 的全部能力，却少了 `standard` 的三行：`tool-governor`、`tool-queue`、`tool-peer`。

Harniverse 自己的五个工具用连字符命名（`queue-topic`、`queue-history`、`queue-subscription`、`queue-publish`、`resource-quota`），而目录里其余 67 个工具都用 snake_case；它们没有进 `docs/tool-catalog.md`，因为生成器只扫 `packages/*/tool-*`；能力面板也无法逐个列出队列工具，因为 `TOOLS_BY_PACKAGE` 没有 `dsh-queue/tool` 的条目。

## Decision

**一份协议预算。** `@deepseek-ai/dsh-peer-protocol` 拥有 `PEER_SETTLE_DEFAULT_MS` 与 `PEER_SETTLE_MAX_MS`，都是 120000，另有 `peerSettleBudget()` 与 `peerCallTimeoutMs()`。`peer` 工具、`dsh peer` CLI 与接受方主机都读它们，所以文档里的上限、传输截止时间和主机的校验不会再各说各话。传输层在预算之外多等 `PEER_TRANSPORT_GRACE_MS`（5000），所以主机在预算到期时的答复总先于发起方的截止时间到达，没有结算的回合确定地报告 `running`。

**未知参数只提示，不拒绝。** `defineTool` 把调用的顶层键与声明的参数比较，对每个未声明的键，在结果末尾追加一个文本块，点名被忽略的参数。根对象保持开放，钉住这一行为的现有测试不动。参数校验失败时同样带上这一行，所以一次重试就能同时修正缺失的必填键与拼错的键。

**预设兑现自己的承诺。** `code` 与 `cordis` 在与 `standard` 相同的位置挂上 governor、queue、peer 三行。`minimal`、`acp`、`orchestrator` 没有这样的承诺，保持不变。

**一种命名约定，一份完整的目录。** 五个工具改名为 `queue_topic`、`queue_history`、`queue_subscription`、`queue_publish`、`resource_quota`。两个包都进入目录生成器的启动清单，由 JSON 存储域支撑；`TOOLS_BY_PACKAGE` 列出全部五个，能力面板因此可以逐个开关。

## Alternatives considered

- *让客户端截止时间高于 900 秒的预算。* 保留了一段十五分钟的同步等待，没有哪个模型回合想要它，而且主机的默认值仍高于它的上限。否决。
- *封闭参数根对象（`additionalProperties: false`）。* 会把每个拼写错误变成硬失败，并改写所有工具的 schema 与快照。owner 选择了警告。
- *只记录未知参数，不给模型看。* 模型会继续拼错；结果里的提示让它能在下一步自我纠正。否决。
- *保留连字符命名。* PTC SDK 只能把它们写成带引号的键（`tools["queue-topic"]`），同一份目录里两套约定容易出错。否决。

## Consequences

`peer` 的一轮超过 120 秒时，现在在真实传输上返回 `running`，outbox 可以稍后投递它的回复；在此之前这条路径是失败的。超过 120 秒的预算会被钳制，`defaultTimeoutMs` 超过 120000 会导致配置失败。

只有当调用传入了未声明的顶层参数时，工具结果才多出一个尾随的块；格式正确的调用，结果逐字节不变。

改名对所有使用旧工具名的地方是破坏性的；已保存的转录仍可渲染，回退到通用工具行。两个包的 Cordis 目录已重新生成，`resource_quota` 是每个 README、测试与设置字符串里的名字。

## Testing

`packages/bundle/peer-app/tests/peer-app.spec.ts` 让一个一秒的预算走真实组装的传输，并断言得到 `running`；在宽限存在之前，它因传输超时而失败。`peer-protocol/tests/budget.spec.ts` 钉住钳制与宽限。`core/tools/tests/tools.spec.ts` 覆盖成功结果、工具自有 finalizer 之后、参数校验失败之后的提示，以及对象形状与畸形参数下提示的不出现。`apps/cli/tests/web-agent-presets.e2e.ts` 钉住 `standard` 与 `orchestrator` 的确切目录。`gen-tool-catalog.spec.ts` 钉住两个新的清单条目及其来源。
