# Agent Note: Host 重启后的会话级续跑

Status: implemented

[English](2026-12-30-session-resume-after-restart.md) | 中文

## Problem

Host 重启会停止所有正在运行的一轮工作。会话下次加载时，持久化修复会结束被遗弃的那一轮并为其未完成的工具调用补齐结果，但没有任何机制告知模型继续，因此用户留着运行的工作会悄然停止，直到他们重新打开每个会话才会发现。上游 DeepSeek Harness 带有一个实验性插件，它通过 Host 级的稳定计时器切换部署范围的策略（`resume`、`ask`、`off`）。全局开关让一次选择在重启后续跑每个会话，包括用户从未打算无人值守运行的会话；而稳定计时器度量的是整个 Host，而非用户对任一会话的意图。

## Decision

选择按会话进行，没有全局设置。`/resume` 回复当前模式，`/resume off|ask|on` 记录仅记日志的 `resume/mode` 事件（最后一条生效；没有事件即 `off`），未知模式是一条本地错误回复。Web 客户端在单独输入 `/resume` 时提供 `popupSelect` 装饰，并从 `resume` 会话投影读取模式，与 `/permission` 读取权限投影的方式相同。

中断由日志修复后会话最新一轮的边界判定：尚未结束的一轮、以 `interrupted` 结束的一轮，或因 Agent 被释放而取消（`aborted`）的一轮算作中断；已完成、失败、受阻或被用户停止的一轮不算。`session_resume` 存储域为每个最新一轮在模式 `ask` 或 `on` 下开启的普通会话保存一个 `running` 标记；其他任何 `turn/end` 都会移除它。扫描在插件启动时于后台运行，只读取标记而不读取日志，因此 Host 持续运行时的浏览器刷新或连接断开不会触发任何操作，也不需要任何客户端处于连接状态。

对每个标记，扫描解析该会话（已有的 Agent，或在 `ctx.agents.withoutInitiator` 中通过 `ctx.agents.resume` 按记录的 Agent Profile 和模型恢复），并应用其模式：`on` 排入一条来源为 `session-resume` 的 `user/message`，其文本告知模型发生过重启，要求它在重复执行前检查被中断的工具调用的结果，并说明被中断的子代理；`ask` 记录一条仅记日志的 `resume/asked`，不发送任何内容；`off` 丢弃标记。问题通过投影折叠（从 `resume/asked` 到 `resume/decided` 或下一次 `turn/start` 期间 `pending` 为真）持久化，并在后续重启后保留。浏览器卡片提交 `/resume continue` 或 `/resume dismiss`；Host 记录一条 `resume/decided`，并在执行同样的后续投递之前重新确认该会话仍处于中断且空闲的状态。子代理会话永远不会被标记或续跑。一次最多恢复两个会话；单个会话的失败只记录日志并丢弃其标记，被另一个 Host 进程占用的会话（`SessionAlreadyOwnedError`）保留其标记，已不存在会话的标记被丢弃。

该能力由两个包交付。`packages/session/session-resume`（`@deepseek-ai/dsh-session-resume`）是 Web bundle 中 `session-resume` 行背后的 Host 插件：`resume/*` 事件、`resume` 投影、`/resume` 命令、运行标记和启动扫描，客户端安全的词汇通过其 `./types` 导出提供。`packages/client/ui-session-resume`（`@deepseek-ai/dsh-client-ui-session-resume`）是其他 `ui-*` 客户端行旁边 `ui-session-resume` 行背后的浏览器插件：选择器与卡片，与其他每个客户端包一样注册在 `tsconfig.client.json`、Web bundle 的依赖和模块图中。Web bundle 只从作为独立行挂载的 `dsh-client-*` 包提供浏览器半部；Host 行的 `dsh.client` 声明没有任何提供路径。

### 持久格式

