# Agent Note: the DeepSeek speech line — cloud recognition and paced read-aloud

Status: implemented

[English](2026-12-01-deepseek-speech-line.md) | 中文

## Problem

第 9 波带来两行本树没有对应物的语音条目：DeepSeek 云端识别器（第 14a 行）与建立在语音合成缝上的朗读（第 14c/d 行）。语音输入只提供 SenseVoice 或以设置里的密钥鉴权的 OpenAI 兼容链；没有任何东西能通过模型页已经存储的 `DEEPSEEK_API_KEY` 做识别。也没有任何合成：助手回复只能在屏幕上读。上游把两者建在“账号或 API key”的 `ctx.deepseekAuth` 之上，并经流式 Typert Remote 把 PCM 流到浏览器——这两条缝本树都没有。

## Decision

- **`speech-deepseek`** 注册 `'deepseek'` 识别器：每段完整录音一次多部分 `POST /v1/tools/asr`，WAV 作为按字节编码请求体中唯一的 `file` 字段，`redirect: 'error'`，因服务按时长计费而从不重试。每次检查与请求都经凭据接缝解析 key（没有该接缝时回退到 `launchEnvironmentOf`），因此轮换后的 key 立即生效，未存储时不发出任何内容。HTTP 401 仅凭状态码判读；有文档的状态码变成带服务自身说明的可读结果。默认识别器保持 `off`。
- **`text-to-speech`** 是 Service Definition（`ctx.textToSpeech`）：提供方注册表，其释放器拒绝后续拉取、中止并 join 在途调用；`resolve()` 钉住提供方与声音，拒绝超限文本或未提供的声音。
- **`text-to-speech-deepseek`** 注册 `deepseek-tts`：`POST /v1/tools/tts` 流式返回 24 kHz 有符号 16 位单声道 PCM，块间有空闲期限，失败分类沿用上游并去掉账号登录（`api-key-invalid`、`rate-limited`、`quota-exceeded`、`service-unavailable`、`text-rejected`、`timeout`、`service-error`）。
- **`read-aloud`** 是主机侧消费者与 `readAloud` Remote：`status`（observe）、`plan`（observe）——把一条已存回复的 Markdown 归约为朗读文本并切成约 30 秒估计时长的片段——以及 `synthesize`（operate），返回一段 PCM 的 base64。浏览器掌控请求节奏：当已收到且未播放的音频剩余 15 秒或更少时才请求下一段，因此提前停止的朗读从不会提交之后的片段。
- **`ui-read-aloud`** 在助手操作条上加入朗读开关，`status` 为 `ready` 之前隐藏，经 Web Audio 无缝调度播放。

两个端点都在实现前用有效 key 对生产服务做过探测（一次 3.16 秒的合成及其识别往返）；测试套件跑在回环替身与带文件凭据存储的真实 Loader 组合上。

## Alternatives considered

- **移植 `ctx.deepseekAuth`。** 它的存在是为了在账号登录与 API key 之间选择；账号族在本树是既定拒绝，这条缝只会有一个候选。
- **像上游一样经 Remote 流式传 PCM。** 我们的 Typert 没有流模式；按片段请求让每次计费合成对应一次 Remote 调用，且节奏规则不变。
- **一次请求合成整条回复。** 提前停止的朗读将已为每一段付费。
- **经鉴权的 HTTP 路由提供音频。** 在客户端已经挂载的 Remote 之外再开一条传输面，在片段粒度上没有收益。

## Consequences

在“设置 → 语音输入”中选择“DeepSeek 云端”后，录音会以已存储的 key 发往 DeepSeek；一旦存有 key 且挂载了合成器行，每条已完结助手回复的操作条都会出现朗读控件。每段是独立的合成，所以语调在片段边界重新开始；一段只在完全合成后才播放；一条在全部音频到达前干净结束的回复无法与完整回复区分。只在激活与连接重置时重新检查就绪状态。

## Testing

每个行为先 RED 后 GREEN：`speech-deepseek` 2 个文件 / 19 个测试，`text-to-speech` 6 个，`text-to-speech-deepseek` 26 个，`read-aloud` 30 个外加一个覆盖生成的 Typert 产物的 built-exports e2e，`ui-read-aloud` 32 个——五个包的每个源文件逐文件 100% 覆盖并以 100% 阈值约束；真实 Loader 组合挂载凭据存储、注册表与提供方行，并针对回环替身端到端驱动一次识别与一次合成；`ui-voice-input` 与 `speech-settings` 套件覆盖新的识别器选项；全仓 typecheck、build、改动文件 lint、knip，以及每一项文档与静态门禁逐个运行。
