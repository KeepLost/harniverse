# @deepseek-ai/dsh-bash-local

[English](README.md) | 中文

`@deepseek-ai/dsh-shell` 执行器 seam 的本地 Service Provider，构建在 [`@deepseek-ai/dsh-subprocess`](../../subprocess/subprocess/README.md) 服务之上：`LocalBashExecutor` 每次调用都通过 `ctx.subprocess` 把宿主默认 POSIX shell（macOS 上为 `/bin/zsh -c <command>`，其他平台为 `bash -c <command>`）作为受管进程组 spawn，并负责命令默认值补全与上限、超时与取消分类、适合模型的终端环境，以及后台读取时面向模型的 stdout/stderr 合并。以 spill 文件兜底的有界输出、环境基底、kill 升级和 dispose（资源释放）等进程组机制则由 subprocess 服务负责。

包根目录导出默认与具名的 `LocalBashExecutor` 插件及其 `Config`。

## 配置

```yaml
- id: bash
  name: '@deepseek-ai/dsh-bash-local'
  config:
    cwd: /path/to/workspace   # default: process.cwd()
    timeoutMs: 60000           # default foreground timeout
    maxTimeoutMs: 600000       # cap for per-call overrides
    maxOutputBytes: 64000      # per-stream in-memory cap; overflow spills to disk
    maxSpillBytes: 67108864    # per-stream cap for ONE spill file; a longer stream rolls to further files
    graceMs: 3000              # kill escalation and post-exit pipe-drain grace
```

## 行为

- **每次调用都 spawn，不保留 shell 状态**：每次调用都启动新的命令 shell 进程；macOS 使用 `/bin/zsh -c`，其他 POSIX 宿主使用 `bash -c`。调用之间不共享 shell 状态。
- **组装条目是一层，而不是最终值**：当组装中存在 settings 提供方时，本执行器以上面的条目为 base 注册该能力的 [`bash` 命名空间](../shell/README.md)，因此 `settings.yaml` 中的用户段会叠加其上，下一条命令即按新预算运行。schema 无法判定的值（正有限、`graceMs` 的定时器上界）会在写入时被拒绝，运行中的执行器保持它最后一份可用的段；没有提供方、或提供方脱离之后，运行的就是组装条目。
- **主机工作目录回退止步于主机**：`resolve()` 仅在本地执行世界里用 `config.cwd`（否则 `process.cwd()`）补全缺失的 `workdir`；当挂载的 subprocess 提供方声明 `locality: 'remote'` 时，缺少自身 workdir 的请求会直接失败——主机目录在那个世界里不指向任何目录。
- **在受管进程组之上应用配置预算**：`resolve()` 从配置补全 `workdir`／`timeoutMs`／`stdoutMaxBytes`，`timeoutLimits()` 从当前生效配置或 settings 段暴露 `{ defaultMs: config.timeoutMs, maxMs: config.maxTimeoutMs }`，每次 spawn 都向服务传入显式的字节上限、单个文件的 spill 上限与 `graceMs`。该宽限期须为正有限值，且不得大于 [`MAX_TIMER_DELAY_MS`](../../util/timeout/README.md)，这样 Node 就能用一个定时器表示它。进程组终止、退出后管道排空、尾部保留与滚动 spill 文件——`maxSpillBytes` 约束的是单个文件，因此更长的流会滚动到下一个文件，不会有任何丢弃——是 [`dsh-subprocess-local`](../../subprocess/subprocess-local/README.md) 的机制。前台 `ShellExecRequest.stdoutMaxBytes` 可为某个受信任调用方提高单次 stdout 捕获预算；stderr 和后台运行仍使用 `maxOutputBytes`。
- **超时与取消分类**：`run()` 通过同一个 deadline 把经配置钳位的超时与调用方的信号融合；只有执行器自身的超时报告 `timedOut`，上游取消报告 `aborted`，自身因信号终止的命令两者皆不报告（见[超时库 Agent Note](../../../.agents/notes/implemented/architecture/2026-07-06-timeout-deadline-library.md)）。
- **适合模型的终端环境**：`NO_COLOR=1 TERM=dumb PAGER=cat GIT_PAGER=cat` 防止分页器与 ANSI 颜色破坏结果。这些值作为普通 env 合并叠在 harness 完整的环境基底之上：无论是否受限，每条命令都像交互式 shell 那样继承用户的凭据、代理与工具链变量（`ambientEnv: 'full'`），仅先通过 `dshEnvTombstones()` 清空受管的 `DSH_*` 命名空间；调用方的显式条目依旧优先。详见 [stdin/env Agent Note](../../../.agents/notes/implemented/architecture/2026-06-30-bash-stdin-env-trusted-plugin-api.md)、[受管环境 Agent Note](../../../.agents/notes/implemented/feature/2026-07-10-agent-session-identity-and-log-location.md) 与[仅显示侧隐藏 Agent Note](../../../.agents/notes/implemented/feature/2026-12-03-display-only-credential-concealment.md)。
- **后台进程**：`start()` 会立即返回活动的 `ShellProcess` 句柄且不应用超时；`readOutput()` 把基于偏移量的 stdout/stderr 读取合并为一条消费式增量，并在存在 stderr 时将其置于 `[stderr]` 标记下。运行中的进程属于 subprocess 服务，可在执行器重载后存活，并在服务 dispose 时被终止且等待退出。job id、所有权、轮询和通知属于通用 [`ctx.jobs` 运行时](../../jobs/jobs/README.md)，工具层会在其中注册该句柄。
- **活动进程句柄**：前台 `run()` 会在 spawn 之后、等待该进程之前，把同一种句柄交给请求的 `onProcess` 观察者；观察者抛出错误只消耗一行 `warn`，既不会使命令失败，也不会让它失去归属。除 `readOutput()` 与 `kill()` 外，每个句柄都暴露一个独立的、非消费式的 `tapOutput()` 游标（与前者使用相同的 stdout/`[stderr]` 合并）、用于分页读取完整 stdout 与 stderr 的 `outputStreams()`（仅当 subprocess 提供方支持该流的分页时该流才存在），且两个游标都会报告每条流的全部 spill 文件（`stdoutSpillPaths`、`stderrSpillPaths`）。spawn 失败提示到达每个游标恰好一次。

