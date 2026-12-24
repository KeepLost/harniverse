# @deepseek-ai/dsh-subprocess-local

[English](README.md) | 中文

[`@deepseek-ai/dsh-subprocess`](../subprocess/README.md) seam 的本地 Service Provider。`LocalSubprocessRuntime` 解析本地可执行文件，以显式 stdio spawn 普通 detached 进程树，并通过 `node-pty` 加平台进程检查实现终端进程。该实现没有任何配置：每项处置方式、限制、终端尺寸、宽限期与目录都来自调用方能力 seam（[`dsh-bash-local`](../../shell/bash-local/README.md)、[`dsh-lsp-stdio`](../../lsp/lsp-stdio/README.md) 和 [`dsh-terminal-bash`](../../terminal/terminal-bash/README.md)）。Windows 上非终端子进程以隐藏控制台窗口的方式启动，后台命令不会抢占焦点。

## 行为

- **以适合平台的方式发送信号的 detached 进程树**：POSIX 子进程使用 `detached` spawn（拥有独立进程组），信号以负 pgid 发送并以直接子进程作为回退；Windows 通过 `taskkill /PID <pid> /T /F` 终止进程树。`terminate()`（句柄唯一的终止操作）先发送 SIGTERM，经过 spec 的宽限期后再发送 SIGKILL（沿用 OpenCode 的升级策略；流水线与子 shell 会随父进程一起结束），进程树消亡后为空操作；`waitForExit()` 轮询整棵进程树的存活状态，使消费方的拆卸能确认真正的完全停稳。组长进程退出后，仍然打开的管道也只获得同样有界的排空宽限期，因此存活的后代进程无法无限期地拖住结果不结算。系统会容忍 ESRCH；重新指定父进程并脱离该组的 daemon 仍可能存活。
- **按流划分的处置方式**：`'pipe'` 把原始流原样交给调用方（协议分帧仍归消费方所有）；`'inherit'` 直通父进程的描述符；收集模式（collect）在输出超过上限后于内存中保留尾部（错误与结果通常聚集在末尾，沿用 pi/OpenCode 的理由），并在配置了 spill 上限时把完整流写入 spill 文件；省略 `spill` 则只保留用于诊断的尾部。该上限约束的是单个 spill 文件：某条流达到上限后会滚动到下一个文件，因此离开内存尾部的每个字节都能从 spill 文件恢复，不会有任何丢弃。spill 文件在结算时封存，最终关闭失败时不公布该流的 spill 路径，以免声称存在不完整的文件。spill 是尽力而为：当 spill 文件无法打开或追加（每进程目录被临时文件清理工具删除、`EACCES`、`EMFILE`、`ENOSPC`）时，收集器丢弃不完整的那个文件，通过插件 logger 记录一条 `error`，并继续收集内存尾部，因此结果带截断标记且没有 spill 路径——收集运行在流的 `'data'` 监听器内，抛出的错误会杀死宿主进程。已经完成的文件留在磁盘上，仍可逐页读取。spill 文件权限为 `0600`、名称随机，位于运行时临时根目录下按需创建、权限为 `0700` 的每进程目录中：该根目录为 OS 临时目录，无法在其中创建私有目录时则为 harness home 下的 `tmp`。
- **环境基底 + 显式合并**：默认基底（`ambientEnv: 'scrubbed'`）以 `process.env` 为基础，移除所有环境中已有的 `DSH_*` 名称和全部代理变量名；用户的凭据、令牌与密码原样透传，与交互式 shell 中完全一致，因为 harness 运行的任何东西都不做脱敏。spec 的显式 `env` 在该基底之上合并且不做命名空间校验，因此有意提供的凭据或当前 `DSH_*` 事实会胜出，而陈旧的嵌套 harness 身份无法从环境中隐式漏入。面向模型的 shell（bash/pwsh 执行器与面向模型的 PTY）在任何沙箱模式下则从 `'full'` 起步并首先合并 `dshEnvTombstones()`：其子进程继承用户的凭据与代理，只有受管的 `DSH_*` 命名空间不含继承值（见[仅显示侧隐藏 Agent Note](../../../.agents/notes/implemented/feature/2026-12-03-display-only-credential-concealment.md)）。提供的 stdin 会被写入后关闭；否则 fd 0 指向 `/dev/null`。参见 [stdin/env Agent Note](../../../.agents/notes/implemented/architecture/2026-06-30-bash-stdin-env-trusted-plugin-api.md)、[受管环境 Agent Note](../../../.agents/notes/implemented/feature/2026-07-10-agent-session-identity-and-log-location.md)与[未脱敏子进程环境 Agent Note](../../../.agents/notes/implemented/architecture/2026-12-15-unredacted-child-environments.md)。
- **基于偏移量的读取**：收集模式的读取器按完整流的字节坐标返回增量；服务自身从不持有游标，因此消费方自有的游标（bash 的后台读取路径）与完整流重读可以共存，结算前后皆然。每个读取器还可对已观察到的完整流分页读取：`totalBytes()` 是其到目前为止的长度，`readPage(offset, budget)` 在偏移位于内存尾部之内时从尾部读取，在此之前则从覆盖该偏移的 spill 文件读取，没有完好的 spill 文件覆盖该偏移时返回 `null`。未到达流末尾的页在预算内最后一个换行符之后停止，没有换行符时停在字符边界，因此绝不会拆开多字节字符。
- **可执行文件查找**：`resolveExecutable` 检查绝对文件，或根据平台可执行文件扩展名在清理后的有效 PATH 中搜索；含分隔符的相对路径在该 seam 处被拒绝，相对 PATH 条目从宿主进程 cwd 解析。
- **终端进程所有权**：`spawnTerminal` 以 `spec.term`（默认 `'dumb'`）作为终端名分配 `node-pty`，而 node-pty 正是用它作为子进程的 `TERM` 发布——它会覆盖 `spec.env` 中的任何 `TERM`，因此决定终端能力的是 seam 字段。它桥接 UTF-8 终端文本，检查当前前台进程组并向其发送信号，还会公开一项须等待的终止操作，在终止顶层 shell 前后清理后代进程。每次前台检查只读取一次进程表，并从这一次观察中保留精确身份，因此一次轮询的开销与运行中命令派生的后代数量无关；而每个信号在发出时重新读取最窄的单身份存活源，过期的观察永远无法把原始进程的信号交给被复用的 pid。Linux 还会在 POSIX 会话 leader 退出后枚举该会话。因此，之前观察到的 macOS 后代以及同会话 Linux 成员在重新设定父进程后仍受围栏保护，pid/start 身份则防止清理跟随 PID 复用。在 Windows 上，基于 koffi 的检查器仅在表问题时枚举 Toolhelp32 进程行——存活判断在那里是按句柄的检查——以 `GetProcessTimes` 创建身份围栏保护存活判断与 taskkill 信号发送，并在 node-pty 遗漏退出事件时验证 shell 已消失。上层 PTY 后端负责提示符就绪、缓冲区与面向模型的操作。
- **先终止再等待退出的 dispose（资源释放）**：服务保留存活句柄，使自身的 dispose 能对每个仍在运行的进程树执行升级并等待其退出；完全停稳与 spawn 失败的句柄会在整棵进程树或 terminal session 清理完成后离开存活集合。
- **同步宿主退出最终清理**：服务 effect 仍有效时，Node `exit` listener 会强制终止同一组存活集合中仍存在的每棵普通进程树和可观察 terminal session。这些仅供本地实现使用的操作会向受管 POSIX 进程组发送 SIGKILL、在 Windows 运行 `taskkill /T /F`，并在终止 PTY root 前后同步向已捕获及当前可观察的 terminal 身份发送信号；它们不会创建 Promise 或 timer，不改变宿主退出码与诊断，会分别包含每个目标的失败，也不会声称已经完全停稳。正常 dispose 仍使用上面的须等待温和路径。参见[宿主退出清理决策](../../../.agents/notes/implemented/bug-fix/2026-08-11-synchronous-subprocess-exit-cleanup.md)。

