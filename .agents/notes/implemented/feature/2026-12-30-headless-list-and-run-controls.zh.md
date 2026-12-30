# Agent Note: Headless 会话与模型列表及单次运行控制

Status: implemented

[English](2026-12-30-headless-list-and-run-controls.md) | 中文

## 问题

希望续跑对话的脚本无法得知私有 home 中有哪些会话、可以指定哪些模型；一次运行也无法选择模型、收紧文件策略或限定自身时长，除非修改已保存的设置，而[私有任务契约](2026-12-28-headless-local-tasks.md)禁止这样做。

## 决策

`dsh --profile headless` 仍是一个 commander 程序：根动作运行任务，`sessions` 与 `models` 子命令各在 stdout 精确输出一个美化打印的 JSON 文档并以 0 退出，持有同一独占 home 租约。列表操作绝不进入运行路径：运行器先按启动服务发布的 `operation` 分发，之后才接触会话、沙箱策略或 stdin。

`sessions` 通过 `SessionQueryEngine.listSessions` 与 `readTitleSnapshots` 列出每个顶层会话，最新 `createdAt` 在前，形如 `{ "id", "createdAt", "cwd", "title" }`，标题或目录缺失时为 `null`。它不打开派生搜索索引，也不调用 `findSessions`。`models` 从 `ctx.llm.listProviders()` 与 `listModels` 得到 `{ "provider", "id", "name" }`，按提供方再按 id 排序；仅当 `modelPolicy.allowsConcrete` 对新会话的默认预设快照接受某模型时才列出，因此每个列出的值都能通过 `--model` 门槛；列出失败的提供方被跳过。这一准入是对 Web 目录预设过滤的本地重写，后者在 Host 包内是模块私有的。

三个单次运行控制随运行命令传入，只经 `HeadlessStartupValues`、schemastery `Config` 与 `cordis.patch.yml` 到达运行器：

- `--model <id>` 是 `provider/model`，或默认选择所属提供方下的裸模型 id。它成为本次运行的 `ModelSelection`，随 `agentOptions` 传递以便进程内子代理继承，优先于续跑会话记录的模型，针对会话自身预设通过既有的 `allowsConcrete` 门槛，并在 `session` 行中报告。它绝不调用 `setTarget` 或 `saveSelection`。
- `--permission <mode>` 只收紧。运行器计算生效的常驻模式（新会话：受限的部署默认值；续跑会话：会话自身 `sandbox/mode` 折叠并受实例上限约束），拒绝更宽的值并报 `INVALID_PERMISSION`，否则为进程生命周期调用 `sandboxPolicy.limitMode`。不向会话日志或设置追加任何内容；子代理通过该服务继承限制，`session` 行报告生效模式。
- `--timeout <duration>` 在命令行解析为整数毫秒（裸数字为秒；零、负数、非数字及超过 `MAX_TIMER_DELAY_MS` 的值都是用法错误）。计时从任务提交开始；到期后以 `hook` 原因 `RUN_TIMEOUT` 取消根 agent（智能体），运行器等待停稳，在最后一行 `final` 之前写入代码为 `RUN_TIMEOUT` 的 `error` 行，并以 1 退出。运行的中止信号约束嵌套的 `run_code` 程序。

审批保持无条件暂停；没有对应参数。

## 曾考虑的替代方案

**`--auto-deny-approvals` 参数。** headless 组合中的暂停本就是无条件的；一个参数会宣传该 profile 从不提供的选项。

**从 Host 导入 `buildModelCatalog` 与 `catalogForProfile`。** 二者在 apiproxy 包内是模块私有的，且携带裸 `--model` 值无法表达的推理元数据；几行本地代码即可表达同样的准入。

**把模型或权限选择持久化到会话。** 崩溃会在续跑的对话上留下意外的策略；由调用方持有的限制随实例结束而失效。

**在解析时校验 `--model`。** 准入取决于模型策略预设，续跑时还取决于会话自身预设，因此运行开始时的门槛是唯一知情之处。

**为列表操作单独设置插件。** 两个列表都需要加载器已停稳的树（已持久化的会话、提供方适配器），运行器本就会等待它；第三个包入口只会毫无收益地重复这一等待。

**会话历史、全文搜索、用量查询、额外目录与 Auto Review。** 超出 headless 的职责；列表只为选取 `--session-id` 与 `--model` 而存在。

## 后果

commander 按首个操作数分发，因此首词为 `sessions` 或 `models` 的任务会被视为列表调用，此类任务须通过 stdin 送入。另一实例持有 home 时列表命令会被拒绝，与运行任务完全一致。时限只覆盖任务区间；停稳后的 flush 是时限之外的簿记。列表操作与运行一样等待加载器停稳，因此绝不会列出尚未挂载完成的提供方，也不会因 stdin 或 agent 而挂起。

## 测试

启动规格在真实 Loader 树上固定解析、子命令分发、所有用法错误及帮助文本。运行器规格通过真实的模型策略与沙箱策略服务驱动每个控制，并固定两个 JSON 文档及其顺序。产品 `dsh --profile headless` 快照场景通过 cli-mock 覆盖层运行 `sessions`、`models`、一次 `--model`/`--permission`/`--timeout` 运行以及过宽权限的拒绝；构建后的 CLI e2e 断言帮助、用法错误与两个列表文档。
