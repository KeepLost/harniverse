/** Registration, per-call credential inspection, failure classes, pacing timeouts, cancellation, and disposal of the provider. */
import { Context } from '@deepseek-ai/cordis'
import type { CredentialProvider, CredentialRef, ResolvedCredential } from '@deepseek-ai/dsh-credentials'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import TextToSpeech, { SpeechSynthesisError } from '@deepseek-ai/dsh-text-to-speech'
import type { SynthesisAvailability, SynthesisProviderId } from '@deepseek-ai/dsh-text-to-speech'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { internals } from '../src/internals.ts'
import * as Provider from '../src/index.ts'
import { assertNever } from '../src/never.ts'
import { audio, cut, failed, serviceDouble, silent, stalled } from './service-double.ts'

const id = 'deepseek-tts' as SynthesisProviderId
const KEY = credentialRef('DEEPSEEK_API_KEY')
const pcm = (...values: number[]): Uint8Array => new Uint8Array(values)
const never = new AbortController().signal
const originalFetch = internals.fetch

afterEach(() => {
  internals.fetch = originalFetch
  vi.unstubAllEnvs()
})

/** Await a classified synthesis failure so its code and diagnostic can be checked separately. */
async function rejection(pending: Promise<unknown>): Promise<SpeechSynthesisError> {
  try { await pending } catch (error) {
    if (error instanceof SpeechSynthesisError) return error
    throw error
  }
  throw new Error('expected a classified synthesis failure')
}

interface Setup {
  /** Stored API keys by reference. */
  readonly stored?: Record<string, string>
  /** Credential store failure on every read. */
  readonly storeFailure?: Error
  /** Mount no credentials seam at all, so the launching environment is the whole credential plane. */
  readonly withoutSeam?: true
  readonly config?: Partial<Provider.Config>
}

function fakeCredentials(entries: Record<string, string>, failure?: Error): CredentialProvider {
  return {
    resolve: async (ref: CredentialRef): Promise<ResolvedCredential | undefined> => {
      if (failure !== undefined) throw failure
      const value = entries[ref]
      // The seam treats an empty stored value as absent everywhere.
      return value === undefined || value === '' ? undefined : { value, source: 'test' }
    },
  } as unknown as CredentialProvider
}

async function host(setup: Setup = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(TextToSpeech)
  const stored = { ...setup.stored }
  let provided = false
  const setCredentials = (failure?: Error): void => {
    const next = fakeCredentials(stored, failure)
    if (provided) ctx.set('credentials', next)
    else {
      ctx.provide('credentials', next)
      provided = true
    }
  }
  if (!setup.withoutSeam) setCredentials(setup.storeFailure)
  const fiber = ctx.plugin(Provider, Provider.Config(setup.config ?? {}))
  await fiber
  const tts = ctx.get('textToSpeech')!
  const state = async (): Promise<SynthesisAvailability | undefined> => await tts.provider(id)?.availability?.()
  const speak = (signal: AbortSignal = never, voice?: string): AsyncIterable<Uint8Array> =>
    tts.synthesize(tts.resolve({ provider: id, text: '你好', ...voice === undefined ? {} : { voice } }), signal)
  const spoken = async (voice?: string): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = []
    for await (const chunk of speak(never, voice)) chunks.push(chunk)
    return new Uint8Array(Buffer.concat(chunks))
  }
  return { ctx, tts, state, speak, spoken, fiber, stored, setCredentials }
}

it('registers the documented provider facts and sends the text and voice to /tts with the stored key', async () => {
  const double = await serviceDouble(audio(pcm(1, 2), pcm(3, 4)))
  const { tts, state, spoken } = await host({ stored: { [KEY]: 'sk-key' }, config: { baseURL: double.baseURL } })
  await expect(state()).resolves.toEqual({ phase: 'ready' })
  expect(tts.listProviders()).toEqual([{
    id, name: 'DeepSeek', location: 'cloud', audio: { encoding: 'pcm-s16le', sampleRate: 24_000 }, maxCharacters: 5000,
    voices: ['stella', 'tide'],
  }])
  expect(await spoken('tide')).toEqual(pcm(1, 2, 3, 4))
  const [sent] = double.requests
  expect(sent?.method).toBe('POST')
  expect(sent?.path).toBe('/v1/tools/tts')
  expect(sent?.headers.authorization).toBe('Bearer sk-key')
  expect(sent?.headers['content-type']).toBe('application/json')
  expect(sent?.headers['user-agent']).toBeTruthy()
  expect(JSON.parse(Buffer.from(sent?.body ?? new Uint8Array()).toString('utf8'))).toEqual({
    text: '你好', voice_id: 'tide', format: 'pcm', filter_markdown: false,
  })
})

it('speaks in the configured voice by default and lists it first', async () => {
  const double = await serviceDouble(audio(pcm(1)))
  const { tts, spoken } = await host({ stored: { [KEY]: 'sk-key' }, config: { baseURL: double.baseURL, voice: 'tide' } })
  expect(tts.listProviders()[0]?.voices).toEqual(['tide', 'stella'])
  await spoken()
  expect(JSON.parse(Buffer.from(double.requests[0]!.body).toString('utf8'))).toMatchObject({ voice_id: 'tide' })
})

