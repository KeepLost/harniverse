/**
 * The speech synthesis Service Definition (`ctx.textToSpeech`). It owns the
 * registry of named synthesis providers and request resolution; cloud execution
 * lives in provider plugins (`@deepseek-ai/dsh-text-to-speech-deepseek`) and
 * paced read-aloud lives in `@deepseek-ai/dsh-read-aloud`.
 * @module @deepseek-ai/dsh-text-to-speech
 */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { SpeechSynthesisError } from './failure.ts'
import type {
  SynthesisProvider, SynthesisProviderId, SynthesisProviderInfo, SynthesisRequest, SynthesisSpec,
} from './types.ts'

export type * from './types.ts'
export { SpeechSynthesisError } from './failure.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Speech synthesis provider registry. */
    textToSpeech: TextToSpeech
  }
}

interface Registration {
  readonly provider: SynthesisProvider
  readonly lifetime: AbortController
  /** Provider calls in flight; withdrawal joins them. */
  readonly calls: Set<Promise<unknown>>
}

/**
 * Process-wide registry of speech synthesis providers. Load it as a plugin and
 * it registers as `ctx.textToSpeech`; providers register into it and consumers
 * resolve a text against one named provider, then pull its audio.
 */
export default class TextToSpeech extends Service {
  private readonly providers = new Map<SynthesisProviderId, Registration>()
  private readonly lifetime = new AbortController()

  constructor(ctx: Context) {
    super(ctx, 'textToSpeech')
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('Speech synthesis service disposed'))
      await Promise.all([...this.providers.values()].map(registration => this.withdraw(registration)))
    })
  }

  /**
   * Register one synthesizer; a duplicate id fails without replacing the original.
   * @param provider - synthesizer owned by the contributing fiber.
   * @returns idempotent disposer which rejects later pulls, cancels, and joins provider calls in flight.
   */
  register(provider: SynthesisProvider): () => Promise<void> {
    this.lifetime.signal.throwIfAborted()
    const { id } = provider.info
    if (this.providers.has(id)) throw new Error(`Speech synthesis provider already registered: ${id}`)
    if (provider.info.voices.length === 0) throw new Error(`Speech synthesis provider lists no voice: ${id}`)
    const registration: Registration = { provider, lifetime: new AbortController(), calls: new Set() }
    this.providers.set(id, registration)
    return async () => { await this.withdraw(registration) }
  }

  private async withdraw(registration: Registration): Promise<void> {
    if (this.providers.get(registration.provider.info.id) !== registration) return
    this.providers.delete(registration.provider.info.id)
    registration.lifetime.abort(new Error('Speech synthesis provider unloaded'))
    await Promise.allSettled(registration.calls)
  }

  /**
   * List every registered provider's facts.
   * @returns provider facts in registration order.
   */
  listProviders(): readonly SynthesisProviderInfo[] {
    return [...this.providers.values()].map(({ provider }) => provider.info)
  }

  /**
   * Look up one registered provider.
   * @param id - registration id.
   * @returns the provider, or undefined while none is registered under that id.
   */
  provider(id: SynthesisProviderId): SynthesisProvider | undefined {
    return this.providers.get(id)?.provider
  }

  /**
   * Pin the named provider and the voice. A missing provider, a text over the
   * provider's limit, and a voice the provider does not offer fail explicitly.
   * @param request - the provider to speak through, the complete text, and optionally its voice.
   * @returns provider-pinned input for {@link TextToSpeech.synthesize}.
   */
  resolve(request: SynthesisRequest): SynthesisSpec {
    const provider = this.providers.get(request.provider)?.provider
    if (provider === undefined) {
      throw new SpeechSynthesisError('service-unavailable', `Speech synthesis provider is unavailable: ${request.provider}`)
    }
    const { id, maxCharacters } = provider.info
    if (request.text.length > maxCharacters) {
      throw new Error(`Speech synthesis provider ${id} accepts at most ${maxCharacters} characters, got ${request.text.length}`)
    }
    // `register()` refused an empty list, so the first voice exists.
    const voice = request.voice === undefined ? provider.info.voices[0] as string : this.offered(provider, request.voice)
    return { provider, text: request.text, voice }
  }

  /** Refuse a voice that the provider does not offer; such a value cannot come from any offered choice. */
  private offered(provider: SynthesisProvider, voice: string): string {
    if (!provider.info.voices.includes(voice)) throw new Error(`Speech synthesis provider ${provider.info.id} offers no voice ${voice}`)
    return voice
  }

  /**
   * Speak through exactly the resolved provider; no fallback sends text elsewhere. A stream nobody pulls holds no
   * provider call: withdrawal aborts the provider's signal and joins only calls in flight.
   * @param spec - resolved input; a withdrawn or replaced registration is rejected.
   * @param signal - caller cancellation.
   * @returns the provider's audio; pulls after cancellation or withdrawal reject.
   */
  synthesize(spec: SynthesisSpec, signal: AbortSignal): AsyncIterable<Uint8Array> {
    signal.throwIfAborted()
    const registration = this.providers.get(spec.provider.info.id)
    if (registration?.provider !== spec.provider) throw new Error('Resolved speech synthesis provider is no longer registered')
    const combined = AbortSignal.any([signal, registration.lifetime.signal])
    const source = spec.provider.synthesize({ text: spec.text, voice: spec.voice }, combined)[Symbol.asyncIterator]()
    const joined = <T>(call: Promise<T>): Promise<T> => {
      registration.calls.add(call)
      const settled = (): void => { registration.calls.delete(call) }
      call.then(settled, settled)
      return call
    }
    const stream: AsyncIterableIterator<Uint8Array> = {
      [Symbol.asyncIterator]: () => stream,
      next: () => joined((async () => {
        combined.throwIfAborted()
        const result = await source.next()
        combined.throwIfAborted()
        return result
      })()),
      return: () => joined((async () => {
        await source.return?.()
        return { done: true as const, value: undefined }
      })()),
    }
    return stream
  }
}
