# @deepseek-ai/dsh-text-to-speech

[English](README.md) | 中文

语音合成 Service Definition（`ctx.textToSpeech`）：按名称注册、输出 16 位单声道 PCM 的提供方注册表。Web 应用以普通行加载它，与 DeepSeek 提供方（`@deepseek-ai/dsh-text-to-speech-deepseek`）和朗读 Remote（`@deepseek-ai/dsh-read-aloud`）并列。服务自身不合成任何内容，也绝不会把文本发给请求所指之外的任何提供方。

## 注册表

提供方插件在 `ctx.effect()` 内注册一个 `SynthesisProvider`：其 `info`（品牌化的 `id`、显示名、`host-local` 或 `cloud`、`pcm-s16le` 单声道 PCM 的采样率、`maxCharacters`，以及非空的 `voices` 列表，第一个音色即默认音色）、可选的 `availability()` 检查，以及返回音频字节异步可迭代对象的 `synthesize(input, signal)`。重复的 id 与空的音色列表会被拒绝，且不会替换已注册的提供方。`register()` 返回的处置器幂等：它移除提供方、中止该提供方每条流收到的 signal，并只 join 进行中的提供方调用，因此无人拉取的流绝不会拖延卸载。

消费者用 `listProviders()` 读取已注册的事实，用 `provider(id)` 取单个提供方，用 `resolve({ provider, text, voice })` 固定确切的提供方与音色——超过 `maxCharacters` 的文本与提供方未提供的音色会显式失败，省略音色则选用提供方的第一个音色——再拉取 `synthesize(spec, signal)`，其取消信号由调用方的 signal 与注册的生命期合并而成。

提供方通过抛出带有一个 `SynthesisFailureCode` 的 `SpeechSynthesisError` 报告已分类的失败：`api-key-invalid`、`rate-limited`、`quota-exceeded`、`service-unavailable`、`text-rejected`、`timeout` 或 `service-error`。消费者本地化代码，并把消息保留为 Host 诊断。

`availability()` 与凭据一样按调用解析：需要已存储 key 的提供方回答 `ready`、带 `api-key-missing` 的 `unavailable`，或带诊断的 `failed`，因此轮换或删除 key 会在下一次检查立即生效，无需重启。

## Model Experience

### Synthesized audio

#### What the model sees

无：`ctx.textToSpeech` 注册表只路由消费者已经持有的文本；它产生的提示词、schema 或结果都不进入任何模型请求。

#### Token effect

无；不贡献、替换或限制任何 token。

#### KV Cache effect

无影响；不改变任何模型请求、消息或 Session 事件。

## Known Limitations and Deferred Work

- **每个请求只有一个提供方，没有回退** —— 请求只指明一个提供方，缺失时以 `service-unavailable` 失败；注册表绝不尝试另一个。音频仅限 16 位单声道 PCM，且无人拉取的流在首次拉取前不持有任何提供方调用。
