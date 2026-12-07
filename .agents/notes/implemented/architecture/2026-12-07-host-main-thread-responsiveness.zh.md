# Agent Note: Host 主线程响应性——慢主机握手、更省的页面加载、切片式日志读取与卡顿监测

Status: implemented

[English](2026-12-07-host-main-thread-responsiveness.md) | 中文

## Problem

页面在缓慢或繁忙的 Host 上打开时，有多条彼此独立的失败或卡顿路径，而它们既没有被限定上界，也不可见。触发本决策的报告是：一台内网服务器上页面"连接出问题"，刷新后要一分钟以上才恢复。

- 浏览器的连接握手只有一个硬性的 3 秒期限（`streamOpenTimeoutMs`），覆盖流打开加认证。Host 主线程忙上几秒就会越过该期限，客户端随即指数退避，而后续每次尝试仍只有同样的 3 秒——于是一个需要五到十秒才能应答的 Host 要花一分钟的现实时间才能连上。
- Host 主线程在加载路径上做着可避免的同步工作：插件 bundle 的 Brotli/Gzip 在进程内压缩且只留在内存 map 里，每次重启都要重压一遍；构建出的 shell 资源从不预压缩；会话日志的解码与解析只在累计约 500 ms 工作后、且只在帧边界让出；工作区头行索引是串行的；JSONL `list()` 与 API 代理的 `list` 扇出对每个调用方都重复执行；`installationClosure` 每次调用都重新遍历安装的依赖图。
- token meter 的逐事件监听器每追加一个事件就复制整个会话事件数组：每事件 O(N)，在 30 万事件时实测为每事件 2.3 ms。
- 没有任何东西测量 Host 事件循环被阻塞了多久，所以"页面挂一分钟"这样的报告无法在产品内部归因。
- web 组合包在每个 `dsh web` 进程里都挂载 `client-hmr` 行——bundle 监视、stat 轮询和一条 SSE 路由——空闲部署也不例外。

## Decision

七项彼此独立的改动。每项都留在其所属包内并使用已记录的扩展点；除下文唯一新增的总览字段外，没有新增包、配置 schema 或 wire 路由。

