# @deepseek-ai/dsh-read-aloud

[English](README.md) | 中文

`ctx.readAloud` 提供 `readAloud` Remote 命名空间。它在已存储的 Session 日志中定位一条已完成的助手消息，把其 Markdown 归约为朗读文本，把文本切成段落，并通过 `ctx.textToSpeech` 每次调用合成一个段落。客户端只在播放接近已持有音频的末尾时才请求下一个段落，因此听者尚未到达的文本绝不会被提交。朗读不添加任何 Session 事件，也不触及任何模型输入。

## Remote surface

Typert 在此没有流模式，因此音频以每段一次 Remote 调用传输：

- `status()`（`harniverse.observe`）在配置的提供方已注册、可合成且提供配置的音色时回答 `{ state: 'ready', voices, voice, sampleRate }`，否则回答 `{ state: 'unavailable' }`——例如尚未存储 API key 时。
- `plan({ sessionId, messageId })`（`harniverse.observe`）找到追加来源的 `assistant/message` 事件并返回 `{ segments, dispatchBelowMs, sampleRate, voice }`：消息朗读文本的半开 UTF-16 范围，没有可读文本时为空。没有任何文本离开 Host。
- `synthesize({ sessionId, messageId, start, end, voice })`（`harniverse.operate`）重新读取消息，对不属于计划段落范围或提供方已不再提供的音色以 `readAloud/stale-plan` 拒绝，合成该段落，并返回 `{ pcm }`，即该段落完整 PCM 的 base64。客户端的 `signal` 会终止提供方请求。

提供方由 `providerId`（默认 `'deepseek-tts'`）选择；`voice`（可选）选择其音色之一，默认为第一个音色。`segmentSeconds`（30，范围 5 到 300）是一次合成请求所携带文本的估算朗读时长，`dispatchBelowSeconds`（15，范围 1 到 300）是客户端请求下一个段落时允许尚未播放的已接收音频长度。更短的段落在提前停止后留下更少已付费却未听到的音频，但代价是更多请求和更多语调重启。

## Markdown 与分段

段落、标题、引用与列表项各读为一行。强调、链接与行内代码保留其文本。代码块（围栏与缩进）、表格、图片、HTML 块、分隔线与脚注定义被略去；段落内的源换行视为空格，而硬换行（两个尾随空格或尾随反斜杠）视为新行。该提取是本包自有的、基于行的确定性过程，因为客户端渲染器所用的 Markdown 解析器位于仅限浏览器的包中。

段落在其估算时长达到了 `segmentSeconds` 后的下一个句末处闭合，在逗号或空格处从 1.5 倍起闭合，在任意位置从 2 倍起闭合。估算时长不超过目标一半的余量留在前一个段落中，且任何段落都不超过提供方的 `maxCharacters`。段落之前、之间或之后没有字母或数字的文本不属于任何段落。估算对表意文字、假名、谚文音节或数字计 200 毫秒，对其他字母计 70 毫秒，对句末计 300 毫秒，对逗号计 150 毫秒。

## 消息查找

消息按每页 256 个原始事件从最新一页向后读取，因为被朗读的回复通常靠近末尾；活跃的 Session 会先刷新，因为其最新事件可能尚未存储。既不活跃也未被编目的 Session，以及任何页都不包含的消息，回答 `readAloud/message-not-found`。每次调用都重新推导文本与段落，因此配置的变更会在下一次 `synthesize` 时以 `readAloud/stale-plan` 显现。

## 失败

`readAloud/message-not-found` —— Session 中没有该身份的追加来源助手消息。`readAloud/stale-plan` —— 范围在当前配置下不是段落时为 `range-mismatch`，提供方不再提供计划的音色时为 `voice-not-offered`。`readAloud/synthesis-failed` —— 提供方缺失或合成失败；提供方已分类时 `details.code` 带其 `SpeechSynthesisError` 代码，`details.reason` 带 Host 诊断。

## Model Experience

### Read-aloud of stored replies

#### What the model sees

无：`ctx.readAloud` 读取已存储的回复并返回临时音频；它产生的提示词、schema 或结果都不进入任何模型请求。

#### Token effect

无；不贡献、替换或限制任何 token。

#### KV Cache effect

无影响；不改变任何模型请求、消息或 Session 事件。

## Known Limitations and Deferred Work

- **只能朗读已完成的追加来源助手消息** —— 仍在流式输出的回复不能朗读，模型可见表面上的替换副本也不能。内容为空的助手消息（仅为 max-tokens 步骤承载用量）没有可读内容。
- **Markdown 提取基于行** —— 不理解 setext 标题、自动链接（读作空）与公式：`$…$` 公式按原样朗读，以块级标签开头的行会被一直略去到下一个空行。`__init__` 这类双下划线标识符保留下划线。
- **每个段落是一次独立合成** —— 语调在段落边界重启；估算针对中文与英文调校，因此段落的实际时长与 `segmentSeconds` 不同。音频在全部发出前干净结束的回复会被当作完整回复，因为 PCM 流不携带长度。
- **每次调用返回一整个段落** —— `synthesize` 在该段落完整 PCM 到达后才返回，因此段落的播放要等它完全合成后才开始；对于除首段外的段落，节奏阈值掩盖了这一点。
