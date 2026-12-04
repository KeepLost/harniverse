# Agent Note：ACP 模式进入随发布提供的名册，并在会话开始前选定 agent

Status: implemented

[English](2026-12-04-acp-mode-in-the-roster-with-an-agent-picker.md) | 中文

## Problem

[ACP 模式](../architecture/2026-11-27-acp-client-core-and-acp-mode.md)只能以模板的形式到达使用者：把它手工复制到 `.agent-presets/acp/` 再编辑，因此设置页的名册与新建会话 chip 从不显示它。会话运行哪个外部 agent，只能在会话已经存在之后用 `/acp-agent` 更改，而这个切换只在 harness 进程的生命周期内保留：重新打开的会话回到它上次交谈过的 agent。早先的笔记拒绝把该预设随发布提供，理由是它会在没有任何外部 agent 的人面前宣传一个必然失败的模式，并且会改变设置页与选择器的快照。

## Decision

**名册随发布提供 ACP 模式。** [`apps/cli/config/agent-presets/acp/`](../../../../apps/cli/config/agent-presets/acp/agent.cordis.yml) 用四个已知 agent —— Claude Code、Codex、Gemini CLI 与 Google Antigravity —— 组合 [`agent-acp`](../../../../packages/acp/agent-acp/README.md)，并以 Claude Code 作为无人选择时会话启动的 agent。模板目录已不复存在；随发布的预设就是一个人为了创作自己的预设而去复制的对象。

**预设的各行通过名册提出会话需要什么。** [`dsh-agent-presets`](../../../../packages/preset/agent-presets/README.md#creation-choices) 获得一个建档选项接缝，共三个操作。`declareChoice` 把一个选项归档到调用方所在预设的常驻作用域下，作为调用方 fiber 的一个 effect；位于所有预设之外的上下文不声明任何东西。`choices(id)` 确保该预设的挂载 —— 声明是由各行完成的 —— 在调用时读取每个取值，并且不启动任何 agent、会话或回合。`applyChoices(agentCtx, picks)` 拒绝指明未声明选项的选择、选项不提供的取值，以及无法启动会话的取值，并把每个被接受的选择交给声明它的那一行的 `apply`，此时 agent 尚未发布，因此一次拒绝会让建档回滚。

**拥有该决定的行声明它。** `agent-acp` 在驱动多个 agent 时声明 `agent` 选项：`agents` 下每个条目一个取值，以已知 agent 自己的名字作标签，以目录的 `hint` 作说明，并在 subprocess 接缝能解析该条目的启动程序时作为可用提供。只驱动一个 agent 的行什么也不问。

**选择是会话日志中的一条记录。** `acp/agent` 是一个仅记录的事件：建档时的选择、之后的 `/acp-agent` 切换，或第一个回合时生效的 agent。最新的一条记录指明下一条消息运行在哪个 agent 上，跨重新打开与重启都成立；分叉继承这条记录，而不继承任何绑定。

**网关携带选择，并在发布前拒绝坏的选择。** `session.create` 按选项 id 接受 `choices`，并在 agent 工厂的 setup 中挂载之后把它们交给名册。`agentPreset.choices` 以 `harniverse.observe` 能力回答一个预设要什么，并带上该预设的 `trust`；被拒绝的选择以名册的原因答复 `agent-preset-invalid`，没有名册的部署答复 `agent-preset-not-found`。

**chip 提问，标题作答。** [`ui-agent-preset`](../../../../packages/client/ui-agent-preset/README.md#the-question-a-preset-asks) 把预设第一个未回答的选项以菜单形式开在 chip 上，每个取值都带它需要什么才能工作，不可用的取值可见但不可选并给出原因；最后一个回答启动会话。随发布的 `acp` 预设的文案来自当前 locale，复制出的预设保留其行的文字。`startSession` 解析为这次尝试的结果，因此被拒绝的启动带着原因回到选项；带选择的请求从不复用空白会话，因为线路上没有任何内容说明空白会话站在哪些选择上。名册拥有 `presetDetail` 投影键，会话头标签在预设名之后读取它。两个默认值设置表层都不会写入这样的预设。

## Alternatives considered

**每个 agent 一个随发布的预设。** 名册多出四张卡片，却没有第二步，而且目录之外的 agent 仍需手工编写预设；一个带选项的预设让名册保持原样，并在一个文件里指明它驱动的每个 agent。

**ACP 专用的选择器与建档请求上的 `acpAgent` 字段。** 通用的预设界面会认识某一个插件的 id，下一个需要决定的预设会给网关添上它自己的特例。名册接缝的成本大致相同，并让每个决定留在拥有它的那一行。

**用 header 字段承载选择。** header 不可变，由两个持久化后端和一个查询索引存储，而这项选择对会话并非不可变：`/acp-agent` 会移动它。一条 latest-wins 的事件用同一条规则记录建档选择与之后的切换。

**不做检测就发布预设。** 早先的反对意见依然成立：一个在没装 agent 的每个人面前都失败的模式。解析启动程序并给出原因，在宿主所能知道的范围内回答了它；适配器下载与登录仍在第一个回合显现。

**让 ACP 模式可设为默认预设。** 普通的新建会话入口没有第二步，一个让问题悬而未决的默认值会在没人选过的 agent 上启动会话。不发送选择的创建方 —— 聊天桥、工具 —— 从预设自己的默认值开始，这是配置的明示而非偶然。

**在记录之外保留进程内的切换。** 同一个事实的两种理解会在第一次重启时分叉；一条记录同样服务于建档选择、命令与重新打开的会话。

## Consequences

ACP 模式出现在设置页与 chip 上，会话在第一条消息之前就说明它运行哪个 agent，任何时候作出的切换都能挺过重启。下一个在会话开始前需要一个决定的预设，通过名册声明它，并由同一枚 chip 提问，网关与界面都无需改动。代价是更宽的名册服务、一个携带映射的建档请求，以及一次在选择时组装预设的读取 —— 这本就是建档会执行的组装，只是提前了一步。检测只是启动程序查找，对下载或登录一无所知；只有随发布预设的 agent 文案有翻译；标题限定语是一个只有一个生产者的通用键。`acp/agent` 在持久化格式策略下是只增的：`SESSION_FORMAT_VERSION` 保持 `0`，持久化目录与会话契约摘要已为它重新生成。`presetDetail` 是 `stateVersion` 为 1 的投影键，不进入任何日志。

## Required verification

名册覆盖：选项只由声明它的预设提供、每次调用都重新读取取值、随处置器撤销、在预设之外不声明任何东西、重复 id 在挂载时被拒绝，以及对选择的每种拒绝都不发布 agent。该行覆盖：通过打桩的接缝得到的取值、标签与可用性，第一个回合之前与第一个回合时的记录，会话头标签，以及声明的处置；其命令覆盖跨重新打开保留的切换与分叉的继承；一次经 Loader 启动、使用随发布预设的真实组合，覆盖单 agent 形式、四个随发布的名字被提供且只有选中的那个被启动，以及无法启动的 agent 被拒绝且不创建会话。网关覆盖：选择在发布前被应用、每种拒绝、没有名册的部署，以及被收养的会话保持原状。运行时覆盖：选择在线路上、不复用，以及按选择集合合并请求。chip 覆盖其控制器与菜单、本地化文案、被禁用的取值、标题限定语，以及被拒绝的默认值。针对真实 Claude 或 Codex 适配器的回合需要本环境没有的凭据，仍未覆盖。
