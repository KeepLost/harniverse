# Agent Note: Removing `create_worktree` and the worktree service

Status: implemented

[English](2026-12-12-remove-create-worktree.md) | 中文

## Problem

`create_worktree` 在仓库内创建一个分支和一份独立 checkout，并把会话的工作目录切过去。自从 `working_directory` 工具被[移除](../architecture/2026-11-23-remove-working-directory-tool.md)之后，这次切换是会话工作目录唯一会变化的途径，而 `bash` 每次调用都是新 shell：描述里"用 shell 切回去"的建议从未把会话切回去，因此照做的模型继续在新 checkout 里解析相对路径、编辑文件，且没有任何报错。没有任何东西移除保留下来的 checkout，没有提示或界面说明何时该用它，没有任何 shipped 快照或端到端测试调用过它，而它其余的行为用 `git worktree add` 加 `workdir` 就能做到。上游把同一个工具保留为实验性的显式启用项。

## Decision

删除 `@deepseek-ai/dsh-tool-worktree` 及其唯一依赖方 `@deepseek-ai/dsh-worktree` 服务，并删除每一处引用：`standard`、`code`、`cordis` 预设的 `tool-worktree` 行，base bundle 的 `worktree` 与 `tool-worktree` 行，能力映射，工具目录清单，TypeScript 项目引用，各包清单与 lockfile。[显式 worktree 创建 note](../../archived/feature/2026-10-27-explicit-worktree-creation.md)原样归档。

`working-directory` 服务保持原样；`set()` 现在没有生产调用方。`@deepseek-ai/dsh-sandbox-policy-git` 也保留，并由 base bundle 直接以 `sandbox-policy-git` 行挂载（此前由 worktree 服务挂载）：它的 linked-worktree 授权服务于任何在 harness 之外创建的 worktree 中打开的会话。

## Alternatives considered

- **保留工具并修正描述。** 如实的描述会说进入 worktree 对会话是单向的。这去掉了意外，却留下一扇单向门、一个只增不减的 checkout 池，以及一个无人需要的工具。
- **保留为禁用的显式启用行。** 一行休眠的条目仍然为一个没有使用记录的能力付出目录、schema 与评审成本；能力面板离不开同样的单向警告来描述它。
- **加一个回程和一个清理动作。** 为一个很少用的工具多维护两个工具，而且会话锚点仍然会离开沙箱根。

## Consequences

- `standard`、`code`、`cordis` 预设与 base bundle 少发送一个工具 schema。需要独立 checkout 的模型通过 `bash` 运行 `git worktree add`，并用 `workdir` 或绝对路径访问它；会话的工作目录留在用户打开它的地方。
- 上游的显式启用 worktree 开关不属于本仓库；吸收它将是一个单独的决定。
- 移除之前创建的 checkout 仍留在磁盘上和 `git worktree list` 里；它是一个普通的 worktree。

## Testing

- standard 预设的组合测试与 shipped 组合测试钉住了不含 `create_worktree` 的工具列表；工具目录生成器的完整性守卫不再列出该包。
- linked-worktree 授权、`working-directory` 服务与 working-directory 端到端夹具在没有该服务的情况下保有自己的套件。
