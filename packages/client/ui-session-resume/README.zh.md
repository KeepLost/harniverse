# @deepseek-ai/dsh-client-ui-session-resume

[English](README.md) | 中文

面向单个会话的续跑浏览器界面。两者都读取会话的 `resume` 投影并通过 host `/resume` 命令写入，因此 [`@deepseek-ai/dsh-session-resume`](../../session/session-resume/README.md) 负责每一项决定，推送的投影帧是唯一确认。

模式选择器是挂在 host `/resume` 命令上的 popupSelect **装饰**（`ctx.commandUi.decorate`）。装饰不是第二条命令——host 命令保留斜杠菜单行、带参路径（`/resume off|ask|on` 直接切换）与持久化的 `resume/mode` 记录；装饰只把裸调用替换为选择框：一张包含三种模式的扁平列表，当前模式标记为 active，选中即提交 `/resume <mode>` 命令行。装饰跟随 host 命令：ui-commands 先解析 host 的 `/resume` 行才会查询装饰，所以没有 resume 插件的 host 既不显示选择器也不显示确认卡。`resume` 行尚未到达浏览器的会话按产品默认值 `off` 显示，这与 host 对未设置模式的处理一致。

重启问题卡片位于 `conversation.input.dock` composer 上下文堆栈中，在投影报告待处理问题时渲染；「继续」和「不继续」分别提交 `/resume continue` 与 `/resume dismiss`，在命令接纳之前保持禁用，并把被拒绝或未匹配的命令显示为失败提示行。推送帧报告问题已答复后，卡片随之消失。

`/client` 导出面为插件本体（`apply`／`inject`）。

## 模型体验

通过选择器和卡片提交的 `/resume <mode>` 与 `/resume continue` 命令行间接影响：前者追加仅记日志的 `resume/mode` 事件，后者让 Host 发送继续指令，两者都由 `@deepseek-ai/dsh-session-resume` 负责；选择器与卡片交互本身不添加任何提示词内容。

#### KV Cache 影响

无直接失效；继续指令像任何其他用户消息一样扩展历史尾部，其前缀条件由 `@deepseek-ai/dsh-session-resume` 负责。

## 已知限制与暂缓事项

- **选择器与卡片仅在 Web 中可用**：非 Web 客户端仍可通过输入 `/resume continue` 或 `/resume dismiss` 回答待处理的问题，但不会获得这项浏览器贡献。
