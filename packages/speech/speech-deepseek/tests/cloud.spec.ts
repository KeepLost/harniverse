import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CredentialProvider, CredentialRef, ResolvedCredential } from '@deepseek-ai/dsh-credentials'
import type { SpeechPreparation } from '@deepseek-ai/dsh-speech'
import SpeechService from '@deepseek-ai/dsh-speech'
import { internals } from '../src/internals.ts'
import * as speechDeepseek from '../src/index.ts'
import { multipartBody, recordingSeconds, transcribeOnce } from '../src/request.ts'
import { createDeepSeekRecognizer } from '../src/recognizer.ts'
import type { FetchLike } from '../src/types.ts'
import { SECOND_BYTES, wav } from './fixtures/wav.ts'

const CONFIG = speechDeepseek.Config({ baseURL: 'https://api.example/v1/tools' })
const RECORDING = wav(SECOND_BYTES)
const originalFetch = internals.fetch

afterEach(() => {
  internals.fetch = originalFetch
  vi.unstubAllEnvs()
})

/** A transport that answers from a body stream of `chunks`. */
const streaming = (status: number, chunks: readonly Uint8Array[]): FetchLike => async () => new Response(new ReadableStream<Uint8Array>({
  start: (controller) => {
    for (const chunk of chunks) controller.enqueue(chunk)
    controller.close()
  },
}), { status })

/** A transport whose body stream fails after its first chunk. */
const broken = async (): Promise<Response> => new Response(new ReadableStream<Uint8Array>({
  start: (controller) => {
    controller.enqueue(new Uint8Array(8))
    controller.error(new Error('socket hang up'))
  },
}), { status: 200 })

