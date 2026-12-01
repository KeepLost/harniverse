# 朗读

[English](read-aloud.md) | 中文

朗读会念出一条已完成的助手回复。它有三个角色：[合成 Service Definition](../../packages/speech/text-to-speech/README.md) 把文本路由到指定名称的提供方，[DeepSeek 提供方](../../packages/speech/text-to-speech-deepseek/README.md) 调用云端 API，[朗读 Remote](../../packages/speech/read-aloud/README.md) 为浏览器规划并合成回复。Web 应用把它们与[消息控件](../../packages/client/ui-read-aloud/README.md)组合在一起。

Source: [`packages/speech/read-aloud/src/index.ts`](../../packages/speech/read-aloud/src/index.ts)

## 合成缝

`SynthesisProviderId` 为注册身份打上品牌。`SynthesisProviderInfo` 携带显示名、`host-local` 或 `cloud` 位置、提供方 16 位单声道 PCM 的采样率、`maxCharacters`（一次调用接受的最长文本），以及 `voices`（它所朗读的音色 id，第一项为默认音色）。`SynthesisRequest` 指明提供方并携带文本与可选音色；`resolve()` 固定该提供方与音色——未指定音色时取提供方的第一个音色——并返回捕获该提供方实例的 `SynthesisSpec`。提供方缺失与文本超限都会显式失败，且没有任何回退会把文本发往别处。

```ts
import type { Branded } from '@deepseek-ai/dsh-brand'

type SynthesisProviderId = Branded<'SynthesisProviderId'>

/** The one audio encoding every provider streams: headerless signed 16-bit little-endian PCM, one channel. */
interface SynthesisAudioFormat {
  readonly encoding: 'pcm-s16le'
  /** Samples per second. */
  readonly sampleRate: number
}

/** Public provider facts; credentials and endpoints are excluded. */
interface SynthesisProviderInfo {
  readonly id: SynthesisProviderId
  readonly name: string
  readonly location: 'host-local' | 'cloud'
  readonly audio: SynthesisAudioFormat
  /** Longest text, in UTF-16 code units, that one synthesis call accepts. */
  readonly maxCharacters: number
  /** Ids of the voices the provider speaks with, in menu order; never empty, and the first is its default. */
  readonly voices: readonly string[]
}

/** Whether a provider synthesizes now; `failed` carries a Host diagnostic for a configuration that does not resolve. */
type SynthesisAvailability =
  | { readonly phase: 'ready' }
  | { readonly phase: 'unavailable'; readonly reason: 'api-key-missing' }
  | { readonly phase: 'failed'; readonly message: string }

/** Plain text to speak and the voice that speaks it; markup is spoken as written. */
interface SynthesisInput {
  readonly text: string
  /** One of the provider's `info.voices`. */
  readonly voice: string
}

/** One replaceable synthesizer. It owns its availability, execution, and cancellation. */
interface SynthesisProvider {
  readonly info: SynthesisProviderInfo
  /**
   * Inspect whether the provider synthesizes now, resolving its configuration the way a synthesis would. Resolved per
   * call, like a credential, so a changed credential reaches the next inspection; absent means always ready.
   */
  availability?(): Promise<SynthesisAvailability>
  /**
   * Speak one text as a stream of audio in `info.audio`. Chunks split the byte stream at arbitrary positions, and
   * audio already yielded stays valid when a later pull fails.
   */
  synthesize(input: SynthesisInput, signal: AbortSignal): AsyncIterable<Uint8Array>
}

/** Caller input before the provider and the voice are pinned. */
interface SynthesisRequest {
  /** Id of the registered provider that speaks the text. */
  readonly provider: SynthesisProviderId
  readonly text: string
  /** Voice of the named provider; absent selects the provider's first voice. */
  readonly voice?: string
}

/** Resolved input pins the exact registered provider, including its lifetime. */
interface SynthesisSpec extends SynthesisInput {
  readonly provider: SynthesisProvider
}
```

`SynthesisProvider.synthesize()` 接收完整输入与一个合并了调用方取消和注册生命期的 `AbortSignal`，并以异步可迭代对象返回音频，其分块可在字节流的任意位置切分。`availability` 按调用解析，因此已存储、轮换或删除的凭据会在下一次检查立即生效。撤回注册会中止其所有流，并只 join 进行中的提供方调用。提供方通过抛出带 `SynthesisFailureCode` 的 `SpeechSynthesisError` 报告已分类的失败：`api-key-invalid`、`rate-limited`、`quota-exceeded`、`service-unavailable`、`text-rejected`、`timeout` 或 `service-error`。

