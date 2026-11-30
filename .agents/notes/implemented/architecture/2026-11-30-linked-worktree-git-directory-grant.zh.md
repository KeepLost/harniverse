# Agent Note: Linked worktree 获得经过校验的仓库 Git 目录授权

Status: implemented

[English](2026-11-30-linked-worktree-git-directory-grant.md) | 中文

## Problem

会话的 `workspace-write` 边界是它被打开时所在的目录（`session.header.cwd`，由 [`ctx.sandboxPolicy`](../../../../packages/sandbox/sandbox-policy/README.md) 读取）。linked worktree 把自己的索引、`HEAD` 以及仓库的对象与引用存放在仓库的 Git 目录里，位于 worktree 之外。因此，直接开在 linked worktree 中的会话在 `workspace-write`（出厂组合所固定的模式）下无法运行 `git add` 或 `git commit`，每条命令都需要升权。

从 worktree 推导出的授权存在伪造风险：会话可以写其目录下的每一个文件，包括指明 Git 目录的 `.git` 文件。

## Decision

插件 `@deepseek-ai/dsh-sandbox-policy-git`（`packages/sandbox/sandbox-policy-git`）通过 `ctx.sandboxPolicy.registerWritableRoot` 注册会话被打开时所在 worktree 的共享 Git 目录。该插件由 worktree 服务挂载，因此每一个能创建 worktree 的组合都拥有它；沙箱策略、工作目录服务与沙箱提供方均不变。本次移植遵循官方决策（`linked-worktree-git-directory-grant`，note `2026-11-18-linked-worktree-git-directory-grant`，pin `841f76d3c5`）。

只有当某个 Git 目录把会话目录指名为 worktree 时才授予该目录：`.git` 文件指向 `<common>/worktrees/<name>`，其 `commondir` 解析为 `<common>`，其 `gitdir` 反向解析为该 `.git` 文件；`<common>` 既不包含会话目录也不位于其内部；且 `<common>` 持有 `HEAD`、`objects` 与 `refs`。若管理目录位于会话已解析策略允许写入的某目录之内，插件拒绝该布局，除非该目录正是本插件已授予会话的 Git 目录。在 Windows 上插件不注册任何内容，因为进程限制忽略额外目录。

布局在驱动该会话的 Agent 被创建时针对 `session.header.cwd` 读取一次，授权随该 Agent 被处置而结束。指针文件通过已挂载的文件系统在 8 KiB 上限内读取，因为 `.git` 文件是会话可写的输入。读取失败时记录一条警告且不授予任何内容；读取永远不会使 Agent 失败。

与官方插件的偏差：官方在 Agent 创建时以及每次 Host 移动之后（在 `working-directory/access` waterfall 中）读取布局，并在 `workspace-root/change` 事件上结束授权，因为其边界跟随会话的当前目录。本树的边界是不可变的标头目录，这些接缝在本树都不存在，且会话边界从不变化，因此每个 Agent 读取一次即覆盖全部情形。官方会等待两处读取；本树的 `agent/created` 发出时不等待其监听器，因此注册在创建通告之后不久落地。

## Alternatives considered

- **只授予 `objects`、`refs`、`logs` 与该 worktree 的管理目录** —— 否决（官方）：这允许提交与新建分支，却拒绝 `git config`、`git remote add` 与 `git gc`，它们会锁定 Git 目录顶层的文件。
- **把 `hooks` 与 `config` 排除在授权之外** —— 否决：注册接口只接受目录，执行策略没有拒绝清单；主检出中的会话本就能写这两者。
- **从基础组合挂载插件** —— 否决：挂载了 worktree 服务却没有基础 bundle 的组合会静默缺少该授权；创建 worktree 的服务拥有这次挂载。
- **在沙箱策略内部读取布局** —— 否决（官方）：策略将携带 Git 知识，以及在同步的 `resolve` 之后的异步推导。
- **保留官方的移动跟踪读取** —— 本树否决：那将监听本树不会发出的事件，而边界并不会移动。

## Consequences

- 直接开在 linked worktree 中的会话可以在 `workspace-write` 下提交、建分支与贮藏；它也能写仓库的 `hooks`、`config` 以及该仓库其他 worktree 的管理目录，而用户在沙箱之外运行的 Git 命令会执行这些钩子。包 README 说明了这一点。
- 开在 worktree 子目录、submodule 检出或主检出中的会话得不到授权。主检出不需要：其 Git 目录位于边界之内。
- 在会话拥有更多写权限时植入的文件能通过检查，授权随之触及当事方当时本就能写的目录。
- 对此类会话，沙箱策略的模型可见上下文会列出被授予的目录；其他模型可见文本不变。
- 授权仅在运行期存在：它由下一次 Agent 创建重新注册，从不存储。

## Testing

`packages/sandbox/sandbox-policy-git/tests/linked-worktree.spec.ts`（真实的临时 Git 仓库：合法布局、裸仓库的 worktree、嵌套与相对指针、主检出、子目录、伪造的 `.git` 文件、缺失或不匹配的 `commondir`/`gitdir`、位于检出之内的共享目录、超限指针）、`grants.spec.ts`（合法布局上的授权、伪造规则、处置时释放、Windows 空操作）、`loader-composition.spec.ts`（经真实 Loader 启动仅用于测试的 `cordis.yml`：已解析策略与模型可见的策略文本携带该目录；worktree 服务挂载该插件）以及 `sandbox.spec.ts`（宿主可用时使用真实的 Landlock 后端，否则自行跳过）。`src/**` 覆盖率为 100 %。