`SESSION_FORMAT_VERSION` 保持为 `0`。三个仅记日志的事件类型 `resume/mode`、`resume/asked` 与 `resume/decided` 在永久「只做加性变更」的策略下属于加性新增：不认识它们的读取方按既有的「读取时必须识别」规则拒绝该日志，与其他所有会话事件完全一致；没有任何既有事件、头字段或折叠被改变。`pnpm run gen-session-contract-digest` 刷新 `docs/session-contract-digest.json` 中的加性基线；`pnpm run verify-session-contract-digest` 对其通过。

## Alternatives considered

**移植上游的全局策略、稳定计时器、运行报告和选择上限卡片。** 产品决定确定了没有全局设置的按会话选择；稳定计时器无法针对任一会话区分有意重启与崩溃循环，而运行报告和多会话卡片服务于产品并不具备的策略。

**在恢复时通过扫描日志而非持久化标记来检测中断。** 每次启动都要加载每个会话日志来分类其最新一轮；以会话 id 为键的标记使启动的开销只与可能被中断的会话数量成正比。

**无论模式如何，为每个会话的每一轮写入标记。** 默认模式是 `off`，因此几乎每次写入都会在下一次启动时被丢弃；标记只为模式是 `ask` 或 `on` 的会话写入，某一轮尚未结束时改变模式会写入标记。

**通过 Typert Remote 命名空间暴露决定。** 新的 Remote 需要由 `api/remotes` 客户端装配挂载的已生成 `/remote` 贡献，并且在浏览器能调用之前需要已构建的产物；`commands` Remote 已经带着会话标识到达 Host，`/permission` 和 `/plan` 使用同一通道，因此卡片和选择器提交 `/resume <argument>` 命令行。

**把问题卡片注册到 `conversation.composer` 接管链。** 链选择器只对拥有者的 `interactions` 和 `ConversationSnapshot` 纯粹，二者都不携带投影；当 `resume/asked` 投影帧晚于事件帧到达时，由投影驱动的接管无法重新求值。`conversation.input.dock` 正是输入框上方独占一行的区域，并通过 `useProjection` 渲染，后者会随投影帧重新渲染。

**一个双面包，由其 Host 行通过 `dsh.client` 声明提供浏览器半部，并像 `client/connection` 一样拆分为 Host 和 Client 两个编译叶。** 一个包把事件词汇、投影、命令和两个浏览器界面放在同一份 README 之下，但没有任何机制提供 Host 行的浏览器半部：Web bundle 只从作为独立行挂载的 `dsh-client-*` 包加载浏览器插件，因此真实浏览器中 `/resume` 命令一直存在，而选择器和卡片从未加载，无密钥的 Web 场景等待选择器超时。

**问题待处理期间保留标记，并在每次启动时重新询问。** 已「不继续」的问题会在下次重启时再次被询问；问题存在于日志中，投影会一直显示它直到被回答，因此一旦问题被记录就丢弃标记。

## Consequences

把会话设为 `on` 的用户在重启后无需打开会话即可让其工作继续，代价是此类会话的每一轮多一次存储写入，以及每个被续跑的会话多一次模型请求；`ask` 的代价只是一张卡片。被中断的一轮发起的外部操作可能已经成功，只有继续指令文本要求模型在重复执行前先检查。崩溃前片刻才开始的一轮可能尚无持久化标记，因此不会被续跑；恢复失败不会重试；冷恢复的会话在其续跑结束后仍保持存活。继续指令文本对模型可见，并由包的 Model Experience 部分固定。`packages/session/session-resume/tests` 中的单元测试覆盖命令、标记规则、每种扫描结果和不变量；`packages/client/ui-session-resume/tests` 中的测试覆盖两个浏览器界面以及该客户端包的不变量配套插件；`tests/composition.spec.ts` 通过真实的 Loader 在两次 Host 运行之间组合已交付的行，并使用生产环境的 agent loop，断言第一轮以 `interrupted` 结束后第二次运行的请求携带继续指令文本；无密钥的 Web 场景 `apps/web/tests/session-resume.e2e.ts` 覆盖选择器、带参数的命令行和卡片。
