# Read-aloud

English | [中文](read-aloud.zh.md)

Read-aloud speaks a finalized assistant reply. It has three roles: the [synthesis Service Definition](../../packages/speech/text-to-speech/README.md) routes text to a named provider, the [DeepSeek provider](../../packages/speech/text-to-speech-deepseek/README.md) calls the cloud API, and the [read-aloud Remote](../../packages/speech/read-aloud/README.md) plans and synthesizes replies for the browser. The web app composes them with the [message control](../../packages/client/ui-read-aloud/README.md).

Source: [`packages/speech/read-aloud/src/index.ts`](../../packages/speech/read-aloud/src/index.ts)

## Synthesis seam

`SynthesisProviderId` brands a registration identity. `SynthesisProviderInfo` carries the display name, the `host-local` or `cloud` location, the sample rate of the provider's 16-bit mono PCM, `maxCharacters`, the longest text one call accepts, and `voices`, the ids of the voices it speaks with, whose first entry is the default. `SynthesisRequest` names the provider and holds the text and optionally a voice; `resolve()` pins that provider and the voice — the provider's first voice when none is named — and returns a `SynthesisSpec` that captures the provider instance. A missing provider and a text over the limit fail explicitly, and no fallback sends text elsewhere.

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

`SynthesisProvider.synthesize()` receives the complete input and an `AbortSignal` combining the caller's cancellation with the registration's lifetime, and returns audio as an async iterable whose chunks split the byte stream anywhere. `availability` is resolved per call, so a stored, rotated, or removed credential reaches the very next inspection. Withdrawing a registration aborts its streams and joins only the provider calls in flight. A provider reports a classified failure as `SpeechSynthesisError` with a `SynthesisFailureCode`: `api-key-invalid`, `rate-limited`, `quota-exceeded`, `service-unavailable`, `text-rejected`, `timeout`, or `service-error`.

## Segmentation and pacing

The synthesis API bills every submitted character and synthesizes much faster than a voice reads, so read-aloud never submits text the listener has not reached. `plan()` reduces the reply's Markdown to speech text — code blocks, tables, images, HTML blocks, rules, and footnote definitions are dropped; headings, paragraphs, quotes, and list items become one line each — and cuts it into `ReadingSegment` ranges, each estimated at `segmentSeconds` of speech and closed at a sentence end. The Client requests the next segment once the audio it holds has at most `dispatchBelowMs` left to play, and stopping cancels the request in flight. An early stop is therefore billed for the segments already requested and for nothing after them.

Typert has no stream mode here, so `synthesize()` returns one segment's complete PCM as base64 in one call. The Host finds the message in the stored Session log by paging raw events from the newest page backward, flushes a live Session first, and re-reads the message on every call; the range must be a segment of the message under the current configuration, so a Client cannot have other text spoken.

## Remote surface

The Remote namespace is `readAloud`; the payload vocabulary lives in `@deepseek-ai/dsh-read-aloud/types` and is re-exported by `@deepseek-ai/dsh-api-remotes/client`.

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

- `status()` (capability `harniverse.observe`) answers `ready` with the configured provider's voices, the configured voice, and the sample rate while the provider is registered, synthesizes, and offers that voice; `unavailable` otherwise.
- `plan({ sessionId, messageId })` (`harniverse.observe`) returns the plan; no text leaves the Host.
- `synthesize({ sessionId, messageId, start, end, voice })` (`harniverse.operate`) returns `{ pcm }` for one planned segment; the Client's `signal` is the cancellation parameter and ends the provider request.

## Browser and Host ownership

The Host owns the text and the credentials. The Client receives ranges and base64 PCM, never text. The browser owns playback and pacing: one `AudioContext` per reading plays segments back to back, its clock decides when the next segment is due, and one reading runs at a time. The control is offered only while `status()` answers `ready`, which the plugin asks once per activation and again on every connection reset. Read-aloud appends no Session event and changes no model input.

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

## Failures

`readAloud/message-not-found`: the Session holds no append-origin assistant message with the requested identity. `readAloud/stale-plan`: the range is not a segment of the message under the current configuration (`range-mismatch`), or the provider no longer offers the plan's voice (`voice-not-offered`); a new plan resolves it. `readAloud/synthesis-failed`: the provider is missing or the synthesis failed; `details.code` carries the provider's `SynthesisFailureCode` when it classified one and `details.reason` the Host diagnostic. A failed plan or segment ends the reading; the Client reports the code and message through `console.warn`.

## Known limitations

- Only a finalized append-origin assistant message can be read; a streaming reply cannot.
- The Markdown reduction is a line-based pass: setext headings, autolinks, and formulas are not understood, and a `$…$` formula is spoken as written.
- Each segment is a separate synthesis, so intonation restarts at a segment border; the estimate is tuned for Chinese and English.
- A segment plays only once it is fully synthesized; the pacing threshold hides this for all but the first segment.