it('resolves the key again for every request, so a rotated key applies at once', async () => {
  const double = await serviceDouble(audio(pcm(1)), audio(pcm(2)))
  const { spoken, stored, setCredentials } = await host({ stored: { [KEY]: 'sk-live' }, config: { baseURL: double.baseURL } })
  await expect(spoken()).resolves.toEqual(pcm(1))
  stored[KEY] = 'sk-rotated'
  setCredentials()
  await expect(spoken()).resolves.toEqual(pcm(2))
  expect(double.requests.map(request => request.headers.authorization)).toEqual(['Bearer sk-live', 'Bearer sk-rotated'])
})

it('reports a missing key as the availability and refuses to send, then follows the store without a restart', async () => {
  const double = await serviceDouble(audio(pcm(1, 1)))
  const { state, spoken, stored, setCredentials } = await host({ config: { baseURL: double.baseURL } })
  await expect(state()).resolves.toEqual({ phase: 'unavailable', reason: 'api-key-missing' })
  const missing = await rejection(spoken())
  expect(missing.code).toBe('api-key-invalid')
  expect(missing.message).toBe('the cloud synthesizer has no API key; store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it)')
  expect(double.requests).toEqual([])
  stored[KEY] = 'sk-key'
  setCredentials()
  await expect(state()).resolves.toEqual({ phase: 'ready' })
  await expect(spoken()).resolves.toEqual(pcm(1, 1))
  stored[KEY] = ''
  setCredentials()
  await expect(state()).resolves.toEqual({ phase: 'unavailable', reason: 'api-key-missing' })
})

it('falls back to the launching environment without the credentials seam', async () => {
  vi.stubEnv('DSH_TEST_TTS_KEY', 'sk-ambient')
  internals.fetch = async () => new Response(new Uint8Array([7, 7]), { status: 200 })
  const { state, spoken } = await host({ withoutSeam: true, config: { apiKeyEnv: 'DSH_TEST_TTS_KEY' } })
  await expect(state()).resolves.toEqual({ phase: 'ready' })
  expect(await spoken()).toEqual(pcm(7, 7))
  vi.stubEnv('DSH_TEST_TTS_KEY', '')
  await expect(state()).resolves.toEqual({ phase: 'unavailable', reason: 'api-key-missing' })
})

it('reports a rejected key, a service failure, an empty reply, and an unreachable service without retrying', async () => {
  const rejected = await serviceDouble(failed(401, 'Authentication Fails (invalid key)'))
  const keyed = await host({ stored: { [KEY]: 'sk-wrong' }, config: { baseURL: rejected.baseURL } })
  expect(await rejection(keyed.spoken())).toMatchObject({ code: 'api-key-invalid', message: 'The DeepSeek API key was rejected (HTTP 401)' })
  expect(rejected.requests).toHaveLength(1)
  const busy = await serviceDouble(failed(503, 'busy'))
  const limited = await host({ stored: { [KEY]: 'sk-key' }, config: { baseURL: busy.baseURL } })
  expect(await rejection(limited.spoken())).toMatchObject({ code: 'rate-limited', message: 'Cloud synthesis failed: HTTP 503: busy' })
  expect(busy.requests).toHaveLength(1)
  const empty = await serviceDouble(audio())
  const mute = await host({ stored: { [KEY]: 'sk-key' }, config: { baseURL: empty.baseURL } })
  expect(await rejection(mute.spoken())).toMatchObject({ code: 'service-error', message: 'Cloud synthesis returned no audio' })
  const refusing = await serviceDouble((_request, response) => { response.socket?.destroy() })
  const offline = await host({ stored: { [KEY]: 'sk-key' }, config: { baseURL: refusing.baseURL } })
  const unreachable = await rejection(offline.spoken())
  expect(unreachable.code).toBe('service-unavailable')
  expect(unreachable.message).toMatch(/^Cloud synthesis request failed: fetch failed \(.+\)$/u)
})

it('reports a credential store failure as the availability and the request outcome', async () => {
  const double = await serviceDouble(audio(pcm(1)))
  const locked = await host({ stored: { [KEY]: 'sk-key' }, storeFailure: new Error('keychain locked'), config: { baseURL: double.baseURL } })
  await expect(locked.state()).resolves.toEqual({ phase: 'failed', message: 'keychain locked' })
  expect(await rejection(locked.spoken())).toMatchObject({ code: 'service-unavailable', message: 'Cloud synthesis request failed: keychain locked' })
  expect(double.requests).toEqual([])
})

it('keeps the audio already delivered when the reply breaks midway and reports the break', async () => {
  const { baseURL } = await serviceDouble(cut(pcm(5, 6)))
  const { speak } = await host({ stored: { [KEY]: 'sk-key' }, config: { baseURL } })
  const stream = speak()[Symbol.asyncIterator]()
  expect((await stream.next()).value).toEqual(pcm(5, 6))
  expect(await rejection(stream.next())).toMatchObject({ code: 'service-error', message: 'Cloud synthesis audio ended early after 2 bytes' })
})

