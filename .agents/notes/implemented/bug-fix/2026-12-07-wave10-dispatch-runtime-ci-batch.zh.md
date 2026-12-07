# Agent Note: Wave-10 第二批（Cordis 分发契约、延迟捕获访问栈、PTC 异步失败、pi-ai 失败分类、master 的 CI 失败）

Status: implemented

[English](2026-12-07-wave10-dispatch-runtime-ci-batch.md) | 中文

## 问题

Owner 选了 wave-10 菜单里的四项小移植（第 14 行与第 5b 行，以及第 15 行的两处分类修复），并要求在同一次改动里处理 master 上的 CI 失败。每一项上游提交都只在冻结的 pin `da0d984253`（dsh 0.2.3-alpha.4）上为被移植的文件打开。

1. **一个监听器抛错就饿死 `emit()` 的其余监听器**，监听器返回的 Promise 也被丢弃（官方 `53f3138e4c`，cordiverse/cordis#242 与 #396）。
2. **在其分发仍在进行时被移除的监听器照样执行**，`emit`、`parallel`、`serial`、`bail` 与 `waterfall` 皆如此（同一批提交）。
3. **上下文代理的两个属性陷阱在每次访问时都构造一个带栈的 `Error`**，无论访问成败（官方 `4944b4fa14`，cordiverse/cordis#280）。
4. **答复到达之后一旦发生一次垃圾回收，调用方的中止就再也到不了响应体**：挂载的 `fetch` 把响应体绑定到它解析入参所得 `Request` 的信号上，而该信号只在这个 `Request` 存活期间跟随其来源（undici 只通过 `WeakRef` 持有它的控制器）。macOS 单元 lane 把它表现为一个偶发的停滞流测试；本地循环里每七次停滞流就有一次挂起。
5. **打包安装检查里一次停滞的 `npm install` 坐满 runner 默认的六小时**，而 Seatbelt 单元 leg 在慢的 macOS runner 上撞上四十分钟的上限。
6. **未捕获的回调异常或未处理的拒绝会终结 PTC 子进程**，带保留状态的 Script 环境因此丢光所有变量（官方 `ef4d899f2b`、`53eca856fe`、`1f282106a6`、`56ba7b83a4`）。
7. **Gemini 原生的 `MALFORMED_RESPONSE` 停止原因与网关的 `upstream SSE stream failed` 措辞都落到不可重试的 `PI_AI_ERROR`**（官方 `c3b4cd86f8`、`8204d48a7f`）。

## 决策

- **分发契约**（`vendor/cordis`，V32）：`emit()` 会执行轮到时尚未注销的每个监听器，把同步失败合并为一个带事件名的 `AggregateError` 抛出，并通过该监听器的 logger 记录被拒绝的 Promise；`parallel()` 抛出同样的聚合错误；已移除的监听器在每种模式下都被跳过，在 waterfall 中则调用 `next()`；链中途被移除的 `internal/update` 钩子调用 `next()`。为让处置方仍能认出否决，Harniverse 加了两条：`internal/dispatch` 的观察者保持普通循环，因此该通道上校验器的首个失败就是这次分发自身的失败；携带 `symbols.veto` 的错误——`InvariantError` 会设置它——以其本身终结 `emit()`。
- **为何加这两条**：`dsh-invariants` 与它旁边的校验器通过 `internal/dispatch` 或直接在事件上否决，调用点与 57 个 companion spec 读取的都是这次违规的 code 与 message。在纯粹的上游契约下，246 条 companion 断言与每一处 `code === 'INVARIANT'` 检查都得拆开一个聚合错误才能认出否决。
- **消费方**（`core/agent`、`core/session`、`core/tools`、`commands`、`llm`、`llm-retry`、`storage-domain`、`permission-presets`）：本就逐监听器兜底的枚举调用点保持原样；两处兜底日志点名聚合错误里的成员；`/permission` 返回各监听器的消息而不是抛出；重试 waterfall 去掉了对过期回调的守卫，分发快照已经提供了它；`tool-subagent-report` 把回滚抛出的监听器聚合错误的成员计为该回滚的失败。`try` 里的三处 `emit()` 调用读过并保持原样：`authentication-local` 与 `tool-fs` 原样重抛或记录聚合错误，`workspace-file-write` 在保存已提交后以聚合错误的文本报告观察者失败。
- **延迟捕获访问栈**（`vendor/cordis`，V31）：访问先创建一个无栈的占位错误，只在访问失败时才构造带调用方栈的抛出错误。
- **调用方拥有的中止**（`util/http-proxy`）：`policyFetch` 把发出的请求、从而响应体的拆除，绑定到调用方传入的信号上——`init.signal`，否则是 `Request` 入参自身的信号，再否则是解析所得 `Request` 那个永不中止的信号。
- **发布与沙箱的预算**：打包安装检查把 `npm install` 限定在十分钟、已安装入口的 `--version` 限定在一分钟，由发布进程辅助函数通过 `timeout` 交给 `spawnSync`；pack job 三十分钟结束；除自身证明外还要跑完整单元套件的 Seatbelt leg 有六十分钟。
- **PTC 异步失败**（`ptc-runtime-node`）：子进程循环订阅 `unhandledRejection` 与 `uncaughtException`。执行期间的失败让该次执行失败；发生在已完成的可复用执行里或两次执行之间的失败，在 4 KiB 内缓冲，并在下一次调用时以 `[background async error]` 日志行报告；发生在已完成的不可复用执行里的失败被丢弃。模型读到的指令文本照此陈述。
- **pi-ai 失败分类**（`llm-pi-ai`）：由 pi-ai 随错误报告的停止原因决定——`MALFORMED_RESPONSE` 为 `SERVER`，在默认策略下可重试；`MALFORMED_FUNCTION_CALL` 仍为 `PI_AI_ERROR`；网关措辞按模式匹配，带不带错误码都算。
- **偏差**：OpenRouter 的 `returned an empty response` 措辞来自 pi-ai 1.x，在这个 pin 上不做分类；按 pi-ai 报告的响应来分类需要失败时的 `onResponse`，而 pi-ai 0.87.1 只在响应成功后才调用它；PTC 的移植不带 `initialized` 握手，它属于本树没有的功能。

