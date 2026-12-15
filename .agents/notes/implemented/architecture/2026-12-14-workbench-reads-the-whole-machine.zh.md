# Agent Note: 工作台可读取宿主账户能读取的任意路径

Status: implemented

[English](2026-12-14-workbench-reads-the-whole-machine.md) | 中文

## Problem

工作台的读取范围曾局限于 Workspace。`workspace.files.*` 把每个路径都解析到已注册的根目录之下，拒绝绝对路径与向上回溯，并拒绝任何经过符号链接的路径。对话提到的工作区之外的文件——宿主账户家目录下的日志、另一个项目里的配置文件——无法展示：[工作区工作台](../feature/2026-08-28-workspace-workbench.md) 的文档打开器拒绝它，聊天回退到请求方的打开器；工作区内的符号链接也无法跟随到它的目标。同一个宿主账户本就能读取这些文件，用户也早已可以通过把任意目录注册为 Workspace 来读取它；这道限制带来的是摩擦，并未守住模型侧所依赖的任何边界。

## Decision

- **请求路径寻址宿主上的一个位置。** 在 `list`、`read`、`stat`、`readBytes` 与 `readBinary` 中，绝对路径按原样处理，其余路径相对于 Workspace 根目录。只有 NUL 字节被拒绝。Workspace id 仍然是请求的键——它选定停摆断路器的记账方，并代表 `harniverse.observe` 准入——相对路径仍然指该 Workspace 的文件。
- **符号链接按操作系统的解析方式解析。** inspector 通过 `realpath` 解析目标，并用既有的 no-follow descriptor 打开规范路径；打开后的 descriptor 身份校验保留，因此正在打开时被替换的路径仍会拒绝。链接环以 `workspace-path-invalid` 拒绝。
- **递归搜索、Git 读取与 watch 流仍限定在 Workspace 根目录内。** 它们沿用 `relativePath`，拒绝绝对路径与向上回溯：搜索是以 Workspace 为根的 ripgrep 运行，Git diff 寻址仓库自身的文件，watch 锚定在 Workspace 目录树上。
- **文件树不变；工作区之外的文件经文档打开器抵达。** `documentPath` 对工作区内的文件返回相对于 Workspace 的路径，对其余位置的文件返回绝对路径，因此行内代码提及或产物文件芯片若指向工作区之外的文件，会在文档视图中打开，而不是回退到请求方的打开器。文件树仍以 Workspace 为根，预览头部显示绝对路径。
- **工作区之外的文档是只读的。** 编辑器经 `workspaceFileWrite` 保存，后者保留自己的 Workspace 包含关系，因此预览不为绝对路径提供“预览／编辑”切换；新建操作始终以最后一个树行所在的 Workspace 目录为目标；条目菜单对工作区之外的文件只提供复制路径——没有重命名，也没有相对写法。
- **停摆断路器仍按 Workspace 根目录计数。** 经绝对路径触达的停摆位置，其 strike 记在为该请求记账的 Workspace 上。

## Alternatives considered

- **保留 Workspace 围栏，另加一个“任意位置读取”方法** —— 否决：两个读取器共用同一契约的错误码，而每个消费方都得在两者间做选择。一个解析器、两种写法才是更小的表面。
- **为绝对路径设置更高的能力等级** —— 本次变更否决：能力按路由在 `rpc-map` 中声明，而非按载荷；拆分路由会为一个字段的含义让 wire 表面翻倍。暴露面改为记录在 Consequences 中。
- **在文件树中向 Workspace 之上导航（面包屑、“上一级”行、路径输入框）** —— 暂缓：这是新的交互元素，而规格要求用户在页面上看到和做的事情保持不变。读取已支持它，文件树以后无需改动宿主即可加上。
- **相对路径拒绝符号链接，仅绝对路径跟随** —— 否决：同一个文件会因写法不同而一处可读、一处不可读，而指向邻近项目的 Workspace 符号链接正是这项变更为之而生的常见情形。

## Consequences

- **`harniverse.observe` 现在可读取宿主账户能读取的任意文件。** 本次变更之前，仅持 observe 的 Grant 只能读取已注册 Workspace 下的文件，而浏览机器上的目录（`host.listDirectory`）需要 `harniverse.administer`。签发 observe Grant 的部署应把该能力理解为“可读取宿主账户的文件”；宿主账户家目录下的秘密可经工作台触达。
- 模型侧不变：文件系统 skill 在 Session cwd 之下解析路径，带自己的权限检查，没有一个经 inspector 读取。
- 注册根目录本身是符号链接的 Workspace 现在可透过它读取和搜索；只有 Git 读取仍拒绝这样的根目录，因为它把注册路径与仓库的规范工作树相比较。
- 读取和搜索之前不再解析规范根目录：比[停摆看门狗](2026-10-27-workspace-fs-stall-watchdog.md) 留下的少一次每操作 `realpath`，而以根目录已消失的 Workspace 为键的读取对绝对路径仍能应答。
- 列出绝对目录时，其子项以该绝对写法报告。符号链接条目仍列为 `symlink`，文件树把它们显示为惰性行。

## Testing

- `packages/host/apiproxy/tests/workspace-inspector.spec.ts` 钉住解析规则：工作区之外的绝对文本读取、stat 与字节窗口；带绝对子路径的绝对目录列表；向上爬出 Workspace 的相对路径；经目录与文件符号链接的读取和列表，含二进制预览；本身是符号链接的注册根目录；两种写法下的 NUL 字节拒绝；缺失的绝对路径；以及符号链接环。
- `packages/host/apiproxy/tests/api-proxy-workspace.spec.ts` 经 RPC 表面驱动同样的行为：符号链接逃逸与绝对路径都能读取，NUL 字节应答 `workspace-path-invalid`。
- `packages/client/ui-workspace/tests/document-request.client.spec.ts` 钉住 `documentPath` 在 POSIX、盘符与 UNC 根目录上的两种写法；`apply.client.spec.ts` 钉住打开器接受工作区之外的文件、拒绝 Workspace 根目录，以及条目菜单对工作区之外的文件只提供其路径。
- `workspace-workbench.client.spec.tsx` 与 `workbench-preview.client.spec.tsx` 打开工作区之外的文档：标签页、按绝对路径的读取、组合了编辑器时没有“编辑”切换，以及新建仍以 Workspace 根目录为目标。
- `apps/web/tests/produced-file-mentions.e2e.ts` 在真实浏览器中点击一个写到工作区之外的文件的提及，经真实宿主读回，只读，旁边是一个提供编辑器的工作区内文档。
