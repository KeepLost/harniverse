# 使用 ACP 模式

[English](acp.md) | 中文

ACP 模式把会话的每个回合都交给一个讲 Agent Client Protocol（ACP）的外部编码 agent：Claude Code、Codex、Gemini CLI 或 Google Antigravity。Harniverse 仍然是前端 —— 会话、对话记录、审批提示、图像 —— 而外部 agent 带来它自己的模型、提示词、工具与技能，并用你自己的账号在它的厂商那里登录。

## 开始之前

agent 必须为运行 Harniverse 的操作系统账号安装，并且装在 Harniverse 所运行的那台机器上。

| Agent | 它需要什么 |
|---|---|
| Claude Code | 通过 `npx` 启动，首次启动时下载 `@agentclientprotocol/claude-agent-acp`；Claude 订阅或 Anthropic API key |
| Codex | 通过 `npx` 启动，首次启动时下载 `@agentclientprotocol/codex-acp`；ChatGPT 账号或 OpenAI API key |
| Gemini CLI | 通过 `npx` 启动，首次启动时下载 `@google/gemini-cli`；Google 账号或 Gemini API key |
| Google Antigravity | Harniverse 进程的 `PATH` 中有 `agy`；Google 账号或 Gemini API key |

当 Harniverse 在自己的主机上无法解析某个 agent 的启动程序时，选择器会把它标为不可用。对于通过 `npx` 启动的三个 agent，这指的就是 `npx` 本身；下载与登录发生在第一个回合。

## 在外部 agent 上开始会话

1. 在新会话界面，点击工作区选择器旁边的 Agent 预设 chip，然后选 **ACP 模式**。
1. chip 会问你要连接哪个外部 agent。选一个；Harniverse 无法启动的 agent 仍然可见但呈灰色，并给出原因。
1. 会话打开，其标题显示 `ACP 模式 · <agent>`。发送你的第一条消息。

第一个回合也是 agent 按它自己的方式登录的地方：通过浏览器登录的 agent 在对话记录中显示它的地址，需要终端登录的 agent 则给出要运行的程序，并等到你说完成为止。agent 想做的工具调用带着它自己的选项 —— 例如*允许一次*或*总是允许* —— 到达审批提示；你选中的那个就是发回去的答案。

## 会话运行期间

`/acp` 显示生效的 agent、它的会话、它的模式与选项。`/acp-agent <name>` 把此后的消息移到另一个 agent；会话重新打开时保留这个选择。`/acp-mode <mode>` 与 `/acp-option <option> <value>` 切换 agent 提供的内容。你附加的图像在 agent 接受图像提示时到达它那里，它发来的图像随会话一起存储。

ACP 模式不能设为默认预设，因为普通的新建会话按钮没有地方问你要连接哪个 agent；每次从 chip 里选它。

## 连接另一个 agent

在 **设置 → Agent 预设** 中复制 **ACP 模式**，并打开副本的 `agent.cordis.yml`。在 `agents` 下加一个条目，名字由你定，并写上该 agent 的 `command` 与 `args`；API key 通过凭据服务以 `credentialEnv` 提供，绝不写进文件。每个键都在 [`agent-acp` README](../../../packages/acp/agent-acp/README.md#configuration) 中有说明。
