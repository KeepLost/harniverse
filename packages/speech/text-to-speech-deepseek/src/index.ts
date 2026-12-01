/**
 * DeepSeek cloud speech synthesizer provider. Registers one provider into `ctx.textToSpeech`; each text goes to
 * `POST /tts` under the configured base URL, authenticated with the DeepSeek API key resolved through the credentials
 * seam, and comes back as 24 kHz PCM. The service bills every submitted character, so no request is retried. Activation
 * sends no text and contacts no service.
 * @module @deepseek-ai/dsh-text-to-speech-deepseek
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-credentials'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { SpeechSynthesisError } from '@deepseek-ai/dsh-text-to-speech'
import type { SynthesisAvailability, SynthesisInput, SynthesisProviderId } from '@deepseek-ai/dsh-text-to-speech'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { Config, VOICES } from './config.ts'
import { resolveApiKey } from './credential.ts'
import { internals } from './internals.ts'
import { assertNever } from './never.ts'
import { describeTransport, openSynthesis, TTS_PATH } from './request.ts'

export { Config } from './config.ts'

/** Cordis plugin name. */
export const name = 'text-to-speech-deepseek'
/** The synthesis registry this provider registers into; `ctx.credentials` is optional and read per request. */
export const inject = ['textToSpeech']

/** The API bills and limits a request by 10,000 units where a Chinese character counts two, so 5,000 code units always fit. */
const MAX_CHARACTERS = 5_000
/** Sample rate of the API's `pcm` format. */
const SAMPLE_RATE = 24_000
/** Abort code of the per-chunk idle deadline. */
const IDLE = 'TTS_AUDIO_IDLE'
const LOG_TAG = '[text-to-speech-deepseek]'

/**
 * Register the cloud synthesizer. Its key is resolved again for every inspection and request, so a rotated key applies
 * at once and nothing is sent while none is stored.
 * @param ctx - host context carrying `ctx.textToSpeech`; `ctx.credentials` is optional and read per request.
 * @param config - validated deployment configuration.
 * @throws `Error` when the configured voice is not one the service offers.
 */
export function apply(ctx: Context, config: Config): void {
  if (!VOICES.includes(config.voice)) {
    throw new Error(`text-to-speech-deepseek: voice "${config.voice}" is not offered; use one of ${VOICES.join(', ')}`)
  }
  const ref = credentialRef(config.apiKeyEnv)
  // The configured voice leads the list, so it is the provider's default.
  const voices = [config.voice, ...VOICES.filter(voice => voice !== config.voice)]
  ctx.effect(() => ctx.textToSpeech.register({
    info: {
      id: config.providerId as SynthesisProviderId, name: 'DeepSeek', location: 'cloud',
      audio: { encoding: 'pcm-s16le', sampleRate: SAMPLE_RATE }, maxCharacters: MAX_CHARACTERS, voices,
    },
    availability: () => inspect(ctx, ref),
    synthesize: (input, signal) => synthesize(ctx, config, ref, input, signal),
  }), 'text-to-speech-deepseek: provider')
}

/** Ready while the API key resolves; the inspection reads the credential the way a request would and contacts no service. */
async function inspect(ctx: Context, ref: CredentialRef): Promise<SynthesisAvailability> {
  try {
    return (await resolveApiKey(ctx, ref)) !== undefined
      ? { phase: 'ready' }
      : { phase: 'unavailable', reason: 'api-key-missing' }
  } catch (error) {
    return { phase: 'failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Bound each wait for audio and name the outcome: the idle deadline is `timeout`, the caller's abort propagates, and
 * an unclassified rejection is a transport failure.
 */
async function* synthesize(
  ctx: Context, config: Config, ref: CredentialRef, input: SynthesisInput, caller: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const consumer = new AbortController()
  using watchdog = idleWatchdog(AbortSignal.any([consumer.signal, caller]), config.idleTimeoutMs, IDLE)
  const audio = request(ctx, config, ref, input, watchdog.signal)
  try {
    for (;;) {
      const next = await watchdog.next(audio)
      if (next.done === true) return
      yield next.value
    }
  } catch (error) {
    if (timeoutOf(watchdog.signal, IDLE) !== undefined) {
      throw new SpeechSynthesisError('timeout', `No audio arrived within ${config.idleTimeoutMs} ms`, { cause: error })
    }
    caller.throwIfAborted()
    if (error instanceof SpeechSynthesisError) throw error
    throw new SpeechSynthesisError('service-unavailable', `Cloud synthesis request failed: ${describeTransport(error)}`, { cause: error })
  } finally {
    // The abort ends the request's I/O; a request suspended at a yielded chunk needs no return.
    consumer.abort()
  }
}

/** One authorized request: its classified head, then the audio body. */
async function* request(
  ctx: Context, config: Config, ref: CredentialRef, input: SynthesisInput, signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const apiKey = await resolveApiKey(ctx, ref)
  if (apiKey === undefined || apiKey === '') {
    throw new SpeechSynthesisError('api-key-invalid',
      `the cloud synthesizer has no API key; store ${ref} through the credentials service (the web Models page writes it)`)
  }
  const url = `${config.baseURL}${TTS_PATH}`
  const path = new URL(url).pathname
  const opened = await openSynthesis(
    { url, apiKey, text: input.text, voice: input.voice },
    (target, init) => internals.fetch(target, init),
    signal,
  )
  switch (opened.kind) {
    case 'audio': {
      let received = 0
      try {
        for await (const chunk of opened.body) {
          received += chunk.byteLength
          yield chunk
        }
      } catch (error) {
        if (signal.aborted) throw error
        ctx.logger.error(LOG_TAG, `${path} audio ended early after ${received} bytes: ${describeTransport(error)}`)
        throw new SpeechSynthesisError('service-error', `Cloud synthesis audio ended early after ${received} bytes`, { cause: error })
      }
      if (received === 0) throw new SpeechSynthesisError('service-error', 'Cloud synthesis returned no audio')
      return
    }
    case 'failed':
      ctx.logger.error(LOG_TAG, `${path} failed (${opened.code}): ${opened.diagnostic}`)
      throw new SpeechSynthesisError(opened.code, opened.code === 'api-key-invalid'
        ? `The DeepSeek API key was rejected (${opened.diagnostic})`
        : `Cloud synthesis failed: ${opened.diagnostic}`)
    /* v8 ignore next -- closed-union exhaustiveness guard; a response kind outside `Opened` fails to type-check. */
    default:
      return assertNever(opened)
  }
}