- **慢主机握手**（`@deepseek-ai/dsh-client-connection`、`dsh-client-ui-connection-status`）。一次连接序列的前三次尝试（`slowHostAttempts`）获得 30 秒的打开加认证期限（`slowHostOpenTimeoutMs`），而非普通期限。越过普通期限的尝试会上报新的 `slow` 连接状态而不是被放弃，状态图标把该状态显示为忙碌。慢主机窗口内的重试固定等待一到两秒，而不再收紧。 传输层明确失败的仍立即失败；只有永不应答的承载层才会等满全程。两个键都是带默认值的连接控制器配置，不是面向用户的新设置。
- **更省的页面字节**（`@deepseek-ai/dsh-client-modules`、`dsh-frontend-static`、`apps/web`）。`fillEncoding` 通过按内容寻址的磁盘缓存填充 `br`/`gzip`（系统临时目录下的 `dsh-client-encodings`，以明文 sha1 为键），重启后无需重压即可服务先前压缩过的 bundle。web 构建把每个 JS 与 CSS 资源预压缩为 `.br`/`.gz` 伴随文件；静态前端在伴随文件存在时直接服务，否则在主线程之外异步压缩。
- **更省的列表与索引**（`@deepseek-ai/dsh-workspace`、`dsh-session-persistence-jsonl`、`dsh-apiproxy`）。工作区头行索引以有界并发读取头行（`indexConcurrency`，默认 4），会话的 cwd 只解析一次，并发的索引请求去重。JSONL 后端的首次 `list()` 复用编码检查自己的目录遍历，并发探测会话目录、并发读取头行。API 代理对进行中的持久化 `list` 做 single-flight：被取消的调用方只是停止等待，不会取消其他调用方仍需要的共享工作。
- **切片式会话日志读取**（`dsh-session-persistence-jsonl`）。`ZstdFrameDecoder.decodeSlices` 以不超过 1 MiB 的切片交付明文。恢复读取器解析一个切片后，一旦某切片结束时已超出 16 ms 预算，就让出事件循环并在继续前观察取消；原始产物读取经同一个 `StringDecoder` 走同样的循环，因此多字节字符可能跨越切片边界。损坏的 frame 仍会让整次读取失败，因为 checksum 在该 frame 的最后一个切片校验。`decode()` 仍是同步消费方使用的整帧迭代器。这取代了[恢复流水线笔记](2026-08-05-large-session-jsonl-restore-pipeline.md)记录的帧边界让出。
- **token meter 追赶读取**（`@deepseek-ai/dsh-token-meter`）。逐事件监听器通过 `session.seq` 与 `session.eventAt(seq)` 读取被追加的事件，不再复制 `session.events`。历史条目缺失时抛错，而不是静默少计。
- **事件循环监测**（`@deepseek-ai/dsh-governor`、`dsh-client-ui-governor`）。一个不阻止进程退出的 250 ms 定时器测量自身每次 tick 的迟到量；50 ms 及以上的阻塞记为一次卡顿。`GovernorOverview.hostLoop` 报告最近一分钟内的最长卡顿、累计损失时长以及 100 ms 及以上的卡顿；达到 1 s 的卡顿会即时写入日志；资源选项卡显示摘要与最近五次卡顿。监测只观测——不重启、不击杀、不改配置。
- **启动与空闲开销**（`@deepseek-ai/dsh-app-boot`、`dsh-web-app`）。`installationClosure(anchor)` 在每个进程内对每个安装锚点只计算一次并复用。web 组合包的 patch 在 Host 未以 `DSH_CLIENT_HMR=1` 启动时禁用 `client-hmr` 行，因此 `pnpm run dev:web` 会启用重载链，而空闲部署既不承担 bundle 轮询，也不暴露 `/plugins/events` 路由。

## Alternatives considered

- **对所有连接一律调高 `streamOpenTimeoutMs`。** 不予采纳：行为异常的代理会让每次连接都等满全程。两档期限把普通上界留给常见情形，只在 Host 确实可能繁忙时才花长等待。
- **在 worker 线程中解码会话日志。** 经实测否决。原型 worker 在线程外解码并 `JSON.parse` 一份 55 MiB、15 万事件的日志，再分批回传记录：墙钟 631–794 ms，而主线程上的切片式读取为 313–373 ms；主线程活跃时间 308–451 ms，对比 313–373 ms——结构化克隆反序列化的代价与 `JSON.parse` 相当，因此 worker 能移出主线程的只有解码本身，约 1.4 ms/MiB，不足总量的四分之一。两种方式的最差循环延迟都在 15–48 ms；这是物化 15 万事件时的垃圾回收，而非切片——单个切片最长写入实测 1.6 ms。仅解码的原型印证了其余部分（墙钟 458–484 ms，主线程无节省），并且[恢复流水线笔记](2026-08-05-large-session-jsonl-restore-pipeline.md)已经实测过逐帧异步派发被开销主导。worker 还要在每种打包形态里新增构建与文件清单条目，如 `packages/workflow/workflow-worker-thread` 所携带的那样。仅当此处新增的监测显示恢复仍在拖垮真实 Host 时再重新评估。
- **不论耗时，每个切片后都让出。** 不予采纳：`scheduler.yield()` 消耗一个宏任务回合，在空闲事件循环上是纯开销。时间预算只在回合确实跑长时才让出。
- **在 webserver 上加压缩中间件。** [传输成本笔记](../feature/2026-11-16-web-load-transfer-costs.md)已不予采纳，现在依然不对：它会在主线程按请求压缩，也产生不了构建期伴随文件。
- **为事件循环卡顿单设一个诊断包。** 不予采纳：governor 已经负责 Host 资源观测并已通到资源选项卡，监测只是它多出的一个采样器。
- **保持挂载 `client-hmr` 并依赖其空闲。** 不予采纳：空闲的链路仍在每个部署里轮询 bundle 文件并暴露一条 SSE 路由；仅开发用的链路默认就该只在开发中出现。

