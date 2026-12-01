/** Deployment configuration of the DeepSeek cloud speech synthesizer. */
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'

/** Base URL of the official DeepSeek tools API; the synthesizer posts to `/tts` under it. */
export const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1/tools'
/** Credential holding the API key when the row names none. */
export const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY'
/** Registration id the read-aloud row selects by default. */
export const DEFAULT_PROVIDER_ID = 'deepseek-tts'
/** `voice_id` of the API's female default voice. */
export const DEFAULT_VOICE = 'stella'
/** `voice_id` values of the API: `stella` is its female default, `tide` its male voice. */
export const VOICES: readonly string[] = [DEFAULT_VOICE, 'tide']

/** Cloud synthesis deployment configuration; every field has a shipped default. */
export interface Config {
  /** Registration id in `ctx.textToSpeech`; the read-aloud row selects this exact id. */
  readonly providerId: string
  /** Base URL of the DeepSeek tools API; the synthesizer posts to `/tts` under it. */
  readonly baseURL: string
  /** Name of the credential holding the API key; resolved through the credentials seam for every request. */
  readonly apiKeyEnv: string
  /** Voice every synthesis speaks with when the caller names none; one of `stella` and `tide`. */
  readonly voice: string
  /** Longest wait, in milliseconds, for the next audio bytes while a consumer is asking, the first bytes included. */
  readonly idleTimeoutMs: number
}

/** Validate deployment-varying cloud choices at plugin activation. */
export const Config: z<Partial<Config>, Config> = z.object({
  providerId: z.string().min(1).default(DEFAULT_PROVIDER_ID),
  baseURL: z.string().pattern(/^https?:\/\/[^/\s?#@]+/).default(DEFAULT_BASE_URL),
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV),
  voice: z.string().default(DEFAULT_VOICE),
  idleTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(30_000),
})
