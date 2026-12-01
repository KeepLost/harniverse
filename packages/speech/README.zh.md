# speech/ — 语音输入能力族

[English](README.md) | 中文

该能力族把麦克风录音变成输入框文本：一个识别器 seam、三个随仓识别器（本机 SenseVoice、OpenAI 兼容云端链与 DeepSeek 云端 API）、一个设置命名空间，以及一个浏览器面（输入框麦克风与其设置分区）。

| 包 | 角色 | ctx key |
|---|---|---|
| [`speech/`](speech/README.md) | 定义识别器注册表、偏好与 WAV 准入校验 | `ctx.speech` |
| [`speech-sensevoice/`](speech-sensevoice/README.md) | 本机 SenseVoice 提供方：锁定 sha256 的资产、有序来源回退、懒加载原生绑定 | 注册于 `ctx.speech` |
| [`speech-openai/`](speech-openai/README.md) | 走有序 endpoint 链的 OpenAI 兼容云端提供方 | 注册于 `ctx.speech` |
| [`speech-deepseek/`](speech-deepseek/README.md) | 走 `/v1/tools/asr` 的 DeepSeek 云端提供方，以已存储的 `DEEPSEEK_API_KEY` 鉴权 | 注册于 `ctx.speech` |
| [`speech-settings/`](speech-settings/README.md) | 持久化 `speech` 设置命名空间并桥接进注册表 | 注册于 `ctx.settings` |
| [`text-to-speech/`](text-to-speech/README.md) | 定义语音合成注册表：按名称注册、输出 16 位单声道 PCM 的提供方、请求解析与已分类的失败 | `ctx.textToSpeech` |
| [`text-to-speech-deepseek/`](text-to-speech-deepseek/README.md) | 走 `/v1/tools/tts` 的 DeepSeek 云端合成器，以已存储的 `DEEPSEEK_API_KEY` 鉴权，每段文本一次计费请求，不重试 | 注册于 `ctx.textToSpeech` |
| [`read-aloud/`](read-aloud/README.md) | `readAloud` Remote：把已存储的助手回复规划成段落，并通过 `ctx.textToSpeech` 每次调用合成一段 | `ctx.readAloud` |

浏览器半边位于 [`client/ui-voice-input`](../client/ui-voice-input/README.md)；Remote 面（`speech.transcribe`、`speech.prepare`，能力 `harniverse.operate`）位于 API 网关。朗读线有其自己的浏览器半边 [`client/ui-read-aloud`](../client/ui-read-aloud/README.md)，以及子系统页面 [read-aloud.md](../../docs/subsystems/read-aloud.md)。吸收决策与验证记录见[语音输入 Agent Note](../../.agents/notes/implemented/feature/2026-10-03-voice-input.md)。