## Consequences

- 繁忙的 Host 只要在 30 秒内应答就能在首次尝试连上，用户看到的是忙碌指示而非重连循环。已宕机的 Host 在慢主机尝试耗尽后仍按普通节奏失败。
- Host 重启后的页面刷新不再重压插件 bundle，shell 资源以预压缩形式传输。缺少伴随文件的静态资源仍按需压缩，现在改为异步。
- 会话日志加载由每个不超过一个 1 MiB 切片的回合组成；事件循环在回合之间服务其他请求。除每 16 ms 工作一次让出外，总加载时间不变。
- 产品现在能显示 Host 主线程被阻塞了多久，把触发本决策的报告变成资源选项卡上的一个可测数字和一行日志。
- 重载链不再默认可用：开发者必须以 `DSH_CLIENT_HMR=1` 启动 Host。
- `GovernorOverview` 新增必填的 `hostLoop` 字段；浏览器 bundle 与 Host 一同发布，因此没有读取方需要容忍它缺失。
- 这里没有任何一项在 owner 的慢服务器上实测过。本机测量限定的是主线程回合（1 MiB 解码加解析、16 ms 预算）与卡顿下限（50 ms）；真实效果由 owner 借助监测确认。

## Testing

- `packages/client/connection/tests/connection.client.spec.ts` 与 `client-apply.client.spec.ts`：慢主机尝试上报 `slow` 并在 Host 迟到应答时连上；窗口之后的尝试使用普通期限与退避；`packages/client/ui-connection-status/tests/status.client.spec.ts` 覆盖 `slow` 的忙碌渲染。
- `packages/client/modules/tests/node-half.client.spec.ts`：编码缓存经注入目录往返、既有编码被复用；`packages/host/frontend-static/tests/frontend-static.spec.ts`：优先伴随文件的响应与异步按需压缩；`apps/cli/tests/web-profile.spec.ts`：无 `DSH_CLIENT_HMR` 时 `client-hmr` 行被禁用、有则启用；`apps/web/tests/hmr-live.e2e.ts` 为实时重载场景显式开启。
- `packages/workspace/workspace/tests/workspace.spec.ts`、`packages/session/session-persistence-jsonl/tests/jsonl.spec.ts` 与 `packages/host/apiproxy/tests/api-proxy-list.spec.ts`：并发头行索引、复用的首次列表遍历、带取消调用方的 single-flight 列表。
- `packages/session/session-persistence-jsonl/tests/zstd.spec.ts`：两种解码器的切片上界、空 frame、末切片处的 checksum 失败、跨切片的头 frame、切片期限处的取消，以及跨越多字节字符边界的原始导出。
- 真实浏览器覆盖：`apps/web/tests/hmr-live.e2e.ts`、`authentication-gate.e2e.ts` 与 `replay-round-trip.e2e.ts` 加载构建后的页面，因此每个脚本与样式表都经其 Brotli 伴随文件到达 Chromium。构建从写盘后的文件而非 `generateBundle` 输出压缩每个伴随文件：Vite 会在插件钩子之后前置预加载依赖映射、追加 source-map 注释与 CSS 标记，本改动的早期版本就曾产出缺少 `__vite__mapDeps` 的入口伴随文件，使所有支持 Brotli 的浏览器得到空白页。
- `packages/llm/token-meter/tests/token-meter.spec.ts`：经 `session.eventAt` 的追赶读取与历史缺失错误；`packages/boot/app-boot/tests/profile.spec.ts`：每锚点每进程只遍历一次。
- `packages/monitor/governor/tests/loop.spec.ts` 与 `service.spec.ts`：卡顿测量、一分钟窗口、日志上报与 `hostLoop` 总览字段；`packages/client/ui-governor/tests/governor-resources-tab.client.spec.tsx`：两种预算状态下的卡顿摘要与列表。
