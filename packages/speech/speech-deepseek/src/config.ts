/** Deployment configuration of the DeepSeek cloud recognizer. */
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'

/** Base URL of the official DeepSeek tools API; the recognizer posts to `/asr` under it. */
export const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1/tools'
/** Credential holding the API key when the row names none. */
export const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY'
/** Largest recording the service accepts, in bytes. */
export const DEFAULT_MAX_REQUEST_BYTES = 8 * 1024 * 1024
/** Longest recording the service accepts, in seconds. */
export const DEFAULT_MAX_DURATION_SECONDS = 120
/** Largest response body read, in bytes; a larger body fails the request. */
export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024

/** Cloud recognition deployment configuration; every field has a shipped default. */
export interface Config {
  /** Base URL of the DeepSeek tools API; the recognizer posts to `/asr` under it. */
  readonly baseURL: string
  /** Name of the credential holding the API key; resolved through the credentials seam for every request. */
  readonly apiKeyEnv: string
  /** Bound of one request including its response body. */
  readonly timeoutMs: number
  /** Largest recording, in bytes, sent to the service. */
  readonly maxRequestBytes: number
  /** Longest recording, in seconds, sent to the service. */
  readonly maxDurationSeconds: number
  /** Largest response body read, in bytes; a larger body fails the request. */
  readonly maxResponseBytes: number
}

/** Validate deployment-varying cloud choices at plugin activation. */
export const Config: z<Partial<Config>, Config> = z.object({
  baseURL: z.string().pattern(/^https?:\/\/[^/\s?#@]+/).default(DEFAULT_BASE_URL),
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV),
  timeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(30_000),
  maxRequestBytes: z.natural().min(1).default(DEFAULT_MAX_REQUEST_BYTES),
  maxDurationSeconds: z.number().min(1).default(DEFAULT_MAX_DURATION_SECONDS),
  maxResponseBytes: z.natural().min(1).default(DEFAULT_MAX_RESPONSE_BYTES),
})
