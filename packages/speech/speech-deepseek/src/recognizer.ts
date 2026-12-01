/** The `'deepseek'` recognizer: credential-bound readiness and one billed request per recording. */
import type { SpeechPreparation, SpeechRecognizer, SpeechTranscribeResult } from '@deepseek-ai/dsh-speech'
import type { SpeechTranscribeInput } from '@deepseek-ai/dsh-speech'
import type { Config } from './config.ts'
import { transcribeOnce } from './request.ts'
import type { FetchLike } from './types.ts'

/** Registration id of the recognizer in `ctx.speech`. */
export const RECOGNIZER_ID = 'deepseek'

/**
 * Build the cloud recognizer.
 * @param config - validated deployment configuration.
 * @param resolveKey - API key lookup, consulted for every inspection and request, so a rotated credential
 *   applies at once.
 * @param fetchImpl - injectable transport.
 * @returns the recognizer registered as `'deepseek'`.
 */
export function createDeepSeekRecognizer(
  config: Config,
  resolveKey: () => Promise<string | undefined>,
  fetchImpl: FetchLike,
): SpeechRecognizer {
  return {
    id: RECOGNIZER_ID,
    label: 'DeepSeek cloud',
    location: 'cloud',
    inspect: async (): Promise<SpeechPreparation> => (await resolveKey()) !== undefined
      ? { status: 'ready' }
      : {
        status: 'unprepared',
        detail: `no ${config.apiKeyEnv} is stored; store it through the credentials service (the web Models page writes it)`,
      },
    transcribe: async (input: SpeechTranscribeInput, signal?: AbortSignal): Promise<SpeechTranscribeResult> => {
      const apiKey = await resolveKey()
      if (apiKey === undefined || apiKey === '') {
        throw new Error(`the cloud recognizer has no API key; store ${config.apiKeyEnv} through the credentials service (the web Models page writes it)`)
      }
      return await transcribeOnce(input, config, apiKey, fetchImpl, signal)
    },
  }
}