## 模型体验

通过 `dsh-tool-bash` 间接影响；该工具会渲染此执行器有界的 stdout/stderr 尾部、后台进程增量、spill 文件路径与基础设施失败。

#### KV Cache 影响

不会直接导致 KV Cache 失效；请求前缀变更由具名消费方负责。

## 已知限制与暂缓事项
- **遗留输出解码绝不改写 `LANG`**：遗留 locale 子进程的非法输出行按其字符集解码；UTF-8、C 或未设置 locale 保持纯 UTF-8（与纯 UTF-8 收集器逐字节一致），混合编码的程序输出在 UTF-8 行上仍为乱码。


- **自身不提供隔离**：此执行器始终以 harness 进程的权限运行命令；需要隔离的部署可以组合 [`dsh-bash-sandbox`](../bash-sandbox/README.md)，每次调用的 allow/deny/ask 策略则属于 `tools/pre-execute`。
- **没有持久 shell 或 PTY**：每次调用都启动新的非登录命令 shell（macOS 上为 `/bin/zsh -c`，其他平台为 `bash -c`）；仅持久化 cwd 与交互式终端会话均继续暂缓，直到真实工作流需要它们。
- **仅支持 POSIX**：macOS 使用 `/bin/zsh`，其他 POSIX 宿主使用 `bash`；不支持 Windows。
- **spawn 失败提示按游标各交付一次**：subprocess 服务不会为从未真正运行的进程缓冲任何输出，因此执行器把 `spawn failed: …` 注入每个游标（`readOutput()` 与 `tapOutput()`）恰好一个增量；丢弃了该增量的读取方无法再恢复它。

- **命令能读到 harness 环境中的凭据**——`echo $SOME_TOKEN` 会打印出值：在任何沙箱模式下，命令都会继承用户的凭据；受限沙箱限制的是子进程能触达什么，而不是它能读到什么。harness 运行的任何东西都不做脱敏——这是所有者的决定，因为被剥掉用户变量的命令不是模型下达的那条命令（见[未脱敏子进程环境 Agent Note](../../../.agents/notes/implemented/architecture/2026-12-15-unredacted-child-environments.md)）。
- spill 保留的注意事项随 [`dsh-subprocess-local`](../../subprocess/subprocess-local/README.md) 记录；这些机制归它所有。
