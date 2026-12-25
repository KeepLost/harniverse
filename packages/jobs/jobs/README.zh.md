# @deepseek-ai/dsh-jobs

[English](README.md) | 中文

后台任务注册表约定（`ctx.jobs`）。抽象的 `JobRegistry` 及其词汇类型在同一份约定下为长时间运行的生产方提供共享 id、owner 隔离、读取、取消、等待、通知和清理；进程局部注册表位于 [`dsh-jobs-local`](../jobs-local/README.md)。生产方插件使用其不透明 id namespace 扩展 `JobKindMap`。

## 服务约定

- `start(spec): JobId` 验证已附加的任务控制器、spec、确切且仍存活的 owner、可选的正数 `outputLimitBytes`，以及 Service Provider 所拥有的准入策略，然后只调用生产方的 `run()` 一次。预检拒绝或启动方抛出异常时都不会生成 job id 或注册工作；成功返回会直接提交，不再执行其他可能失败的步骤。
- `get(id, caller?)` 和 `list(caller?)` 返回非消费式快照。列表只包含调用方拥有及无 owner 的任务。
- `read(id, caller?)` 消费流任务的唯一游标；对于最终输出任务，则以幂等方式读取终止输出。带 `tapOutput` 泵的生产方，其增量按模型自己的游标从保留环中提供，因此查看者的 `follow` 永远不会从模型那里拿走输出；当该游标滑到保留环的保留窗口之前时，增量以通知 `[some output was dropped from memory; the complete output can be extracted to a file with job_output (extract: true)]` 结尾，除非文本中已经带有生产方自己的丢失通知。流式读取还会返回 `emittedChars`，即到目前为止已产生的输出。
- `follow(id, offsetBytes?, caller?)` 从任意偏移非消费式地读取保留环，并且从不把任务标记为已报告。带泵生产方的环保先被抽取；不带泵的生产方永远不会为查看者被抽取，因此其环中只有模型已读取的内容。
- `kill(id, caller?, reason?)` 在更改状态前调用生产方取消。取消抛出异常时任务保持运行；成功则把状态改为 `stopping`，并将终止交付标记为已报告。
- `wait(id, timeoutMs, caller?, signal?)` 返回终止快照，或在超时时返回存活快照。中止只会停止等待；一旦终止交付已向该等待方提交，终止结果优先。
- `onJobDone(listener)` 观察每条终止记录及其精确 owner。监听器抛出的异常和产生的拒绝都会被隔离；系统不会等待监听器工作。
- `onJobsChanged(listener)` 观察可见集合的变化——注册、每一次转入 stopping（包括 teardown 在等待缓慢生产者之前的那一次）、结算、提升（promotion）、已结算前台记录的保留移除、owner 销毁时的移除，以及服务销毁提交的清空——只携带集合发生变化的那个 owner，或在无主任务变化、因而每个调用方的集合都随之变化时携带 `undefined`。它按 owner 分粒度，因为移除是任何逐任务记录都无法表达的变化；它也不是 `onJobDone` 的超集：它不含任何投递含义，也不把任何东西标为已上报。注册绑定的是调用方 fiber，因此挂在注册表之外的观察者仍能收到销毁时的清空。
- `attachController(name)` 在其 effect 生命周期内声明任务控制器。当没有任何已附加的控制器服务于 spec 的所有者时，`start()` 会在生产方执行前失败。
- `promote(id, caller?)` 把前台任务在同一 id 下转为普通后台任务：从此它计入活动任务上限、在结算时宣布完成，并且不再受前台保留约束。幂等。
- `readOutputPage(id, caller, request)` 读取完整输出流（`stdout` 或 `stderr`）的一页，不触碰任何读取游标或通知状态。它校验流、非负的安全整数 `offsetBytes` 以及被钳制到 256 KiB 的正安全整数 `maxBytes`，并对不暴露该流的任务或已无法恢复的偏移抛出异常。
- `extractOutput(id, caller, signal?)` 把到目前为止的完整输出经终端回放归一化写入运行临时目录中的一个私有文本文件：先 stdout，当 stderr 有字节时再写一行 `[stderr]` 和 stderr。它不触碰任何游标，因此可用于运行中的任务并且可以重复执行；中止或写入失败会移除未完成的文件并抛出异常。

这三类注册都是相对于所有者的，因为一个注册表要服务进程内的每一套组合。从不带 scope 的上下文注册的控制器或监听器服务于每个所有者；在某套 agent 组合的 scope 下注册的，则恰好服务于在该组合下组合出的 agent。因此，未加载任何控制器的组合无法借另一套组合的控制工具启动后台工作，而一次结算也只会通知其所有者所属组合注册的监听器。

有 owner 的访问会比较任务的 `SessionId` 与调用方。`bash-1` 等 id 可预测，因此这道隔离是安全边界。无 owner 的任务向调用方开放，并持续到服务 dispose（资源释放）为止。

以 `foreground: true` 启动的任务是一条前台命令的记录，查看者在其工具调用运行期间跟随它。它从不计入活动任务上限，并且在保持前台期间从不被宣布；变更观察者和等待方仍会看到它的结算。结算之后它被保留在一个有界的逐 owner 上限之下，以便其完整输出仍可读取；`list()` 会带上 `foreground: true` 返回它，供模型侧 `job_list` 等消费方据此过滤。其快照携带启动时的 `toolCall` 与 `cwd`，以及结算时从结果记录的 `exitCode` 与 `signal`。

`outputLimitBytes` 是生产方拥有的模型呈现策略，会原样携带到快照中。控制器在添加状态或通知元数据后应用它；注册表不会重写生产方输出，也不会为省略此字段的生产方虚构默认值。

实现还必须兑现约定的生命周期语义：注册的存续期长于生产方 fiber 与控制器 fiber，owner 释放和服务释放会取消仍在运行的工作并等待守约的生产方，结算遵循首次结果优先（一条终止记录、一轮异常受到隔离的监听器通知，然后释放等待方）。

参见[任务类型目录](../../../docs/subsystems/jobs.md)、[运行时 Agent Note](../../../.agents/notes/implemented/architecture/2026-06-20-generic-long-running-tool-runtime.md)和 [seam Agent Note](../../../.agents/notes/implemented/architecture/2026-07-26-job-registry-seam.md)。

## 模型体验

通过生产方插件和 [`dsh-tool-jobs`](../tool-jobs/README.md) 间接影响；它们会渲染 job id、输出、状态、取消和完成通知。

#### KV Cache 影响

不会直接导致 KV Cache 失效；请求前缀变更由上述消费方负责。

## 已知限制与暂缓事项

- **约定是进程内的**：`JobStart.run()` 传入回调和确切的 `Agent` 对象；持久化或跨进程后端必须先重塑身份、重启、所有权与观察语义，才能实现此 seam。
