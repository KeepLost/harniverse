# @deepseek-ai/dsh-text-to-speech-deepseek

[English](README.md) | 中文

`ctx.textToSpeech` 的 DeepSeek 云端语音合成提供方，默认注册为 `'deepseek-tts'`。每段文本通过一次 `POST /tts` 发送到配置的基础 URL 之下，以分块的无头、有符号 16 位小端单声道 PCM（24 kHz，`content-type: audio/pcm; rate=24000; encoding=signed-integer; bits=16; channels=1`）返回。服务按提交的字符计费，因此不重试任何请求。激活时不发送任何文本，也不联系任何服务。

## Request

`providerId`（默认 `'deepseek-tts'`）是朗读行选择的注册 id。`baseURL`（默认 `https://api.deepseek.com/v1/tools`）指明 `/tts` 路径所追加到的 tools API。`apiKeyEnv`（默认 `DEEPSEEK_API_KEY`）指明保存 API key 的凭据。`voice`（默认 `'stella'`，女声；`tide` 为男声）排在提供方音色列表首位，因此它是未指定音色的请求所用的音色；激活时会拒绝服务未提供的音色。`idleTimeoutMs`（30,000）限定消费者拉取期间等待下一段音频字节的时间（含首字节），`408`/`504` 应答与沉默的服务都报告为 `timeout`。

API key 来自凭据接缝——即模型页写入的同一个 `DEEPSEEK_API_KEY`——每次可用性检查与每次请求都重新解析，因此轮换后的 key 立即生效，未存储时不发送任何内容：提供方回答带 `api-key-missing` 的 `unavailable`，合成尝试则以带存储指引的 `api-key-invalid` 失败。没有凭据接缝时，启动环境就是整个凭据面。

每个请求携带 `text`、`voice_id`、`format: "pcm"` 与 `filter_markdown: false`，因为调用方发送的已是纯文本；重定向一律拒绝。HTTP 401 仅凭状态码分类为 `api-key-invalid`；400 与 413 表示 `text-rejected`，402 表示 `quota-exceeded`，404 表示 `service-unavailable`，408 与 504 表示 `timeout`，429 与 503 表示 `rate-limited`，其余状态为 `service-error`。状态 200 下的 JSON 体是错误报告而非音频。服务自身的说明随失败一起返回，从至多 16 KiB 的响应体中读取并最多保留 200 个字符；没有音频的应答或音频提前结束的应答为 `service-error`；传输失败为 `service-unavailable`。失败以 `[text-to-speech-deepseek]` 前缀记录端点路径、状态码与服务的说明，绝不记录文本或 key。

API 按字符计费，其中中文字符计两个，每次请求最多 10,000 个单位，因此提供方声明 `maxCharacters: 5000`。

## Model Experience

### Cloud synthesis audio

#### What the model sees

无：提供方把消费者已经持有的文本发送到 `POST /tts` 并返回临时音频；它产生的提示词、schema 或结果都不进入任何模型请求。

#### Token effect

无；不贡献、替换或限制任何 token。

#### KV Cache effect

无影响；不改变任何模型请求、消息或 Session 事件。

## Known Limitations and Deferred Work

- **无法区分完整与截断** —— PCM 流不携带长度，因此在全部音频发出之前干净结束的应答无法与完整应答区分。服务从文本检测语言，不接受语种选择，也不接受语速。
- **可用性是拉取而非推送** —— 提供方不缓存可用性，想知道是否存储了 key 的消费者需按调用执行 `availability()`；凭据变化时没有任何通知。
- **只有一种凭据** —— 仅支持 API key；官方提供方的账号登录在此不提供。
