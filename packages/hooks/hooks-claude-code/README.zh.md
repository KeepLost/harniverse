# @deepseek-ai/dsh-hooks-claude-code

[English](README.md) | 中文

一个 Cordis 插件，在 harness 的规范拦截点上运行用户现有 **Claude Code** hook 配置（`hooks.json` 或 settings 文件的 `hooks` key）中受支持的 command hook 子集。它是 hooks 子系统的 **CC 方言**部分，负责桥接中 CC 格式的逐事件 stdin payload、CC 的 env 和 `${CLAUDE_PLUGIN_ROOT}`／`${CLAUDE_PROJECT_DIR}` 替换，以及将 hook 的中性结果映射为 harness 的类型化 Decision。方言无关原语（matcher、退出码／stdout codec、`ctx.shell` 执行、最严格合并、`hook/*` 事件）来自 [`@deepseek-ai/dsh-hook-protocol`](../hook-protocol/README.md)。

原生 Cordis 插件可以完成此桥接的所有工作，功能更强，且具有类型化返回，没有序列化边界。**该桥接只是已映射 CC command hook 子集的兼容路径**；所有定制行为都应当使用相同扩展点上的原生插件（见 [拦截扩展点 Agent Note](../../../.agents/notes/implemented/feature/2026-06-30-interception-extension-points.md)）。

`@deepseek-ai/dsh-tool-hooks` 把此桥接当作它的执行器：桥接发布 hook 工具所要求的 `ctx.hookExecutor`，在子代理启动时一次性把委派父级的会话 hook 下种给它，只在用户审批了工作区 hook 文件的字节之后才运行该文件，并在 unsupervised 会话的工作区 hook 不处于已审批状态时拦截该会话。

## 配置

```ts
import type { Config } from '@deepseek-ai/dsh-hooks-claude-code'
const config: Config = {
  configPath: '/path/to/hooks.json', // optional: complete override; a hooks.json or settings file with a `hooks` key
  discovery: {                     // optional: used only when configPath is omitted
    root: '/path/to/hook-sources',
    user: ['user.json'],
    project: ['.dsh/hooks/claude-code.json'],
    plugin: ['plugin.json'],
    policy: ['policy.json'],
  },
  pluginRoot: '/path/to/plugin',     // optional: replaces ${CLAUDE_PLUGIN_ROOT} in command strings
  projectDir: '/path/to/project',    // optional: replaces ${CLAUDE_PROJECT_DIR} AND sets the hook env var; defaults to the session cwd when omitted
  defaultTimeoutMs: 600_000,         // optional: per-hook timeout when a hook sets none (CC default)
  stderrSummaryMaxChars: 500,        // optional: char cap on the hook/result event's persisted stderr summary
}
```

在 `cordis.yml` 中：

```yaml
- dsh-hooks-claude-code:
    configPath: ./.claude/hooks.json # omit for automatic discovery
    pluginRoot: ./.claude/plugins/my-plugin
    projectDir: .
```

存在 `configPath` 时，配置在加载时解析一次，并完整替代自动发现；相对路径根据进程启动 cwd 解析。省略它时，桥接会在每个事件开始时发现并解析新的来源快照。会话持有的 hook（`hook/config` 事件，每个事件现折）按特异性序 `session` → `user` → `project` → `plugin` → `policy` 先于一切文件源运行；显式 `configPath` 只覆盖文件发现，从不覆盖会话层。文件之内，来源按 `user`、`project`、`plugin`、`policy` 顺序运行；不存在的可选文件会被忽略，坏来源只会记录警告并跳过，不会禁用健康来源。没有 `discovery` 对象时，shipped 默认读取 `$DSH_HOME/hooks/claude-code.json`（回退到 `~/.dsh`）以及会话目录及其向上直到仓库根的每一级祖先目录下的 `.dsh/hooks/claude-code.json`。提供 `discovery` 时，只覆盖其中明确命名的层；显式空数组会禁用该层的默认值。相对 project 路径依次相对于会话目录及其向上直到仓库根（最近的含有 `.git` 条目的目录）的每一级祖先解析，其他相对路径必须配置 `discovery.root`，项目路径绝不会以 `process.cwd()` 作为回退。事件执行期间不会重新读取来源，文件修改在下一个事件生效。

