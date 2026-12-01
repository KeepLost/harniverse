# Agent Note: apply_patch on the three shipped web presets

Status: implemented

[English](2026-12-01-apply-patch-on-shipped-presets.md) | 中文

## Problem

`apply_patch` 在第 6 波进入本树时带着 `applyPatch: false`，而没有任何发行版组合开启过它：`standard`、`code`、`cordis` 三个 agent 预设挂载 `tool-fs` 时都没有这个键，于是模型靠反复 `edit` 跨文件修改，而包里经过预检的多文件补丁工具一直闲置。上游的 `apply-patch-follows-edit`（第 9 波第 17 行）把未设置的 `applyPatch` 解析为已解析的 `edit` 值；本树的 `edit` 没有开关、总是注册，所以照搬会让所有组合一起翻转，并重录所有 tool-schema 快照。

## Decision

`tool-fs` 的默认值保持 `false`；三个 web 预设在其 `tool-fs` 行上设置 `applyPatch: true`。`agent-presets` 的能力目录把 `apply_patch` 列为 `tool-fs` 配方的配置门控成员——只在开关下可见，与 `web_search`、`web_fetch` 跟随 `search`、`fetch` 的方式一致——自定义成员选择会把它的可见性编译进行配置的 `applyPatch` 键。工具目录以 `applyPatch: true` harvested `tool-fs`，因此 schema 有文档记录，其包说明记录了 harvested 分支。

## Alternatives considered

- **像上游一样把未设置的 `applyPatch` 解析为 `edit`。** 在本树等价于全开；会改变每个组合，包括那些快照钉着系统提示词的示例。
- **翻转 `tool-fs` 的默认值。** 换一扇门的同样爆炸半径，而且掩盖了哪些预设想要这个工具。
- **只留按组合的 opt-in。** 这就是之前的状态；owner 对第 17 行的裁定选择了发行版预设。

## Consequences

由 `standard`、`code`、`cordis` 组合出的会话在 `edit` 旁提供 `apply_patch` 并带上其指引段；`minimal` 预设与各示例不变。自定义过 `tool-fs` 成员选择的已存预设保留各自的可见性。发行版 Web 组合的精确目录 e2e（`apps/cli/tests/web-agent-presets.e2e.ts`）与启动 dist 的目录检查（`apps/web/tests/shipped-composition.e2e.ts`）钉住新的花名册。

## Testing

`packages/preset/agent-presets` 的 composition spec 覆盖门控成员、其在发行版行下的默认可见性，以及自定义选择编译出的 `applyPatch`；上面两个 e2e 目录在完整构建上钉住组装后的工具列表；`gen-tool-catalog` 重新生成了带 `apply_patch` schema 的 `docs/tool-catalog.md`，`verify-tool-catalog` 通过。该预设 e2e 早已因更早几波吸收的行而失真（`chat-manager` 等待被撤掉的 `webServer`、hook、peer、queue 与 worktree 工具、environment 与 MCP 段）；其花名册与分段已对齐到当前组合。