## 考虑过的替代方案

- **整体接受上游契约，并在每个否决点拆开聚合错误**——否决：246 条 companion 断言与每一处 fail-loud 检查都得学会聚合错误的形状才能认出违规，漏掉一处就会把否决降级成普通失败。
- **让所有带 code 的错误都不进聚合**——否决：否决不等于任意带 code 的错误，监听器抛出的 `HarnessError` 与别的监听器失败并无不同。
- **把成员的消息写进聚合错误自身的 message**——否决：这个 vendored 文件会偏离上游 spec 所断言的上游文本。
- **调大停滞流测试的超时**——否决：该测试发现的是一次丢失的中止，生产环境的流也会同样挂住。
- **只给 workflow job 设上限**——否决：一次停滞仍会耗尽整个预算，且说不清是哪一步。
- **把 invariant companion 改写成只在 `internal/dispatch` 上否决**——否决：companion 要在它所校验的事件处读取状态，而分发快照已经保证被移除的监听器不会执行。

## 后果

- 插件作者：`ctx.emit()` 在所有监听器执行完后抛出一个 `AggregateError`，而不是第一个监听器自己的错误；轮到之前被移除的监听器不再执行；监听器返回的被拒绝 Promise 通过该监听器的 logger 记录。
- 模型可见：在两次调用之间留下失败异步工作的 PTC 运行，会在下一次结果里读到 `[background async error]` 行，而不是丢掉环境；PTC 的指令文本随之改变。
- 运维：停滞的打包安装十分钟内失败，pack job 三十分钟内结束；Seatbelt 单元 leg 在慢的 runner 上有余量。没有快照 fixture 内嵌这些变更的文本。
- 性能：本树里经上下文代理读取一个已注入属性，改前 9.4 ns、改后 3.6 ns；上游测得打开工具很多的 Session 时，浏览器主线程约四分之一的忙碌时间花在急切取栈里。
- 持久事件：无变化。`tools/change` 的契约文本点名了聚合错误。
- 已知缺口：`scripts/gen-cordis-inspect-catalog.ts` 仍在 TypeScript 检查器内崩溃（第一批已记录），客户端 inspect catalog 因此过期且无门禁。两个依赖 POSIX 权限位的 spec——Include journal 的只读重试与 subagent 无搜索权限目录——在 root shell 里改前改后都失败，在 CI 的非特权 runner 上通过。

## 测试

- `scripts/cordis-dispatch.spec.ts`（新增）：带事件名聚合的错误隔离、被拒绝 Promise 的日志、在 `emit`、`bail`、`serial`、`parallel` 与 `waterfall` 中被移除的监听器、已释放的 `internal/update` 钩子，以及原样抛出的否决。
- `scripts/cordis-access-error.spec.ts`（移植）：成功的访问不捕获栈；失败的访问抛出栈起于调用方的原生错误。它在急切取栈的文件上失败。
- `packages/runtime-diagnostics/invariants/tests/service.spec.ts`：违规以其本身让发出它的分发失败。
- 每个 `tests/invariant.spec.ts` companion（84 个文件）与上面点名的消费方套件全部通过；读取监听器自身错误的 spec 改为读取聚合错误的成员（`agent-loop` 作用域生命周期、`tools`、`system-prompt`、`tool-cordis`、`subagent`、invariants 注册表）。
- `tool-subagent-report`：回滚背后的失败监听器与注册失败聚合在一起；没有聚合包裹的回滚失败保持原样。
- `permission-presets`：`/permission` 命名每个失败的监听器、审批写入方抛出的 `Error` 或字符串，并在无失败时照常切换。
- `util/http-proxy`：`gc()` 之后停滞的响应体仍绑定在调用方的信号上——在旧绑定下它挂起——另有 `Request` 入参的信号与为 null 的 `init.signal`。
- `scripts/release/process.spec.ts`：超过 timeout 的命令经 `attempt` 与 `capture` 以 `ETIMEDOUT` 失败。
- `ptc-runtime-node`：未捕获的回调与未处理的拒绝让执行失败并保留 retained 状态；空闲期的失败被缓冲并在下一次调用时报告；子进程在字节预算内把这两种事件路由到活跃或下一次执行，并在关闭时取消订阅。
- `llm-pi-ai`：停止原因与措辞的对照表，以及默认策略重试 `MALFORMED_RESPONSE`。
- 推送前：`typecheck`、对改动文件的类型感知 lint、`build`、各包套件且改动文件覆盖率 100%、`knip`、`publint`、`constraints`、`duplication`、`rescope-vendor:check`、Cordis、config、事件与模块图、翻译配对与各包门禁、`verify-built-package-invariants`，以及 `release:verify --family dsh`。
