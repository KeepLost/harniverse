/**
 * DeepSeek cloud speech recognizer provider. Registers the `'deepseek'` recognizer into `ctx.speech`; one
 * transcription POSTs the complete recording as the single `file` field of a multipart request to `/v1/tools/asr`
 * under the configured base URL, authenticated with the DeepSeek API key resolved through the credentials seam.
 * The service bills by audio duration, so no request is retried.
 * @module @deepseek-ai/dsh-speech-deepseek
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-credentials'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { Config } from './config.ts'
import { resolveApiKey } from './credential.ts'
import { internals } from './internals.ts'
import { createDeepSeekRecognizer, RECOGNIZER_ID } from './recognizer.ts'

export { Config } from './config.ts'

/** Cordis plugin name. */
export const name = 'speech-deepseek'
/** The recognizer registry this provider registers into. */
export const inject = ['speech']

/**
 * Register the cloud recognizer.
 * @param ctx - host context carrying `ctx.speech`; `ctx.credentials` is optional and read per request.
 * @param config - validated deployment configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const ref = credentialRef(config.apiKeyEnv)
  ctx.speech.registerRecognizer(RECOGNIZER_ID, createDeepSeekRecognizer(
    config,
    () => resolveApiKey(ctx, ref),
    (url, init) => internals.fetch(url, init),
  ))
}