## 分段与节奏

合成 API 按每个提交的字符计费，且合成远快于语音朗读，因此朗读绝不提交听者尚未到达的文本。`plan()` 把回复的 Markdown 归约为朗读文本——略去代码块、表格、图片、HTML 块、分隔线与脚注定义；标题、段落、引用与列表项各成一行——并把它切成 `ReadingSegment` 范围，每段估算为 `segmentSeconds` 的语音时长并在句末闭合。客户端在已持有音频剩余不超过 `dispatchBelowMs` 时请求下一个段落，停止会取消进行中的请求。因此提前停止只为已请求的段落计费，之后的段落不计费。

Typert 在此没有流模式，所以 `synthesize()` 以一次调用返回一个段落的完整 PCM（base64）。Host 在已存储的 Session 日志中按原始事件从最新一页向后分页查找消息，先刷新活跃的 Session，并在每次调用时重新读取消息；范围必须是消息在当前配置下的一个段落，因此客户端无法让其他文本被朗读。

## Remote 面

Remote 命名空间为 `readAloud`；载荷词汇位于 `@deepseek-ai/dsh-read-aloud/types`，并由 `@deepseek-ai/dsh-api-remotes/client` 再导出。

```ts
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Whether a reading can start now, and what it speaks with. `ready` while the
 * configured provider is registered, synthesizes, and offers the configured
 * voice; `unavailable` otherwise, for example while no API key is stored.
 */
type ReadAloudStatus =
  | {
    readonly state: 'ready'
    /** Voice ids of the configured provider in menu order. */
    readonly voices: readonly string[]
    /** Voice a reading started now uses; one of `voices`. */
    readonly voice: string
    /** Samples per second of the 16-bit mono PCM that `synthesize` returns. */
    readonly sampleRate: number
  }
  | { readonly state: 'unavailable' }

/** One finalized assistant message of one Session. */
interface ReadingTarget {
  readonly sessionId: SessionId
  readonly messageId: MessageId
}

/** A half-open range of UTF-16 code units in the message's read-aloud text; one synthesis request speaks it. */
interface ReadingSegment {
  readonly start: number
  readonly end: number
}

/** How to read one message: its segments, the pacing, and the audio facts. */
interface ReadingPlan {
  /** Segments in reading order; empty when the message holds no readable text. */
  readonly segments: readonly ReadingSegment[]
  /** The next segment is requested once this many milliseconds of received audio, or fewer, remain unplayed. */
  readonly dispatchBelowMs: number
  /** Samples per second of the 16-bit mono PCM that `synthesize` returns. */
  readonly sampleRate: number
  /** Voice that speaks every segment of this reading, fixed when the plan is made. */
  readonly voice: string
}

/** One segment of a plan, in the plan's voice. */
interface SegmentRequest {
  /** Session whose stored log holds the message. */
  readonly sessionId: SessionId
  /** Finalized assistant message to read. */
  readonly messageId: MessageId
  /** Start of the segment, in UTF-16 code units of the message's read-aloud text. */
  readonly start: number
  /** End of the segment, exclusive. */
  readonly end: number
  /** `ReadingPlan.voice` of the plan the segment came from. */
  readonly voice: string
}

/** The audio of one segment: a run of whole 16-bit little-endian mono samples. */
interface SegmentAudio {
  /** Base64 of the segment's complete PCM. */
  readonly pcm: string
}
```

- `status()`（能力 `harniverse.observe`）在配置的提供方已注册、可合成且提供该音色时回答 `ready`，并带上提供方的音色、配置的音色与采样率；否则回答 `unavailable`。
- `plan({ sessionId, messageId })`（`harniverse.observe`）返回计划；没有任何文本离开 Host。
- `synthesize({ sessionId, messageId, start, end, voice })`（`harniverse.operate`）为一个计划段落返回 `{ pcm }`；客户端的 `signal` 是取消参数，会终止提供方请求。

## 浏览器与 Host 的归属

Host 拥有文本与凭据。客户端只接收范围与 base64 PCM，绝不接收文本。浏览器拥有播放与节奏：每次朗读一个 `AudioContext` 首尾相接地播放各段落，其时钟决定何时该请求下一个段落，且同一时间只进行一次朗读。控件仅在 `status()` 回答 `ready` 时提供，插件每次激活询问一次，并在每次连接重置时再问。朗读不添加任何 Session 事件，也不改变任何模型输入。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxreadaloud--readaloudcontroller"></a>

