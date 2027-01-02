# Agent Note：工具指引跟随会话的工具方案

Status: implemented

[English](2027-01-01-tool-guidance-follows-the-tool-plan.md) | 中文

> 扩展[会话自有的工具方案、`tools` SDK 与受限执行单元](2026-12-31-session-tool-plans-and-restricted-ptc.md)（本 note 接入的三态成员与 SDK 投影）。下文有两个决定已不再成立——常驻成员预先读到为直接调用写的指引，按需成员把该指引带给 `inspect`——由 [SDK 根与 guide](2027-01-01-sdk-root-tools-and-guides.md) 取代；无法到达工具的 scope 不渲染相关内容的规则不变，`SystemPrompt.toolGuidance` 与 `NavigationEntry.guidance` 已不存在。

## 问题

工具方案承诺：按需工具在模型查看之前，模型读不到关于它的任何内容；禁用工具则什么都不读。注册表对工具列表和 `tools` 声明兑现了这个承诺，但对工具插件注册的指引没有：每个 `tool:*` 提示词段落对每个会话都渲染，方案说什么都一样。在出厂 Web 组合上实测（系统提示词正文字符数，Linux）：

| 会话 | `tool:*` 段落 | 其体积 |
|---|---|---|
| `standard` | 20 | 10,364 |
| `future` / `development` | 20——原样不变 | 10,364 |
| `future` / `chat`（未启用任何工具） | 18 | 9,299 |

于是纯对话会话带着 `workflow`、`peer`、网络工具等的使用策略；`development` 带着十二个只能按需到达的工具的指引，措辞还是「Use the web_search tool」，而请求里并没有这个工具可调；`chat` 还渲染了它根本到不了的 `tools` 的使用规则。两个插件（`apply_patch`、`subagent`）各自用 `ctx.tools.get` 手写了门控，但按需成员的指引同样会漏过去。

## 决定

**点名工具，由注册表门控。** `PromptSection` 与 `PromptContext` 接受 `tools?: readonly string[]`：该贡献所关于的工具。组装把名字带过去（`AssembledSection.tools`、`AssembledContext.tools`），`ToolRuntime` 过滤 `system-prompt/assemble` 瀑布的返回值：

- 到不了任何点名工具的 scope，既读不到工具也读不到该贡献——这取代了两处手写门控；
- 处于工具方案上的会话，只有某个点名工具是常驻或 Native（即已向模型预先声明）时才读到该贡献；
- 没有工具方案的组合行为不变。

**按需意味着 `inspect`。** 按需成员的指引没有丢失：`SystemPrompt.toolGuidance(context, tool)` 解析所有点名该工具的 section 的非空文本，`entries(agent)` 把它作为 `guidance` 挂到成员上，客户中的 `describe` 在模型检视该成员时把它打印在声明下方。模块清单保持原来的紧凑。这段文字随程序引导脚本传递，引导脚本由宿主执行、模型不会当作提示词读到，所以请求不变大。

**什么都没启用，就什么都不说。** 不启用任何工具的方案投影为空文本：没有 `tools:sdk` 使用规则，也没有模块清单。

## 考虑过的替代方案

**各插件门控自己的文本**，即 `apply_patch` 与 `subagent` 用 `ctx.tools.get` 的做法。每位作者都要重新推导方案规则，而且这种形式根本表达不了按需情形：查得到定义，指引就漏过去了。

**贡献点名的工具没有任何层注册时让组装失败**，让拼写错误藏不住指引。`subagent` 的 section 刻意先于其提供方稍后注册的工具存在，而两种情况在组装时无法区分。因拼写错误而被藏起来的段落，改由该包自己的测试拦住。

**把所有指引都放进目录，不再注册 section。** 这会拿走常驻工具的使用策略，而模型本应在规划一步之前就读到它；[工具方案 note](2026-12-31-session-tool-plans-and-restricted-ptc.md) 为这些工具确定的是声明加指引预先给出。

## 结果

| 会话 | `tool:*` 段落 | 系统提示词正文 |
|---|---|---|
| `standard` | 20 | 11,231（不变） |
| `future` / `development` | 8（常驻工具） | 31,869 → 25,224 |
| `future` / `investigation` | 3 | 16,441 → 8,745 |
| `future` / `chat` | 0 | 10,579 → 694 |

`development` 提示词剩下的大头是 `tools:sdk` 段（十三个常驻声明共 20,638 字符）；模板预先声明哪些工具是模板的决定，不属于这套机制。

按需成员的指引措辞仍然说「the tool」；模型现在是在调用 `tools.<module>.<member>` 时读到它，`inspect` 已在旁边打印了这个名字。逐包改写措辞属于逐包拆分那一批工作。

## 验证

- `dsh-system-prompt`：贡献声明的名字到达组装结果；`toolGuidance` 按顺序拼接点名的 section，scope 自己的 section 排在全局之后。
- `dsh-tools`：无方案的 scope 读到它到达的工具的指引，对没人注册的工具什么都不读；按需成员的指引离开提示词、进入目录，成员改为常驻后不再携带；context 以同样方式门控；什么都没启用的方案不渲染 SDK 文本。
- `navigation`：指引只在检视成员时打印，不出现在系统文本、上下文清单或模块清单里。
- Web e2e `tool-guidance`（出厂组合）：经典会话读到全部二十个段落；`development` 读到八个常驻段落，`web_search` 的指引挂在成员上；`chat` 一个都不读，也没有 `tools` 使用规则。
- ACP 与 Headless 的无密钥快照：除 `cordis-inspect-jsdoc` 外不变；该快照钉住了 `NavigationEntry` 的声明，现在带 `guidance`（已无密钥刷新）。
