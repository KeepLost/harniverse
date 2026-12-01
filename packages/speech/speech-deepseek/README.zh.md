# @deepseek-ai/dsh-speech-deepseek

[English](README.md) | 中文

`ctx.speech` 的 DeepSeek 云端识别器提供方，注册为 `'deepseek'`。每段录音一次多部分 `POST /v1/tools/asr`；服务自行检测语言并按音频时长计费，因此不重试任何请求。

## 请求

`baseURL`（默认 `https://api.deepseek.com/v1/tools`）、`apiKeyEnv`（默认 `DEEPSEEK_API_KEY`）、`timeoutMs`（30 秒，单次请求连同响应体的上限）、`maxRequestBytes`（8 MiB）与 `maxDurationSeconds`（120，单段录音的两项上限），以及 `maxResponseBytes`（64 KiB，读取的最大响应）。

API key 来自凭据接缝——即模型页写入的同一个 `DEEPSEEK_API_KEY`——每次检查与每次请求都重新解析，因此轮换后的 key 立即生效，未存储时不发送任何内容：`inspect` 回答 `unprepared` 并附存储指引。没有凭据接缝时，启动环境就是整个凭据面。识别器在“设置 → 语音输入”中选择；发行版默认仍为 `off`，用户选择之前不会有音频离开主机。

录音必须是规范的 16 kHz 单声道 PCM16 WAV（即输入框产出的格式），原样作为按字节编码的请求体中唯一的 `file` 字段发送（undici 的 `FormData` 泵在上传过早取消时会以未处理拒绝结束）。重定向一律拒绝。HTTP 401 仅凭状态码分类；400 与 413 表示录音被拒，402 表示余额耗尽，404 表示该部署不提供识别 API，408 与 504 表示超时，429 与 503 表示限流，其余状态按其数字报告。服务自身的说明随失败一起返回，最多保留 200 个字符。

## Model Experience

### Cloud transcription results

#### What the model sees

识别出的 `{ text }` 只成为用户可见的输出；不直接进入任何模型请求。

#### Token effect

无；识别器不贡献任何 token——只有它返回的文本可能进入草稿。

#### KV Cache effect

无；本包既不组装也不发送提供方请求。

## Known Limitations and Deferred Work

- **不做流式识别，也不接受语言提示** —— 每段完整录音一次请求；服务自行检测语言，因此 `language` 偏好在此没有作用。
- **不提供账号登录** —— 官方提供方还可通过 DeepSeek 账号鉴权；Harniverse 只持有 API key。
- **不做响应缓存** —— 相同录音会重复计费；输入框不会自行重放录音。
