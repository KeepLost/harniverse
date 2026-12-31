# @deepseek-ai/dsh-jobs-local

[English](README.md) | 中文

[`@deepseek-ai/dsh-jobs`](../jobs/README.md) 注册表约定的进程本地实现：`LocalJobRegistry` 把每条记录保存在内存中，按 kind 签发 `<kind>-N` id，并且只交出全新快照，从不交出实时状态。作为插件加载后即注册为 `ctx.jobs`。

## 准入

`maxConcurrentJobsPerOwner` 必须是正的安全整数，默认值为 `10`。调用生产方之前，`start()` 会统计确切 owner 的 `running` 与 `stopping` 记录；所有无 owner 任务共享另一个独立的服务级桶。终止历史不占用容量，处于 `stopping` 的任务只有在生产方 `done` 结算后才释放名额。一条前台记录（`foreground: true`）从不计数，也从不被拒绝；它仍然需要一个为其服务的控制器。

达到容量时，`start()` 会在生产方执行和 id 分配前失败；错误会给出上限，并告诉模型使用 `job_kill`、等待任务完全停稳后再重试。注册表不会排队或抢占任务，也不会维护第二份可变计数。

## 生命周期

任务属于其所有者和后端，而不是生产方工具 fiber，因此重载生产方或控制器不会停止任务。某个所有者的第一个任务会把一个会被等待的 effect 附加到对应 `Agent` 对象的 scope 上。所有者的 dispose（资源释放）会取消该对象的任务，等待生产方完全停稳，并移除其快照；复用的 agent（智能体）id 或会话 id 无法重定向旧的清理操作。

服务 dispose 会关闭监听器、取消所有存活任务、等待其记录完成，并从仍存活的所有者 scope 中分离 effect。如果销毁期间的取消操作抛出异常，服务会强制将记录标为失败，并警告工作可能成为孤立工作，而不会死锁。取消操作已返回但 `done` 始终未结算时，系统无法将其与缓慢停止区分开，销毁过程可能因此停滞。

结算遵循首次结算优先原则：最早出现的终止结果（生产方结算、作为 `failed` 隔离处理的 `done` 拒绝，或销毁时的强制失败）只记录一次，随后释放等待方，再只通知监听器一次；各监听器的故障会单独隔离。挂起的等待会在监听器运行前把任务标记为已报告，因此完成报告方不会重复发出通知；销毁时的取消出于同样的理由也会标记：面向正在被销毁的所有者的通知不会有人读到。完成是一次结算最后才宣布的事情，排在记录提交与可见集变更发布之后，因为报告方可能同步开启一个模型轮次，而该结算的其他所有观察者都必须已经看到已结算的记录。

控制器与监听器按注册方所在的 scope 分层，形状与 tools 注册表一致：一次注册归档到其注册上下文的 scope，一次读取则把全局层与所有者的 scope 链求并集。因此一个进程级注册表能逐所有者地回答逐所有者的问题——对自身组合未附加任何控制器的所有者，无论其他组合附加了多少，`start()` 都会拒绝并抛出 `background jobs unavailable: no job controller serves this agent (load @deepseek-ai/dsh-tool-jobs in its composition)`；一次结算也只会抵达其所有者所属组合注册的监听器。

## 输出读取

每个任务保留一个输出保留环，其容量由 `followRingBytes` 约束（正的安全整数，默认 256 KiB），以 JS 字符串单元计量。只有生产方的 `tapOutput` 泵向环中供给：`read()` 与 `follow()` 在切片之前先抽取泵，每次调用最多 128 个块。不带泵的生产方永远不会为查看者被抽取——其环中只有模型读取的内容——并把消费式的 `readOutput` 留给模型。

对于带泵的生产方，`read()` 按模型自己的逐记录游标从环中提供增量，因此无论多少查看者轮询 `follow()`，都无法从模型那里拿走输出；`emittedChars` 是抽取之后的环总量。当模型的游标滑到环保留起点之前时，增量是保留窗口，其后另起一行跟随 `[some output was dropped from memory; the complete output can be extracted to a file with job_output (extract: true)]`。当窗口中已经包含 `[some output was dropped from memory`（生产方自己的丢失通知）时，不再添加该通知。

`follow(id, offsetBytes?, caller?)` 抽取带泵生产方的环，并返回从调用方偏移开始的窗口与任务快照；它从不消费输出，也从不把任务标记为已报告。

## 前台任务

