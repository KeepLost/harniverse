# Agent Note：SDK 根是 `tools`，经程序到达的工具由声明与 guide 呈现

Status: implemented

[English](2027-01-01-sdk-root-tools-and-guides.md) | 中文

> 取代[工具指引跟随会话的工具方案](2027-01-01-tool-guidance-follows-the-tool-plan.md)中的两个决定：常驻成员预先读到为直接调用写的指引；按需成员把该指引带给 `inspect`。该 note 里“scope 到不了的工具，相关内容不渲染”的规则继续成立。扩展[会话自有的工具方案、`hv` SDK 与受限执行单元](2026-12-31-session-tool-plans-and-restricted-ptc.md)，本 note 改写它定义的 SDK 投影的名字与文本。

## 问题

在处于工具方案上的会话里，线路上唯一的工具是 `run_code`。但模板预先声明的每个工具都到达两次：一次是为直接调用写的 `tool:*` 提示词段落——“Use the read tool — not shell commands like cat, sed, head, or tail — to inspect text files”——一次是重复出厂 description 的 SDK 声明，`bash` 的一条就有 4,300 字符。这些段落用裸名字谈工具，仿佛模型能调用它们，而它不能；维护者的判断是，模型得自己推断“the read tool”指的是程序里隔了三层模块的一个函数。

旁边还有三件事。SDK 的根叫 `hv`，对模型没有任何含义：它调用的是 `hv.shell.bash`。运行时另外安装了一张按名字扁平的 `tools` 表，所以同一个调用也写作 `tools.bash`，而 `run_code` 的 description 说的是 `tools.name(args)`——同一个 SDK 两种拼法，其中一种没有文档。出厂五个模板，其中四个没有任何测量。

改文本之前先测形式：真实项目上的十轮开发任务，含压缩与从日志重建，七条模型线路（DeepSeek、Qwen、GLM、Gemini、GPT、Claude、MiniMax）——71 个会话、710 轮、2,731 次模型请求。出厂写法完成 21 个会话中的 18 个。声明配一段为程序调用者写的 guide、不带直接调用段落的写法，从 guide 第二版措辞起完成 29 个中的 28 个，压缩或重建之后的 105 轮全部通过，系统提示词短 31%。压缩返回类型（7 个中 5 个）和加示例调用（7 个中 5 个）都更差。任何条件下都没有线路对工具发出原生调用：这些段落没有造成误用，只造成开销。

## 决定

**根是 `tools`。** 导航引导脚本用 `tools.<module>.<member>` 树替换运行时安装的按名字扁平 `tools` 绑定表；扁平别名不复存在，`run_code` 的 description 与 SDK 由此一致。标准模式生成的扁平 SDK 是另一种呈现，不变。

**提供方声明的 guide 立在声明旁边。** `ToolNavigation` 新增 `guide`：工具返回什么、要避开哪些错误用法，几句话，写给手边就有声明的调用者。`navigation` 对经程序到达的成员显示 guide，对也接受直接调用的成员显示 description，提供方没有声明 guide 时同样显示 description——外部 MCP 工具都是如此。出厂方案预先声明的十三个成员都声明了 guide，各自写明它据以分支的返回形状，以及原先直接调用段落承载的操作上的坑（用 `next` 翻页、`job_output` 返回 `running` 时再等、改前先读）。

**为直接调用写的指引只给直接调用。** `gateToolGuidance` 在方案会话里只保留点名了 Native 工具的 `tool:*` 段落。`SystemPrompt.toolGuidance` 与 `NavigationEntry.guidance` 删除：在一个没有任何东西应答 `read` 的会话里，“use the read tool”这种段落没有读者。

**没有任何提示词文本点名模型调不了的工具。** file-reference 段落原说“Use the read tool when their contents are needed”，现在读作“Read such a file when their contents are needed”，在任何呈现下都成立。guide 提到提权参数时写明程序里的调用不能提权，这是受限执行单元的规则。

