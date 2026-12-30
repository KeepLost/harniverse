# Session resume

[English](session-resume.md) | 中文

会话续跑子系统负责处理最新一轮工作被 Host 重启中断的会话。用户在每个会话中用 `/resume off|ask|on` 选择；该选择是一条仅记日志的 `resume/mode` 事件，最后一条生效，因此没有该事件的会话为 `off`。仅记日志的 `resume/asked` 记录模式 `ask` 下留在会话中的重启问题，仅记日志的 `resume/decided` 记录用户的答复。

`resume` 会话投影是浏览器的读取侧：会话的模式以及是否有待处理的问题，待处理状态从 `resume/asked` 持续到 `resume/decided` 答复或下一次 `turn/start`。

```ts type-equiv
/** Wire value of the `resume` Session projection: the session's mode and whether a restart question waits for the user. */
interface ResumeView {
  /** The latest `resume/mode` the user selected, or `off` when none exists. */
  readonly mode: ResumeMode
  /** Whether a `resume/asked` question waits for a `resume/decided` answer or the next `turn/start`. */
  readonly pending: boolean
}
```

`session_resume` 存储域为每个最新一轮已开启的普通会话保存一个 `running` 标记；插件的启动扫描读取标记，恢复每个被中断的会话并应用其模式。[包 README](../../packages/session/session-resume/README.md) 负责模式、标记规则、恢复规则以及模型体验细节。[持久化目录](../persistence-catalog.md) 负责完整的事件声明。

浏览器由自己的客户端包 [`@deepseek-ai/dsh-client-ui-session-resume`](../../packages/client/ui-session-resume/README.md) 读取该投影：单独输入 `/resume` 时的 `popupSelect` 装饰，以及 `conversation.input.dock` 中的重启问题卡片，两者都提交 `/resume` 命令行，因此每一项决定都由 Host 包记录。

来源：[`packages/session/session-resume/src/index.ts`](../../packages/session/session-resume/src/index.ts)