以 `foreground: true` 启动的任务是一条前台命令的记录。它的结算会记录结果、释放等待方并通知变更观察者，但跳过完成监听器。快照携带 `foreground: true`、`toolCall`、`cwd` 以及从结果记录的 `exitCode` / `signal`；`list()` 会返回这些记录，模型侧的 `job_list` 与 UI 依据快照标志进行过滤。

已结算的前台记录会被保留，以便其完整输出仍可读取，每个确切 owner 最多 50 条（无 owner 桶算作一个 owner）。当一次结算超出该上限时，按 `finishedAt`、再按 `startedAt` 最旧的已结算前台记录会在同一次变更通知之下被删除。存活的前台记录永远不会被裁剪。

`promote(id, caller?)` 经过访问检查并且幂等。它在同一 id 下清除该标志并通知变更观察者；从此该记录计入上限、在结算时被宣布，并且永远不会作为前台记录被裁剪。

## 分页输出

`readOutputPage(id, caller, request)` 先检查访问，然后校验 `stream`（`stdout` 或 `stderr`）、非负的安全整数 `offsetBytes` 以及被钳制到 256 KiB 的正安全整数 `maxBytes`。当生产方的 `outputStreams()` 未暴露该流时，它抛出 `job <id> exposes no paged <stream> output`；随后委托给该流，并且对于生产方已无法恢复的页抛出 `output before byte <offset> of job <id> is no longer available`。

`extractOutput(id, caller, signal?)` 要求有分页的 `stdout`。它以独占创建、模式 `0o600` 写入一个文件 `<run temp dir>/dsh-job-output-<16 位十六进制>.txt`，其中运行临时目录由 `resolveRunTempDir()` 给出，并且每个注册表只解析一次。它从偏移 0 起以连续的 256 KiB 页流经终端回放归一化器——先 stdout，当 stderr 有任何字节时再写一行 `[stderr]` 和归一化后的 stderr 页——并解析为 `{ path, bytes, lines }`，即写入的 UTF-8 字节数与文件中的换行数。被中止的 `signal` 或写入失败会移除未完成的文件并拒绝。

`src/normalize.ts` 中的归一化器是一个纯粹的流式变换，处理文本块并为未终止的行保留进位。对每一行，它移除 ANSI 转义序列（CSI、以 BEL 或 `ESC \` 结束的 OSC，以及其他 `ESC` 序列，包括在该行末尾处被截断的序列），只保留最后一个回车之后的帧，同时把 CRLF 视为换行，把每个退格解析为移除前一个字符，丢弃响铃符，并让其他所有字符通过；换行被保留，最终为空的行保持为空。

## 归档准入

注册表合并 `workspace/session-activity` 的 `job` 家族：owner 的 `running` 与 `stopping` 任务会占住其会话，直接归档该会话即被拒绝，并携带逐任务 id 与 label 的活动条目。`workspace/session-stop` 归档通过与人工两步停止相同的 `kill()` 路径（`{ reason: 'session archived', reported: false }`）杀死这些任务，owner 的完成通知因此保留；单个 kill 失败只记录日志，其余任务照常终止。

## 模型体验

通过生产方插件和 [`dsh-tool-jobs`](../tool-jobs/README.md) 间接影响；它们会呈现 job id、输出（包括注册表的环保留丢失通知）、状态、取消和完成通知。

#### KV Cache 影响

不会直接导致 KV Cache 失效；请求前缀变更由上述消费方负责。

## 已知限制与暂缓事项

- **任务只存在于进程本地**：记录会随 harness 进程终止而消失；持久或跨重启执行需要一个单独实现该 seam 的后端。
- **静默无效的取消可能使销毁过程停滞并持续占用容量**：如果 `cancel` 返回后始终未结算 `done`，注册表就无法将其与缓慢停止区分开；该任务会在服务剩余生命周期内持续占用一个桶名额，只有显式抛出异常才能安全地强制标为失败。
- **环保留偏移计数的是字符串单元而非字节**：尽管线上字段以 `*Bytes` 命名，`follow()` 的偏移与 `emittedChars` 都是 JS 字符串长度；请把它们当作不透明游标，而不是 UTF-8 长度。
- **作业标识随进程重启** — 有属主的标识按属主会话在整个进程内计数，因此重建的注册表或恢复时重建的 Agent 永远不会重新签发会话已见过的标识，但在新进程中恢复的会话会重新开始序列；无属主作业按注册表计数，过期标识最多别名到无属主作业，而任何调用方本来就能读取它。