### `ctx.readAloud` — `ReadAloudController`

Read-aloud calls never activate, read from, or submit to an Agent, and append no Session event.

```ts cordis-catalog
/**
 * Report whether a reading can start now and what it speaks with, so the Client offers the action only while it can.
 * @returns `ready` with the provider's voices, the configured voice, and the sample rate; `unavailable` otherwise.
 */
@Remote({ requiredCapability: 'harniverse.observe' }) async status(): Promise<ReadAloudStatus>

/**
 * Locate one finalized assistant message and cut its readable text into segments. No text leaves the Host.
 * @param target - Session and message to read.
 * @param signal - Client cancellation of the storage reads.
 * @returns the message's segments, the voice, and the pacing and audio facts.
 */
@Remote({ requiredCapability: 'harniverse.observe' }) async plan(target: ReadingTarget, signal: AbortSignal): Promise<ReadingPlan>

/**
 * Synthesize one planned segment in the plan's voice. The range must be a segment of the message under the current
 * configuration and the voice one the provider offers, so a Client cannot have other text spoken.
 * @param request - the message, one segment of its plan, and the plan's voice.
 * @param signal - Client cancellation; it ends the provider request.
 * @returns the segment's complete audio as base64 PCM.
 */
@Remote({ requiredCapability: 'harniverse.operate' }) async synthesize(request: SegmentRequest, signal: AbortSignal): Promise<SegmentAudio>
```

Source: [`packages/speech/read-aloud/src/index.ts:34`](../../packages/speech/read-aloud/src/index.ts)

<a id="ctxtexttospeech--texttospeech"></a>

### `ctx.textToSpeech` — `TextToSpeech`

Process-wide registry of speech synthesis providers. Load it as a plugin and it registers as `ctx.textToSpeech`; providers register into it and consumers resolve a text against one named provider, then pull its audio.

```ts cordis-catalog
/**
 * Register one synthesizer; a duplicate id fails without replacing the original.
 * @param provider - synthesizer owned by the contributing fiber.
 * @returns idempotent disposer which rejects later pulls, cancels, and joins provider calls in flight.
 */
register(provider: SynthesisProvider): () => Promise<void>

/**
 * List every registered provider's facts.
 * @returns provider facts in registration order.
 */
listProviders(): readonly SynthesisProviderInfo[]

/**
 * Look up one registered provider.
 * @param id - registration id.
 * @returns the provider, or undefined while none is registered under that id.
 */
provider(id: SynthesisProviderId): SynthesisProvider | undefined

/**
 * Pin the named provider and the voice. A missing provider, a text over the
 * provider's limit, and a voice the provider does not offer fail explicitly.
 * @param request - the provider to speak through, the complete text, and optionally its voice.
 * @returns provider-pinned input for {@link TextToSpeech.synthesize}.
 */
resolve(request: SynthesisRequest): SynthesisSpec

/**
 * Speak through exactly the resolved provider; no fallback sends text elsewhere. A stream nobody pulls holds no
 * provider call: withdrawal aborts the provider's signal and joins only calls in flight.
 * @param spec - resolved input; a withdrawn or replaced registration is rejected.
 * @param signal - caller cancellation.
 * @returns the provider's audio; pulls after cancellation or withdrawal reject.
 */
synthesize(spec: SynthesisSpec, signal: AbortSignal): AsyncIterable<Uint8Array>
```

Source: [`packages/speech/text-to-speech/src/index.ts:38`](../../packages/speech/text-to-speech/src/index.ts)
<!-- END GENERATED cordis-surface -->

## 失败

`readAloud/message-not-found`：Session 中没有该身份的追加来源助手消息。`readAloud/stale-plan`：范围在当前配置下不是消息的段落（`range-mismatch`），或提供方不再提供计划的音色（`voice-not-offered`）；重新规划即可解决。`readAloud/synthesis-failed`：提供方缺失或合成失败；提供方已分类时 `details.code` 带其 `SynthesisFailureCode`，`details.reason` 带 Host 诊断。计划或段落失败会结束朗读；客户端通过 `console.warn` 报告代码与消息。

## 已知限制

- 只能朗读已完成的追加来源助手消息；流式输出中的回复不能朗读。
- Markdown 归约是基于行的过程：不理解 setext 标题、自动链接与公式，`$…$` 公式按原样朗读。
- 每个段落是一次独立合成，因此语调在段落边界重启；估算针对中文与英文调校。
- 段落要完全合成后才开始播放；对除首段外的段落，节奏阈值掩盖了这一点。
