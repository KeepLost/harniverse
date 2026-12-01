/** One request to the DeepSeek speech recognition API: multipart encoding, bounded response reading, and classification. */
import { randomUUID } from 'node:crypto'
import { userAgent } from '@deepseek-ai/dsh-identity'
import { validateWav } from '@deepseek-ai/dsh-speech'
import type { SpeechTranscribeInput, SpeechTranscribeResult } from '@deepseek-ai/dsh-speech'
import type { Config } from './config.ts'
import type { FetchLike } from './types.ts'

/** Path of the speech recognition API under the configured base URL. */
export const ASR_PATH = '/asr'
/** Longest service message kept in an error. */
const MESSAGE_LIMIT = 200

/** Failure classes of the documented error statuses; any other status is reported by its number. */
const STATUS_FAILURES: ReadonlyMap<number, string> = new Map<number, string>([
  [400, 'rejected the recording'], [402, 'reported an exhausted balance'], [404, 'is not served by this deployment'],
  [408, 'timed out'], [413, 'rejected the recording'], [429, 'is rate limiting the request'],
  [503, 'is rate limiting the request'], [504, 'timed out'],
])

/** An encoded multipart body. */
export interface MultipartBody {
  readonly body: Uint8Array<ArrayBuffer>
  readonly contentType: string
}

class ResponseTooLarge extends Error {}

/**
 * Encode the recording as the single `file` field of a multipart body. The body is bytes rather than `FormData`,
 * because undici's `FormData` pump rejects unhandled when an upload is cancelled before the body is read.
 * @param recording - canonical WAV bytes.
 * @returns the body and its content type.
 */
export function multipartBody(recording: Uint8Array): MultipartBody {
  const boundary = `dsh-speech-${randomUUID()}`
  // A copy into a fresh ArrayBuffer keeps the body a `BodyInit` for fetch.
  const body = new Uint8Array(Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
    recording,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]))
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

/**
 * Measure a canonical 16 kHz mono PCM16 WAV recording against the service limits before anything is sent.
 * @param recording - decoded wire bytes.
 * @param maxDurationSeconds - longest admitted duration.
 * @param maxBytes - largest admitted recording.
 * @returns the recording duration in seconds.
 * @throws `Error` naming the violated limit.
 */
export function recordingSeconds(recording: Uint8Array, maxDurationSeconds: number, maxBytes: number): number {
  let seconds: number
  try {
    seconds = validateWav(recording, { maxDurationSeconds })
  } catch (error) {
    // The validator always throws an `Error` naming the violated expectation.
    throw new Error(`the recording is not an admitted WAV: ${(error as Error).message}`, { cause: error })
  }
  if (recording.byteLength > maxBytes) {
    throw new Error(`the recording is ${String(recording.byteLength)} bytes; the service accepts at most ${String(maxBytes)}`)
  }
  return seconds
}

/** Name a transport failure with its underlying cause, which fetch wraps as `fetch failed`. */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message
}

/** Classify an interrupted request: the caller's abort propagates, the deadline names itself, the rest is transport. */
function interrupted(error: unknown, signal: AbortSignal | undefined, timeout: AbortSignal, timeoutMs: number): Error {
  signal?.throwIfAborted()
  if (timeout.aborted) return new Error(`the cloud recognizer did not answer within ${String(timeoutMs)} ms`)
  return new Error(`the cloud recognizer request failed: ${describe(error)}`)
}

/** Read the body up to `limit` bytes; leaving the loop returns the stream iterator, which cancels the body. */
async function readBounded(response: Response, limit: number): Promise<string> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of response.body ?? []) {
    total += chunk.byteLength
    if (total > limit) throw new ResponseTooLarge(`response exceeds ${String(limit)} bytes`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function recognizedText(json: unknown): string | undefined {
  const text = (json as { text?: unknown } | null)?.text
  return typeof text === 'string' ? text : undefined
}

/** The service's own message of a failure body, bounded; a body of another shape yields none. */
function serviceMessage(json: unknown): string | undefined {
  const message = (json as { error?: { message?: unknown } } | null)?.error?.message
  return typeof message === 'string' ? message.slice(0, MESSAGE_LIMIT) : undefined
}

/** Classify a complete answer: recognized text under 200, otherwise the status with the service's own message. */
function classify(status: number, body: string): SpeechTranscribeResult {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch (_notJson) {
    // A gateway page or a truncated body is no service answer; its content stays out of errors.
    json = undefined
  }
  if (status === 200) {
    const text = recognizedText(json)
    if (text === undefined) throw new Error('the cloud recognizer returned an invalid result')
    return { text: text.trim() }
  }
  const outcome = STATUS_FAILURES.get(status) ?? `answered HTTP ${String(status)}`
  const message = serviceMessage(json)
  throw new Error(`the DeepSeek speech recognition service ${outcome}${message === undefined ? '' : `: ${message}`}`)
}

/**
 * Send one recording and classify the answer. The service bills by duration and offers no idempotency key, so no
 * request is retried; redirects are refused.
 * @param input - WAV bytes; the language hint is ignored because the service detects the language itself.
 * @param config - endpoint, credential name, and the request bounds.
 * @param apiKey - the resolved API key.
 * @param fetchImpl - injectable transport.
 * @param signal - caller cancellation.
 * @returns recognized text; empty when no speech was recognized.
 * @throws `Error` with the user-readable outcome of every refusal and failure.
 */
export async function transcribeOnce(
  input: SpeechTranscribeInput,
  config: Config,
  apiKey: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<SpeechTranscribeResult> {
  recordingSeconds(input.wav, config.maxDurationSeconds, config.maxRequestBytes)
  signal?.throwIfAborted()
  const { body, contentType } = multipartBody(input.wav)
  const timeout = AbortSignal.timeout(config.timeoutMs)
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let response: Response
  try {
    response = await fetchImpl(`${config.baseURL}${ASR_PATH}`, {
      method: 'POST', redirect: 'error', signal: combined,
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': contentType, 'user-agent': userAgent() },
      body,
    })
  } catch (error) {
    throw interrupted(error, signal, timeout, config.timeoutMs)
  }
  // The status alone decides a rejected key, before a body read of any size can fail.
  if (response.status === 401) {
    try {
      await response.body?.cancel()
    } catch (_cancelFailed) {
      // The status already decided the outcome.
    }
    throw new Error('the DeepSeek API key was rejected (HTTP 401)')
  }
  let text: string
  try {
    text = await readBounded(response, config.maxResponseBytes)
  } catch (error) {
    if (error instanceof ResponseTooLarge) throw new Error(`the cloud recognizer answer exceeds ${String(config.maxResponseBytes)} bytes`)
    throw interrupted(error, signal, timeout, config.timeoutMs)
  }
  return classify(response.status, text)
}
