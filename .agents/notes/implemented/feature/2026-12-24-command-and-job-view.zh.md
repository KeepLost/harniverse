# Agent Note: 命令与其后台任务是同一条可观察记录，并保有完整输出

Status: implemented

[English](2026-12-24-command-and-job-view.md) | 中文

- Date: 2026-12-24
- Scope: `@deepseek-ai/dsh-subprocess-local`、`@deepseek-ai/dsh-shell`、`@deepseek-ai/dsh-bash-local`、`@deepseek-ai/dsh-pwsh-local`、`@deepseek-ai/dsh-tool-bash`、`@deepseek-ai/dsh-tool-pwsh`、`@deepseek-ai/dsh-jobs`、`@deepseek-ai/dsh-jobs-local`、`@deepseek-ai/dsh-tool-jobs`、`@deepseek-ai/dsh-host-apiproxy`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-tool`、`@deepseek-ai/dsh-client-ui-jobs`、`@deepseek-ai/dsh-client-ui-layout`
- PR: pending (this note ships with the change)

## Problem

- **人无法干净地阅读和复制一条命令及其输出。** 折叠的 `bash` 行显示的是模型写的 description；展开后命令是单行省略号，拖选时会把 `$` 提示符一起选进去。命令运行期间，卡片不显示任何输出，也没有停止入口。
- **界面抢走模型的输出。** [`dsh-jobs-local`](../../../../packages/jobs/jobs-local/README.md) 用生产方唯一的消费式 `readOutput` 游标填充任务的 follow ring，于是每一次 `jobs.follow` 轮询都搬走了模型下一次 `job_output` 再也读不到的输出，而空读只返回 `(no new output)`。
- **超出调用时长的命令显示为已结束。** 超时转后台的结果按前台已完成呈现，它变成的后台任务换了一个新 id，页头列表里已结束的行也无法再展开。
- **完整输出丢失。** [`dsh-subprocess-local`](../../../../packages/subprocess/subprocess-local/README.md) 在流的落盘文件超过 `maxSpillBytes` 时将其删除，只留内存尾部，于是一次漫长的构建过后什么都不剩。
- **完成通知重复命令。** 通知正文带着整条命令，而 transcript 里没有从通知到其所报任务的结构化关联。

## Decision

### 每个进程一条记录，从启动到结束

[`dsh-tool-bash`](../../../../packages/shell/tool-bash/README.md) 在执行器交出活进程的那一刻，通过 [`ShellExecRequest`](../../../../docs/subsystems/shell.md) 新增的 `onProcess` 观察器，用 `ctx.jobs.start()` 登记前台命令：`{ kind: 'bash', label: <command>, owner, foreground: true, toolCall: { callId }, cwd }`。这条记录不计入每个 owner 的任务上限，保持前台期间永不通告，不进入 `job_list`，结束后予以保留——每个 owner 至多 50 条已结束的前台记录——因此其完整输出始终可读。注册表拒绝时记录一次日志，命令照常无登记运行；命令的结果永不依赖它的记录。

显式 `timeoutMs` 到期时，工具通过 `JobRegistry.promote` 提升这条记录，而不是再登记第二个任务，因此查看方跟随的 id 就是模型收集的 id。[`dsh-tool-pwsh`](../../../../packages/shell/tool-pwsh/README.md) 同步实现了这两条路径。`bash` 结果在 `output.presentationMeta` 中持久化网页客户端回读所需的事实——后台或提升结果为 `{ jobId }`，被人停止的结果为 `{ stopped: true }`，其余为 `null`——卡片、通知行与任务列表因此无需解析文本即可互相关联。字面类型见[任务子系统页](../../../../docs/subsystems/jobs.md)。

### ring 由分接驱动，而不是模型的游标

[`ShellProcess`](../../../../docs/subsystems/shell.md) 在消费式 `readOutput()` 之外新增了不消费的 `tapOutput()` 泵，`JobHooks` 把它带给注册表。ring 只由这个泵填充，`read()` 在模型自己的游标处从 ring 中取出模型的增量，因此无论多少查看方轮询 `follow()`，都不会从模型那里拿走任何输出。没有分接的生产方保持单消费者读取：注册表永不为查看方去泵它。当模型的游标滑出保留窗口之前时，增量末尾附一条丢失提示，指明 `job_output (extract: true)` 是找回路径。异步启动进程的执行器（沙箱）较晚才交出句柄，在句柄存在之前 `tapOutput` 返回 `undefined`，此时注册表对该生产方回退到消费式读取。

### 离开内存的字节一个不丢

[`dsh-subprocess-local`](../../../../packages/subprocess/subprocess-local/README.md) 照旧保留内存尾部，其余溢出到每进程私有目录下的文件。`maxSpillBytes` 现在约束的是单个文件：到达上限的流转入下一个文件，所有落盘路径按字节顺序上报。每条已收集的流都可以经 `readPage(offset, budget)` 整体分页，由内存尾部或覆盖该偏移的落盘文件提供，且分页永不切断多字节字符。该目录位于 [`dsh-home-paths`](../../../../packages/util/home-paths/README.md) 指定的运行临时目录之下，系统临时目录不可写时回退到 `$DSH_HOME/tmp`。

### 模型提取；查看方分页

`job_output` 新增 `extract: true`。`JobRegistry.extractOutput` 把任务截至当前的完整输出流式送过 [`normalize.ts`](../../../../packages/jobs/jobs-local/src/normalize.ts) 中的终端重放归一化器——回车覆写只保留最后一帧，剔除 ANSI 转义序列，解析退格——写入运行临时目录下仅属主可读的一个文本文件，并返回其路径、字节长度和行数。它不触碰任何游标，因此对运行中的任务同样可用，且可重复调用；模型随后用不受围栏限制的 `read` 分页读取该文件。空读陈述事实与下一步：距上次读取过了多久、任务已输出多少、以及 `wait: true` 可阻塞等待更多。完成通知为 `background job <id> finished [status: ...].`；其消息来源带有 `subject: { kind: 'job', id }`，而"用 `job_output` 收集输出"的指引放在系统提示里。

[`dsh-host-apiproxy`](../../../../packages/host/apiproxy/README.md) 暴露 `jobs.output.read`（`harniverse.operate`；以整流字节坐标分页，每页至多 256 KiB）与 `artifacts.read`（`harniverse.observe`；按 artifact 定位符分页读取被接管的工具结果，每页至多 50,000 字符）。`JobView` 携带 `foreground`、`toolCall`、`cwd`、`exitCode` 与 `signal`。

### 客户端用同一套进程语汇呈现

[`TerminalBlock`](../../../../packages/client/ui-primitives/README.md) 让提示符、行号、状态与控件不可选中，并提供复制命令、换行、搜索、实时输出与页脚。`bash` 行以命令为主文字并带状态区——运行中显示已用时间，结束后显示退出码与耗时——运行期间显示最近一行输出与"停止"控件，并跟随 `presentationMeta` 指名的任务。人停止时以 `reported: false` 杀掉任务，模型仍会收到完成通知，而该次调用的结果以 `[stopped by the user]` 收尾。被 artifact 存储接管的结果显示模型看到的同一标记与定位符，并带分页查看器；被截断的流列出其落盘文件。提取回执提供复制路径与"打开"控件，后者经可选的 `chatDocumentOpener` 服务把文件放入工作台，没有工作台接下请求时回退到宿主机打开器。

[`dsh-client-ui-jobs`](../../../../packages/client/ui-jobs/README.md) 拥有页头条目、其弹层、固定栏，以及完成通知的带键 transcript 行；页头条目常驻于 `conversation.session.header.utilities`，有任务运行时外圈带旋转圆环。[`dsh-client-ui-layout`](../../../../packages/client/ui-layout/README.md) 在会话与工作台之间求解固定栏——`jobs` 槽位，宽 280 到 480 像素，偏好持久化。视口放不下这一栏时，760 像素及以上变为覆盖层，更低则变为整页；工作台先于该栏让位，这是派生状态，不改它的宽度偏好。

### 实时输出保持轮询

查看方在其行可见期间以自己的游标每 500 ms 轮询一次 `jobs.follow`，行隐藏或任务结束时停止。完整输出按需经 `jobs.output.read` 拉取。

## Alternatives considered

- **经 mux 推送输出并按字节偏移续传。** 它去掉了轮询并做到每块一帧，代价是每个可见行一份订阅、一套跨重连的续传协议，以及给慢消费者的缺口提示。方案里点名了它，但没有实现。在 ring 由分接驱动之后，对不消费的 ring 做 500 ms 轮询同样正确，每个可见行至多每秒两个请求，无人观看时不发任何东西。若查看方将来需要低于轮询间隔的延迟，推送仍然可选。
- **沿用之前用消费式 `readOutput` 填充 ring。** 每次查看方读取都会推进唯一的游标，模型下一次就读到空。这个故障在调用点不可见，因此修正必须是结构性的：在生产方上开第二条游标。
- **独立的 `job_extract` 工具。** 它比一个开关更易读，但为一个罕见操作给每份提示增加一个工具。`job_output (extract: true)` 保持工具数量不变，并复用读取已有的 id、围栏与状态行。
- **仅在提升时才登记前台命令。** 运行中的前台命令将无人观察，实时输出与人工停止都需要注册表之外的第二套机制，而且提升后的任务仍会换新 id。启动即登记，让这条记录成为卡片、查看器与提升后任务的唯一来源。
- **把前台记录计入每个 owner 的任务上限。** 同一会话中十条前台命令就会挡住第十一条，上限拒绝还会让一条命令因为与它无关的原因失败或失去登记。前台工作受运行它的工具调用约束，因此记录豁免。
- **调大落盘上限。** 更大的单个文件只是推迟丢失。按文件滚动让每个文件保持有界，并使任意长度的完整流都可找回。
- **在客户端解析通知文本。** 通知正文面向模型并受 `outputLimitBytes` 封顶，客户端解析会与截断竞争。消息来源上的 `subject` 与结果上的 `presentationMeta` 把 id 当作数据传递。
- **固定栏放不下时用模态抽屉。** 盖在会话上的抽屉会遮住人固定它是为了看的那份输出。于是该栏改为非模态覆盖层或整页。

## Consequences

### 同一 PR 内的评审修正

组装页面的 owner 评审推动了五处细化，全部在真实浏览器通道验证过。折叠的 bash 行不再展示任何输入与输出——只有 Bash 标题、模型描述与状态区；命令及其输出在展开后呈现，取代本笔记原先"折叠行命令优先"的设计。展开后的终端 banner 不再以省略号截断命令：过长的行在 banner 钉住控件下方自己的横向通道里滚动（`TerminalBlock`）。披露箭头的悬停预览朝右（">"），只有展开后才朝下（"v"），覆盖 `DisclosureRow`、bash 行与技能行。图钉图标改为斜向图钉，替换 CJK 置顶标记。产物根或叶子缺失时 spill 读取以 `complete output is no longer available ...` 拒绝而非原始 errno，完整输出查看器因此陈述清理事实而非打印 ENOENT。

- **前台命令消耗任务 id。** 每条前台 `bash` 命令占用一个 `bash-N` id，因此后台任务的 id 取决于它之前运行了多少条前台命令。id 是不透明句柄，没有持久格式记录它们，但打印 id 的已录制夹具会随计数变化。
- **已结束的前台记录被保留。** 每个 owner 至多 50 条连同其磁盘上的完整输出留在注册表中，因此长会话保持有界的内存与无界的落盘文件。
- **运行时不删除落盘文件。** 任意长度的完整输出都得以保留，而临时根目录会一直增长，直到外部清理；崩溃会留下它的文件。
- **没有分接的生产方仍是单消费者。** 持久 shell 变体、terminal 发送与 subagent 任务只暴露 `readOutput`，模型与查看方在它们上面共用一条游标。
- **ring 偏移按字符串单元计数。** `follow()` 的偏移与 `emittedChars` 是 JS 字符串长度，尽管线上把它们命名为 `*Bytes`；它们是不透明游标，不是 UTF-8 长度。
- **提示条只观察一个会话。** 任务在另一个会话为当前会话时结束，不会弹出提示条；它的行仍会更新。
- **换来的。** 人可以阅读、复制、跟随并停止任何命令；模型不再把输出丢给查看方；长输出可以提取成文件而不是丢失；超时提升让卡片、列表与模型的收集共用同一个 id。

## Testing

- [`subprocess-local`](../../../../packages/subprocess/subprocess-local/README.md) 固定了单文件上限处的滚转、跨内存尾部与落盘文件的分页读取、多字节分页边界与临时目录回退。[`jobs-local`](../../../../packages/jobs/jobs-local/README.md) 固定了面对轮询 `follow()` 的查看方时分接驱动的 ring、模型的私有游标与丢失提示、前台登记、已结束保留上限、同 id 的 `promote`，以及归一化器回车、退格与多字节情形下的 `extractOutput`。
- [`tool-bash`](../../../../packages/shell/tool-bash/README.md) 与 [`tool-pwsh`](../../../../packages/shell/tool-pwsh/README.md) 固定了前台记录、停止标记、保 id 的提升、落盘路径列表与 `presentationMeta`；[`tool-jobs`](../../../../packages/jobs/tool-jobs/README.md) 固定了 `extract`、三种有信息量的空读、带 `subject` 的缩短通知，以及 `job_list` 对前台记录的过滤。[`dsh-host-apiproxy`](../../../../packages/host/apiproxy/README.md) 固定了 `JobView` 投影与两个分页读取。
- 客户端套件固定了不可选中的提示符、复制命令、命令优先的行与状态区、实时跟随、页头条目与圆环、弹层、固定与取消固定、通知行，以及 1920、1440 与 1280 像素下的分栏求解。`examples/acp-agent` 下的无密钥快照已按系统提示与结果文本重新录制，web 车道的 aria 黄金快照已按常驻条目与命令优先的行重新录制；[`background-job-list.e2e.ts`](../../../../apps/web/tests/background-job-list.e2e.ts) 与 [`job-follow-stop.e2e.ts`](../../../../apps/web/tests/job-follow-stop.e2e.ts) 驱动一个真实后台任务走完跟随与确认停止。
- 未覆盖：提供方对缩短通知的反应、跟随过程中的重连，以及两个查看方争抢同一任务的"停止"控件。