**只出厂一个模板。** `PLAN_TEMPLATES` 只有 `development`。会话编辑自己的副本；组合可以声明更多。记录了别的模板 id 的会话照常恢复自己的选择——id 在复制之后只是信息。

## Alternatives considered

**保留段落，逐个改写成 SDK 口吻**，即上一份 note 留给逐包拆分的做法。每个提供方都要为同一个工具写两份、维护两份文本，而直接调用段落仍留在标准模式里。guide 是一份文本、一类读者。

**压缩返回类型。** 只保留调用方会分支的字段的实验条件把 `bash` 的声明砍了一半，完成 7 个会话中的 5 个，对照是 6 个；各线路用 `cat` 读文件的次数翻倍。返回类型是程序据以分支的依据，保持完整。

**每条声明下加示例调用。** 没有收益（7 个中 5 个），每次请求多 1,000 字符。

**按模型写措辞。** guide 第一版在一条线路上失败了一轮——对后台作业连续轮询七次直到请求预算用完——第二版写明等待超时的含义，同一条线路随后通过。修的是每个模型都读的一句话。数据里没有任何支持按模型家族分支的证据。

**另外四个模板留到有测量为止。** 没有测量过的模板是没人选择过的默认值；`investigation`、`cordis`、`native`、`chat` 等有任务证明值得维护时再回来。注册表的成员算术不变，组合可以自行声明它们。

## Consequences

| 会话（出厂 Web 组合） | `tool:*` 段落 | 系统提示词正文 | `tools:sdk` |
|---|---|---|---|
| `standard` | 20 | 11,228（不变） | — |
| `future` / `development` | 0 | 31,869 → 19,111 | 18,247（十三条声明） |

`development` 提示词的大头仍是 `tools:sdk` 段落：十三条声明 18,247 字符，其中大部分是每个字段都带说明的参数类型与完整的返回类型。标准模式的提示词只有 file-reference 段落变了：从点名 read 工具改为“需要其内容时读取该文件”。

没有受限执行单元的部署上，唯一的出厂模板不可用，`future` 会话会被拒绝并说明原因；没有无方案的方案可以回退。没有声明 guide 的工具——四十九个按需成员与每个 MCP 工具——在 `inspect` 列出时读到的是 description，这是出厂契约而不是用法文本。

实验留下一个未结的副作用：有了 guide 之后，三条线路（DeepSeek、Qwen、GLM）在只读核对里用 shell 文本命令读文件的次数约为直接调用段落时的三倍，没有造成任何一轮失败。guide 里保留了一句祈使句；更强的措辞测不出差别。工具选择规则是否该有独立位置，要留给真实会话，而不是这道题。

## Verification

- `dsh-tools`：引导脚本用模块树替换扁平表；经程序到达的成员显示 guide、从不显示 description，直接调用成员相反，没有 guide 的成员显示 description；方案会话只为 Native 成员保留 `tool:*` 段落，context 同样处理；什么都没启用的方案不渲染 SDK 文本。
- `dsh-agent-tool-presentation`、`dsh-apiproxy`、`dsh-headless`：声明、提供并接受一个模板；记录了已移除模板 id 的会话仍能恢复。
- `dsh-ptc-runtime-node`：引导脚本可以把 `tools` 命名空间重绑为模块树。
- Web e2e `shipped-composition`：file-reference 段落的文本等于出厂提示词。
- Web e2e `tool-guidance`（出厂组合）：经典会话读到全部二十个段落；`development` 一个都不读，声明 `tools.files.read`、`tools.shell.bash`、`tools.jobs.job_output` 与 `tools.todo.todo_write`，read 的 guide 立在声明旁；`job_output` 的 guide 写明等待超时的含义，`bash` 的 guide 写明先看 `exitCode`、程序不能提权；没有任何接受直接调用的成员。