只运行已启用的 shell 形式 `type: 'command'` hook；`disabled: true` 或 `enabled: false` 会省略 group 或 hook，`http`／`mcp_tool`／`prompt`／`agent` hook 会被解析并跳过，同时记录警告。读取／解析失败会被隔离，包括实际消费 matcher 的事件所带的无效 matcher 正则。没有每 hook `timeout` 的 hook 会使用协议参考默认值 `DEFAULT_HOOK_TIMEOUT_MS`（来自 `dsh-hook-protocol`，10 分钟，即 CC 默认值）。在会话仓库内发现的项目 hook 文件，只有在其字节与用户的审批一致时才运行，因为这样的文件可能随克隆的检出一起到来：`@deepseek-ai/dsh-tool-hooks` 重写一个此前已审批或不存在的文件时会记录审批，`/hooks approve` 命令则审批文件当前的内容（单独的 `/hooks` 报告 hook 数量与审批状态）。user、plugin、policy 来源属于用户或部署，无需审批；显式的 `configPath` 同样无需审批。

hook **本身**会在 agent 的会话工作区中运行：对 agent scope 点，桥接会将会话 `cwd`（`session/new.cwd`）作为 hook 进程工作目录，因此 hook 的 `pwd`／相对路径／marker 作用于用户项目树，而非服务器启动目录。

unsupervised 会话——有效 supervision 模式为 `unsupervised` 的会话，包括既没有 `supervision/mode` 事件也没有 supervision 服务的会话——正是 hook 用来约束而非服务智能体的地方。只要其仓库中的某个工作区 hook 文件存在却未审批、不再与审批一致，或已审批却消失，桥接就在每个挂点拦截它；此时的工具调用、prompt 或工具结果带有一条以系统口吻给出的原因（`blocked by the system: …`，绝不是用户的决定），并点名 `/hooks approve`。无法收尾的 hook——启动失败、超时或被杀——在那里同样拦截这些挂点，因为未经检查的 hook 不等于同意。被拦截期间，`SessionStart` 与 `SubagentStart` 的上下文被扣留并记日志而不是注入，`Stop` 也不做任何 steer。

## Hook 点 → 类型化 Decision

| CC hook | Harness 点 | 映射 |
|---|---|---|
| `SessionStart` | `agent/session-start`（emit） | additionalContext → `agent.inject()` 到新会话（无法阻塞） |
| `UserPromptSubmit` | `agent/pre-step`（waterfall（瀑布式事件）） | `deny` → `PreStepDecision.reject`；仅 additionalContext → 通过 `next()` 委托，再向下游 `enter` 决策追加一条单独标记来源的消息（后续外层 listener 仍可 reject／改写） |
| `PreToolUse` | `tools/pre-execute`（waterfall） | `deny` → `PreToolDecision.deny`；`ask` → `PreToolDecision.ask` |
| `PostToolUse` | `tools/post-execute`（waterfall） | `deny` → 带反馈的 `block`；仅 additionalContext → 通过 `next()` 委托，再将一个单独标记源的上下文前置到下游决策；PTC 将子调用上下文延迟到外层 `run_code` 结果 |
| `Stop` | `agent/turn-stopping`（serial） | 阻塞 Stop hook 通过 `steer()` 送入其原因，强制再执行一步 |
| `SubagentStart` | `subagent/start`（emit） | additionalContext → `agent.inject()` 到仍在运行的同进程 child；远程 child 没有本地注入目标 |
| `SubagentStop` | `subagent/end`（emit） | 只观测 |

三个 emit 点都以分离方式运行：没有扩展点会等待 `SessionStart`／`SubagentStart`／`SubagentStop` hook。每条运行链都会被跟踪；对桥接执行 dispose（资源释放）时，会中止仍在运行的 hook 进程，并在 dispose 完成前排空 continuation（`createDetachedRuns`，位于 `dsh-hook-protocol`）。