describe('multipartBody', () => {
  it('encodes the recording as the single file field with the bytes verbatim', () => {
    const { body, contentType } = multipartBody(RECORDING)
    expect(contentType).toMatch(/^multipart\/form-data; boundary=dsh-speech-[0-9a-f-]{36}$/u)
    const text = Buffer.from(body).toString('latin1')
    const boundary = contentType.slice('multipart/form-data; boundary='.length)
    expect(text.startsWith(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`)).toBe(true)
    expect(text.endsWith('\r\n--%s--\r\n'.replace('%s', boundary))).toBe(true)
    expect(text.split('Content-Disposition').length).toBe(2)
    const start = Buffer.from(body).indexOf(Buffer.from(RECORDING))
    expect(start).toBe(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`.length)
  })
})

describe('recordingSeconds', () => {
  it('measures a canonical recording', () => {
    expect(recordingSeconds(RECORDING, 120, 8 * 1024 * 1024)).toBe(1)
  })

  it('rejects a malformed recording with the violated WAV expectation named', () => {
    expect(() => recordingSeconds(wav(SECOND_BYTES).slice(0, 10), 120, 8 * 1024 * 1024))
      .toThrow('the recording is not an admitted WAV: Audio must be a canonical 16000 Hz 1-channel PCM16 WAV recording: shorter than the 44-byte canonical header')
    expect(() => recordingSeconds(new Uint8Array([1, 2, 3]), 120, 8 * 1024 * 1024)).toThrow('shorter than the 44-byte canonical header')
  })

  it('rejects a recording past the duration or byte limit', () => {
    expect(recordingSeconds(wav(SECOND_BYTES), 2, 8 * 1024 * 1024)).toBe(1)
    expect(() => recordingSeconds(wav(SECOND_BYTES + 2), 1, 8 * 1024 * 1024)).toThrow('the recording is not an admitted WAV: Audio exceeds 1 seconds')
    expect(() => recordingSeconds(RECORDING, 120, SECOND_BYTES)).toThrow(`the recording is ${String(44 + SECOND_BYTES)} bytes; the service accepts at most ${String(SECOND_BYTES)}`)
  })
})

describe('transcribeOnce', () => {
  it('posts the recording to /asr with a bearer key, refusing redirects, and returns the trimmed text', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => new Response(JSON.stringify({ request_id: 'r', text: '  hello there  ', duration_ms: 1000 })))
    await expect(transcribeOnce({ wav: RECORDING, language: 'en' }, CONFIG, 'sk-test', fetchImpl)).resolves.toEqual({ text: 'hello there' })
    expect(fetchImpl).toHaveBeenCalledOnce()
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.example/v1/tools/asr')
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    const headers = init.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer sk-test')
    expect(headers['content-type']).toMatch(/^multipart\/form-data; boundary=/u)
    expect(Buffer.from(init.body as Uint8Array).includes(Buffer.from(RECORDING))).toBe(true)
  })

  it('classifies HTTP 401 from the status before reading a body of any size', async () => {
    const body = new ReadableStream<Uint8Array>({ pull: (controller) => { controller.error(new Error('read must not happen')) } })
    const fetchImpl: FetchLike = async () => new Response(body, { status: 401 })
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-bad', fetchImpl)).rejects.toThrow('the DeepSeek API key was rejected (HTTP 401)')
  })

  it('maps the documented statuses to readable outcomes and keeps the service message', async () => {
    const cases: readonly [number, string][] = [
      [400, 'rejected the recording'], [402, 'reported an exhausted balance'], [404, 'is not served by this deployment'],
      [408, 'timed out'], [413, 'rejected the recording'], [429, 'is rate limiting the request'],
      [503, 'is rate limiting the request'], [504, 'timed out'], [500, 'answered HTTP 500'],
    ]
    for (const [status, outcome] of cases) {
      const fetchImpl: FetchLike = async () => new Response(JSON.stringify({ error: { message: 'service words', type: 'invalid_request_error', param: null, code: 'x' } }), { status })
      await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', fetchImpl), String(status)).rejects.toThrow(`the DeepSeek speech recognition service ${outcome}: service words`)
    }
    const plain: FetchLike = async () => new Response('<html>gateway</html>', { status: 502 })
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', plain)).rejects.toThrow('the DeepSeek speech recognition service answered HTTP 502')
  })

  it('bounds the service message and reports an invalid result under 200', async () => {
    const long: FetchLike = async () => new Response(JSON.stringify({ error: { message: 'x'.repeat(300) } }), { status: 400 })
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', long)).rejects.toThrow(`rejected the recording: ${'x'.repeat(200)}`)
    const notJson: FetchLike = async () => new Response('ok', { status: 200 })
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', notJson)).rejects.toThrow('the cloud recognizer returned an invalid result')
    const notText: FetchLike = async () => new Response(JSON.stringify({ text: 42 }), { status: 200 })
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', notText)).rejects.toThrow('the cloud recognizer returned an invalid result')
  })

  it('bounds the response body and stops reading at the limit', async () => {
    const fetchImpl = streaming(200, [new Uint8Array(40), new Uint8Array(40), new Uint8Array(40)])
    await expect(transcribeOnce({ wav: RECORDING }, speechDeepseek.Config({ maxResponseBytes: 80 }), 'sk-test', fetchImpl))
      .rejects.toThrow('the cloud recognizer answer exceeds 80 bytes')
  })

  it('reports the deadline and names a transport failure with its cause', async () => {
    const hanging: FetchLike = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the caller's abort reason propagates as raised
        reject(init.signal?.reason)
      }, { once: true })
    })
    await expect(transcribeOnce({ wav: RECORDING }, speechDeepseek.Config({ timeoutMs: 20 }), 'sk-test', hanging)).rejects.toThrow('did not answer within 20 ms')
    const refused: FetchLike = async () => { throw new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }) }
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', refused)).rejects.toThrow('the cloud recognizer request failed: fetch failed (ECONNREFUSED)')
    const causeless: FetchLike = async () => { throw new TypeError('fetch failed') }
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', causeless)).rejects.toThrow('the cloud recognizer request failed: fetch failed')
    const headless: FetchLike = async () => new Response(null, { status: 204 })
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', headless)).rejects.toThrow('the DeepSeek speech recognition service answered HTTP 204')
    const odd: FetchLike = async () => {
      throw 'boom'
    }
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', odd)).rejects.toThrow('the cloud recognizer request failed: boom')
    const live = new AbortController()
    const answered: FetchLike = async () => new Response(JSON.stringify({ text: 'with a signal' }))
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', answered, live.signal)).resolves.toEqual({ text: 'with a signal' })
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', broken)).rejects.toThrow('the cloud recognizer request failed: socket hang up')
  })

  it('propagates the caller cancellation instead of classifying it', async () => {
    const controller = new AbortController()
    controller.abort(new Error('user stopped'))
    const fetchImpl = vi.fn<FetchLike>()
    await expect(transcribeOnce({ wav: RECORDING }, CONFIG, 'sk-test', fetchImpl, controller.signal)).rejects.toThrow('user stopped')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('createDeepSeekRecognizer', () => {
  it('answers readiness from the key state', async () => {
    const fetchImpl: FetchLike = async () => new Response('{}')
    const ready = createDeepSeekRecognizer(CONFIG, async () => 'sk-test', fetchImpl)
    await expect(ready.inspect?.()).resolves.toEqual({ status: 'ready' })
    const unprepared = createDeepSeekRecognizer(CONFIG, async () => undefined, fetchImpl)
    await expect(unprepared.inspect?.()).resolves.toEqual({
      status: 'unprepared',
      detail: 'no DEEPSEEK_API_KEY is stored; store it through the credentials service (the web Models page writes it)',
    })
  })

  it('refuses to send without a key', async () => {
    const fetchImpl = vi.fn<FetchLike>()
    const recognizer = createDeepSeekRecognizer(CONFIG, async () => '', fetchImpl)
    await expect(recognizer.transcribe({ wav: RECORDING })).rejects.toThrow('no API key; store DEEPSEEK_API_KEY')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

function fakeCredentials(entries: Record<string, string>): CredentialProvider {
  return {
    resolve: async (ref: CredentialRef) => (entries[ref] === undefined ? undefined : { value: entries[ref], source: 'test' } satisfies ResolvedCredential),
  } as unknown as CredentialProvider
}

describe('speech-deepseek plugin', () => {
  it('registers and releases the recognizer, resolving the key through the credentials seam on every call', async () => {
    internals.fetch = async () => new Response(JSON.stringify({ text: 'live' }))
    const ctx = new Context()
    await ctx.plugin(SpeechService)
    ctx.provide('credentials', fakeCredentials({ DEEPSEEK_API_KEY: 'sk-live' }))
    const fiber = ctx.plugin(speechDeepseek, speechDeepseek.Config({}))
    await fiber
    expect(ctx.speech.listRecognizers().map(recognizer => recognizer.id)).toEqual(['deepseek'])
    ctx.speech.configure({ recognizer: 'deepseek' })
    const inspect = (): Promise<SpeechPreparation> | undefined => ctx.speech.recognizer('deepseek')?.inspect?.()
    await expect(inspect()).resolves.toEqual({ status: 'ready' })
    await expect(ctx.speech.transcribe({ wav: RECORDING })).resolves.toEqual({ text: 'live' })
    ctx.set('credentials', fakeCredentials({}))
    await expect(inspect()).resolves.toMatchObject({ status: 'unprepared' })
    await expect(ctx.speech.transcribe({ wav: RECORDING })).rejects.toThrow('no API key')
    await fiber.dispose()
    expect(ctx.speech.recognizer('deepseek')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('falls back to the launching environment without the credentials seam', async () => {
    vi.stubEnv('DSH_TEST_DEEPSEEK_KEY', 'sk-ambient')
    internals.fetch = async () => new Response(JSON.stringify({ text: 'ambient' }))
    const ctx = new Context()
    await ctx.plugin(SpeechService)
    const fiber = ctx.plugin(speechDeepseek, speechDeepseek.Config({ apiKeyEnv: 'DSH_TEST_DEEPSEEK_KEY' }))
    await fiber
    ctx.speech.configure({ recognizer: 'deepseek' })
    await expect(ctx.speech.transcribe({ wav: RECORDING })).resolves.toEqual({ text: 'ambient' })
    vi.stubEnv('DSH_TEST_DEEPSEEK_KEY', '')
    await expect(ctx.speech.recognizer('deepseek')?.inspect?.()).resolves.toMatchObject({ status: 'unprepared' })
    await fiber.dispose()
    await ctx.fiber.dispose()
  })
})