it('logs the endpoint path, status, and service message of a failure, never the text or the key', async () => {
  const double = await serviceDouble(failed(429, 'too many requests'))
  const { ctx, spoken } = await host({ stored: { [KEY]: 'sk-secret' }, config: { baseURL: double.baseURL } })
  const logged = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
  await rejection(spoken())
  expect(logged).toHaveBeenCalledExactlyOnceWith('[text-to-speech-deepseek]', '/v1/tools/tts failed (rate-limited): HTTP 429: too many requests')
  expect(logged.mock.calls.flat().join(' ')).not.toContain('sk-secret')
})

it('gives up after the idle interval, before the first bytes and between chunks', async () => {
  const mute = await serviceDouble(silent)
  const waiting = await host({ stored: { [KEY]: 'sk-key' }, config: { baseURL: mute.baseURL, idleTimeoutMs: 40 } })
  expect(await rejection(waiting.spoken())).toMatchObject({ code: 'timeout', message: 'No audio arrived within 40 ms' })
  await vi.waitFor(() => { expect(mute.requests[0]?.closed).toBe(true) })
  const slow = await serviceDouble(stalled(pcm(7, 8)))
  const stuck = await host({ stored: { [KEY]: 'sk-key' }, config: { baseURL: slow.baseURL, idleTimeoutMs: 40 } })
  const stream = stuck.speak()[Symbol.asyncIterator]()
  expect((await stream.next()).value).toEqual(pcm(7, 8))
  expect(await rejection(stream.next())).toMatchObject({ code: 'timeout' })
})

it('ends the request when the caller cancels and when the consumer stops early', async () => {
  const hanging = await serviceDouble(stalled(pcm(1, 2)))
  const { speak } = await host({ stored: { [KEY]: 'sk-key' }, config: { baseURL: hanging.baseURL } })
  const caller = new AbortController()
  const cancelled = speak(caller.signal)[Symbol.asyncIterator]()
  await cancelled.next()
  const pending = cancelled.next()
  caller.abort(new Error('listener left'))
  await expect(pending).rejects.toThrow('listener left')
  await vi.waitFor(() => { expect(hanging.requests[0]?.closed).toBe(true) })
  const second = speak()[Symbol.asyncIterator]()
  expect((await second.next()).value).toEqual(pcm(1, 2))
  await second.return?.()
  await vi.waitFor(() => { expect(hanging.requests[1]?.closed).toBe(true) })
})

it('withdraws the registration when the plugin unloads', async () => {
  const { baseURL } = await serviceDouble(audio(pcm(1, 1)))
  const { tts, fiber, state } = await host({ stored: { [KEY]: 'sk-key' }, config: { baseURL } })
  await expect(state()).resolves.toEqual({ phase: 'ready' })
  await fiber.dispose()
  expect(tts.listProviders()).toEqual([])
  await expect(state()).resolves.toBeUndefined()
  expect(() => tts.resolve({ provider: id, text: 'x' })).toThrow('unavailable')
})

it('reports a non-Error store failure by its text, as the availability and the request outcome', async () => {
  const double = await serviceDouble(audio(pcm(1)))
  // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the store's rejection is the input under test
  const throwing = { resolve: async (): Promise<never> => Promise.reject('store offline') } as unknown as CredentialProvider
  const { ctx, state, spoken } = await host({ config: { baseURL: double.baseURL } })
  ctx.set('credentials', throwing)
  await expect(state()).resolves.toEqual({ phase: 'failed', message: 'store offline' })
  expect(await rejection(spoken())).toMatchObject({ code: 'service-unavailable', message: 'Cloud synthesis request failed: store offline' })
})

it('propagates the caller\'s reason when the audio body itself fails because of the abort', async () => {
  const double = await serviceDouble(audio(pcm(1), pcm(2)))
  const { speak } = await host({ stored: { [KEY]: 'sk-key' }, config: { baseURL: double.baseURL } })
  // A body that errors on abort, as a transport may, instead of ending cleanly.
  internals.fetch = async (_url, init) => new Response(new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(pcm(1))
      init?.signal?.addEventListener('abort', () => { controller.error(init.signal?.reason as Error) }, { once: true })
    },
  }), { status: 200 })
  const caller = new AbortController()
  const stream = speak(caller.signal)[Symbol.asyncIterator]()
  expect((await stream.next()).value).toEqual(pcm(1))
  const pending = stream.next()
  caller.abort(new Error('listener left'))
  await expect(pending).rejects.toThrow('listener left')
})

it('the exhaustiveness guard throws for a value outside its union', () => {
  expect(() => { assertNever({ kind: 'rogue' } as never) }).toThrow('text-to-speech-deepseek: unexpected value {"kind":"rogue"}')
})

it('refuses at activation a voice the service does not offer', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(TextToSpeech)
  await expect(ctx.plugin(Provider, { voice: 'nasal' })).rejects.toThrow('text-to-speech-deepseek: voice "nasal" is not offered; use one of stella, tide')
})
