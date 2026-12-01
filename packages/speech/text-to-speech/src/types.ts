/**
 * Provider-neutral speech synthesis inputs, audio facts, and registration
 * metadata shared by the Service Definition (`ctx.textToSpeech`), provider
 * plugins, and consumers. The registry service lives in `./index.ts`.
 * @module @deepseek-ai/dsh-text-to-speech/types
 */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** Configured identity of one synthesis provider. */
export type SynthesisProviderId = Branded<'SynthesisProviderId'>

/** The one audio encoding every provider streams: headerless signed 16-bit little-endian PCM, one channel. */
export interface SynthesisAudioFormat {
  readonly encoding: 'pcm-s16le'
  /** Samples per second. */
  readonly sampleRate: number
}

/** Public provider facts; credentials and endpoints are excluded. */
export interface SynthesisProviderInfo {
  readonly id: SynthesisProviderId
  readonly name: string
  readonly location: 'host-local' | 'cloud'
  readonly audio: SynthesisAudioFormat
  /** Longest text, in UTF-16 code units, that one synthesis call accepts. */
  readonly maxCharacters: number
  /** Ids of the voices the provider speaks with, in menu order; never empty, and the first is its default. */
  readonly voices: readonly string[]
}

/** Why a provider refuses text until the user acts. `api-key-missing`: no credential is stored for it. */
export type SynthesisUnavailableReason = 'api-key-missing'

/** Whether a provider synthesizes now; `failed` carries a Host diagnostic for a configuration that does not resolve. */
export type SynthesisAvailability =
  | { readonly phase: 'ready' }
  | { readonly phase: 'unavailable'; readonly reason: SynthesisUnavailableReason }
  | { readonly phase: 'failed'; readonly message: string }

/**
 * Stable synthesis failure classes that consumers localize. `api-key-invalid`
 * needs another API key; `rate-limited`, `timeout` and `service-error` allow a
 * later retry; `service-unavailable` and `quota-exceeded`, an exhausted balance
 * or allowance, last until the service recovers or the balance is restored;
 * `text-rejected` needs different text.
 */
export type SynthesisFailureCode = 'api-key-invalid' | 'rate-limited' | 'quota-exceeded'
  | 'service-unavailable' | 'text-rejected' | 'timeout' | 'service-error'

/** Plain text to speak and the voice that speaks it; markup is spoken as written. */
export interface SynthesisInput {
  readonly text: string
  /** One of the provider's `info.voices`. */
  readonly voice: string
}

/** One replaceable synthesizer. It owns its availability, execution, and cancellation. */
export interface SynthesisProvider {
  readonly info: SynthesisProviderInfo
  /**
   * Inspect whether the provider synthesizes now, resolving its configuration the way a synthesis would. Resolved per
   * call, like a credential, so a changed credential reaches the next inspection; absent means always ready.
   * @returns the current availability.
   */
  availability?(): Promise<SynthesisAvailability>
  /**
   * Speak one text as a stream of audio in `info.audio`. Chunks split the byte stream at arbitrary positions, and
   * audio already yielded stays valid when a later pull fails.
   * @param input - text of at most `info.maxCharacters` code units and one of `info.voices`.
   * @param signal - caller or registration cancellation; it ends the provider's I/O even while no pull is waiting.
   * @returns audio bytes in playback order; a pull rejects with a `SpeechSynthesisError` for a classified failure.
   */
  synthesize(input: SynthesisInput, signal: AbortSignal): AsyncIterable<Uint8Array>
}

/** Caller input before the provider and the voice are pinned. */
export interface SynthesisRequest {
  /** Id of the registered provider that speaks the text. */
  readonly provider: SynthesisProviderId
  readonly text: string
  /** Voice of the named provider; absent selects the provider's first voice. */
  readonly voice?: string
}

/** Resolved input pins the exact registered provider, including its lifetime. */
export interface SynthesisSpec extends SynthesisInput {
  readonly provider: SynthesisProvider
}