Windows 进程树终止以大小写不敏感的方式解析 `SystemRoot`，通过绝对路径调用其 `System32\taskkill.exe`，不依赖当前目录或 `PATH`。这适用于普通子进程、终端检查与同步宿主退出清理。缺失或非绝对路径的 `SystemRoot` 不会回退到可执行文件查找。

## 模型体验

通过 Consumer 间接影响（目前是 `dsh-tool-bash` 背后的 bash 执行器家族）；进程输出与生命周期面向模型的全部渲染归 Consumer 所有。

#### KV Cache 影响

不会直接导致 KV Cache 失效；请求前缀变更由上述消费方负责。

## 已知限制与暂缓事项
- **混合解码是行粒度且流级的**：遗留行经单一遗留列表（主机 OEM 后 ANSI，或子进程 locale）解码；行首字节是与 UTF-8 续字节区间重叠的遗留前导时按整行判定，控制台与 ANSI 代码页不同的流在块极小的边界情况下首行可能解码错误。GB18030 4 字节序列绝不会跨返回的 `nextOffset`（整窗口解码），但不完整的遗留尾部会保留到更多字节或流结束之后。


- **Windows 进程树支持仅为尽力而为**：终止经由 `taskkill /PID <pid> /T /F` 完成，所有结果都被就地吸收，不向外抛出（进程树已不存在、竞态、二进制缺失），存活探测则回退到直接子进程边界。
- **Windows 终端信号是控制台级的**：SIGINT 以 `\x03` Ctrl-C 输入写入投递；SIGTSTP 与 SIGHUP 不可用。TERM→KILL 拆卸使用身份围栏保护的 `taskkill /T`；在声明平台验证前，原生 Windows CI 必须覆盖 ConPTY、Toolhelp32、Ctrl-C、taskkill 升级与 node-pty 退出事件缺失。
- **守护化的终端后代仍可能逃出可观察边界**：在 macOS 上，子进程如果在任何前台检查快照之前重新设定父进程，将无法再从 `node-pty` 根进程发现；在 Linux 上，调用 `setsid` 的子进程会同时离开进程树与自有终端会话。本地提供方不会新增持续进程表监视器。
- **进程内清理要求退出阶段仍能执行 JavaScript**：直接 `process.exit()`、默认未捕获异常和默认未处理 rejection 会发出 Node 同步 `exit` 事件。未安装 handler 时，`SIGTERM`、`SIGINT` 或 `SIGHUP` 的默认 OS 处置不会发出该事件；应用只有安装执行正常 dispose 或调用 `process.exit()` 的 handler 才能覆盖这些信号。`SIGKILL`、fatal OOM、`process.abort()`、native crash、断电，以及任何无法运行 JavaScript 的故障，都需要外部 supervisor、容器 init 或等价的 OS 所有者负责。
- **不会删除已完成的 spill 文件**：完整输出恢复文件（每个都以 spill 上限为界）以及每个进程的私有 spill 目录会在运行时临时根目录下累积，直到外部机制进行清理；spill 失败后丢弃的文件会立即尝试删除，但清理失败可能留下一个以上限为界的文件。
- **被删除的 spill 目录不会重建**：每进程私有目录只创建一次；被外部清理工具删除后，该进程内之后的每次 spill 都降级为内存尾部并记录一条 `error`，直到宿主重启。在 `ENOENT` 时重新创建一个新的随机目录是待办工作。

原始进程处理位于 `src/spawn.ts`；`src/index.ts` 负责服务接线。