matcher subject 是工具名称（`PreToolUse`／`PostToolUse`）、会话源（`SessionStart`），或常量 `agent_type`，其值为 `general-purpose`（`SubagentStart`／`SubagentStop`）。harness subagent seam 不携带每 kind label，因此桥接报告 Claude Code 自身 Task 工具默认值；默认／`*`／空 `agent_type` matcher 会触发，特定 kind matcher 不会触发。`UserPromptSubmit`／`Stop` 忽略 matcher。一个点上文件配置的多个 hook 会**按配置顺序串行运行**，并按最严格方式折叠（`deny > ask > allow`，见 `dsh-hook-protocol`）。串行使每个 hook 的 `hook/invoked`／`hook/result` 对在日志中相邻，权限决策的折叠结果与顺序无关（见 Agent Note 的「run serially, not concurrently」说明）。

每个 agent scope stdin payload 都携带 `session_id` 与字符串形式的 `transcript_path`。可用时，桥接通过 `ctx.sessionPersistence.locate(session.header)` 解析后者，否则发送 `''`。查找不会创建或 flush 产物，因此第一个轮次结束检查点之前路径可能不存在，也可能省略当前开启轮次。

## 上下文源

注入上下文携带显式 `{ kind: 'plugin', plugin: 'hooks-claude-code' }` 来源，因此持久消息绝不会被误认为用户提示词。

## 模型体验

### Hook 提供的上下文

#### 模型看到的内容

`SessionStart`、已接受提示词、工具后和实时同进程 subagent-start hook 可以添加带源归因的上下文消息；阻塞 `Stop` hook 将原因添加为下一步 steering（中途引导）。远程 child 注入没有本地目标。

#### Token 影响

hook 不返回上下文时没有成本。Hook 文本取决于数据，会被记录，并在后续会话请求中重发，直到压缩（compaction）。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

### 已阻塞提示词或工具结果

#### 模型看到的内容

提供方提供的原因逐字传递。缺失原因时，已阻塞提示词精确使用 `blocked by UserPromptSubmit hook`，已拒绝工具变为 `Error: blocked by PreToolUse hook`，已阻塞工具后反馈精确为 `blocked by PostToolUse hook`，阻塞 stop 则精确添加 steering `continue: blocked by Stop hook`。独立于任何 hook，unsupervised 会话在其工作区 hook 不处于已审批状态或有 hook 无法收尾时会被系统拦截：工具结果是 `Error: blocked by the system: …`，prompt 在发出请求前被拒绝，post-tool 反馈不带信封地重复该原因，原因点名系统与 `/hooks approve`，绝不指向用户。`systemMessage` 与 `updatedInput` 会被记录或警告，但在此实现中对模型不可见。

#### Token 影响

阻塞提示词不会产生该提示词对应的模型请求 token；拒绝或反馈会添加保留的回退或提供方文本；强制 continuation 需要另一个完整请求。

#### KV Cache 影响

已阻塞提示词不发送请求，不会导致失效。拒绝、反馈与强制 continuation 上下文会追加在可复用前缀之后，不改写前缀。

## 已知限制与暂缓事项

- **不支持的 hook 事件（Claude Code 当前 30 项中的 23 项）：** `Setup`、`InstructionsLoaded`、`UserPromptExpansion`、`MessageDisplay`、`PermissionRequest`、`PostToolUseFailure`、`PostToolBatch`、`PermissionDenied`、`Notification`、`TaskCreated`、`TaskCompleted`、`StopFailure`、`TeammateIdle`、`ConfigChange`、`CwdChanged`、`FileChanged`、`WorktreeCreate`、`WorktreeRemove`、`PreCompact`、`PostCompact`、`SessionEnd`、`Elicitation` 和 `ElicitationResult`。这些事件的配置会在配置组解析前被忽略，因此不支持的事件既不会使配置失效，也不会注册 hook。比较基线是 Claude Code [官方 hook 事件参考](https://code.claude.com/docs/en/hooks#hook-events)。
- **`SessionStart` 只支持部分功能：** 会消费 JSON `additionalContext`，但不支持纯 stdout 上下文、`initialUserMessage`、`sessionTitle`、`watchPaths`、`reloadSkills` 与 `CLAUDE_ENV_FILE`。hook 脱离运行，因此上下文可能错过第一个请求（`TODO(session-start-gating)`），payload 会省略 `model`、`agent_type` 和 `session_title` 等当前可选字段。
- **`UserPromptSubmit` 只支持部分功能：** 支持阻塞与 JSON `additionalContext`，但不支持纯 stdout 上下文、`sessionTitle` 和 `suppressOriginalPrompt`。除非被覆盖，否则桥接还会使用自身 600 秒默认值，而非 Claude Code 的事件特定 30 秒 command 超时。
- **`PreToolUse` 只支持部分功能：** `deny` 与 `ask` 决策可用；`allow` 不会预审批，不支持 `defer`，`additionalContext` 会被忽略，`updatedInput` 会被记录 + 警告但不应用（见 [pre-tool-input-rewrite Agent Note](../../../.agents/notes/proposed/feature/2026-06-30-pre-tool-input-rewrite.md)）。
- **`PostToolUse` 只支持部分功能：** 支持阻塞反馈与 JSON `additionalContext`，但不支持 `updatedToolOutput` 和 `updatedMCPToolOutput`，`tool_response` 会展平为文本。
- **`SubagentStart` 与 `SubagentStop` 只支持部分功能：** 两者均报告常量 `agent_type`，其值为 `general-purpose`，并在 Claude Code 报告父会话的位置使用 child 会话 id。Start 上下文是尽力而为，且只能到达仍在运行的同进程 child；stop 只观测，无法阻塞 subagent 或向其提供上下文。Start 省略 `transcript_path`；stop 还省略 `agent_transcript_path`、`last_assistant_message`、`background_tasks` 和 `session_crons`，并始终报告 `stop_hook_active: false`。
- **`Stop` 只支持部分功能：** 阻塞会强制另一个模型轮次，但 `stop_hook_active` 始终为 `false`，会省略 `last_assistant_message`、`background_tasks` 和 `session_crons`，且未实现连续阻塞上限（`TODO(stop-loop-guard)`）。因此，无条件阻塞 hook 会在每个步骤中强制 continuation，除非它自我限制。
- **通用 payload 与输出字段只支持部分功能：** 已映射事件会省略 Claude Code 原本会提供的 `prompt_id`、`transcript_path`、`permission_mode` 和 `effort`。`systemMessage` 会被记录 + 警告但不呈现；`{"continue": false}` 会被记录但不会停止运行；不会应用 `suppressOutput`、`stopReason` 和 `terminalSequence`（`TODO(hook-continue-false)`）。
- **Handler 与配置只支持部分功能：** 只运行 shell 形式 command handler。会跳过 `http`、`mcp_tool`、`prompt` 和 `agent` handler；不遵循 `args`、`async`、`asyncRewake`、`shell`、`if`、`once` 和 `statusMessage` 等 command handler 选项。匹配 handler 串行运行且不去重，而 Claude Code 会并行运行并对相同 handler 去重。自动发现使用上述通用配置 root，而不是未经仓库证据确认的 Claude Code 专属路径或信任模型。
- **审批只覆盖工作区文件，且以整个文件为单位：** 已审批工作区文件中任何一处改动都会让其中所有 hook 失效，直到用户运行 `/hooks approve`；user、plugin、policy 来源无需审批即可运行，审批记录保存在 `$DSH_HOME/hooks` 之下，不受限运行的会话可以连同 hook 本身一起改写它。
- **unsupervised 门禁属于此桥接：** `@deepseek-ai/dsh-hooks-codex` 加载自己的文件时没有审批，也不会拦截 unsupervised 会话。
