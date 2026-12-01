/** Registration lifetime, explicit routing, and stream ownership of the synthesis registry. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished } from 'vitest'
import TextToSpeech, { SpeechSynthesisError } from '../src/index.ts'
import type { SynthesisProvider, SynthesisProviderId } from '../src/types.ts'

const id = 'tone' as SynthesisProviderId
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const never = new AbortController().signal

function provider(overrides: Partial<SynthesisProvider> = {}): SynthesisProvider {
  return {
    info: {
      id, name: 'Tone', location: 'host-local', audio: { encoding: 'pcm-s16le', sampleRate: 8000 }, maxCharacters: 10,
      voices: ['low', 'high'],
    },
    async* synthesize(input) { yield bytes(input.text) },
    ...overrides,
  }
}

async function registry() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const fiber = ctx.plugin(TextToSpeech)
  await fiber
  return { ctx, fiber, tts: ctx.get('textToSpeech')! }
}

async function collect(audio: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of audio) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

it('registers a provider once, reports it ready by default, and withdraws it idempotently', async () => {
  const { tts } = await registry()
  expect(tts.listProviders()).toEqual([])
  expect(tts.provider(id)).toBeUndefined()
  const registered = provider()
  const dispose = tts.register(registered)
  expect(tts.provider(id)).toBe(registered)
  expect(tts.listProviders()).toEqual([provider().info])
  expect(() => tts.register(provider())).toThrow('Speech synthesis provider already registered: tone')
  const voiceless = provider({ info: { ...provider().info, id: 'mute' as SynthesisProviderId, voices: [] } })
  expect(() => tts.register(voiceless)).toThrow('Speech synthesis provider lists no voice: mute')
  await dispose()
  await dispose()
  expect(tts.listProviders()).toEqual([])
  expect(tts.provider(id)).toBeUndefined()
})

it('resolves the named provider with its default voice and refuses a missing provider or a text over its limit', async () => {
  const { tts } = await registry()
  const missing = (() => { try { tts.resolve({ provider: id, text: 'hi' }); return undefined } catch (error) { return error } })()
  expect(missing).toBeInstanceOf(SpeechSynthesisError)
  expect(missing).toMatchObject({ name: 'SpeechSynthesisError', code: 'service-unavailable', message: 'Speech synthesis provider is unavailable: tone' })
  const registered = provider()
  tts.register(registered)
  expect(tts.resolve({ provider: id, text: 'hi' })).toEqual({ provider: registered, text: 'hi', voice: 'low' })
  expect(tts.resolve({ provider: id, text: 'hi', voice: 'high' })).toEqual({ provider: registered, text: 'hi', voice: 'high' })
  expect(() => tts.resolve({ provider: id, text: 'x'.repeat(11) })).toThrow('Speech synthesis provider tone accepts at most 10 characters, got 11')
  expect(() => tts.resolve({ provider: id, text: 'hi', voice: 'nasal' })).toThrow('Speech synthesis provider tone offers no voice nasal')
})

it('streams through exactly the resolved provider and rejects a spec whose registration is gone', async () => {
  const { tts } = await registry()
  const dispose = tts.register(provider())
  const spec = tts.resolve({ provider: id, text: 'hello' })
  expect(await collect(tts.synthesize(spec, never))).toBe('hello')
  const aborted = new AbortController()
  aborted.abort(new Error('caller left'))
  expect(() => tts.synthesize(spec, aborted.signal)).toThrow('caller left')
  await dispose()
  expect(() => tts.synthesize(spec, never)).toThrow('Resolved speech synthesis provider is no longer registered')
  tts.register(provider())
  expect(() => tts.synthesize(spec, never)).toThrow('Resolved speech synthesis provider is no longer registered')
})

it('joins a provider call in flight on withdrawal and rejects later pulls without waiting for an idle stream', async () => {
  const { tts } = await registry()
  const release = Promise.withResolvers<undefined>()
  let aborted = false
  const dispose = tts.register(provider({
    async* synthesize(_input, signal) {
      yield bytes('a')
      signal.addEventListener('abort', () => { aborted = true })
      await release.promise
      signal.throwIfAborted()
    },
  }))
  const idle = tts.synthesize(tts.resolve({ provider: id, text: 'idle' }), never)[Symbol.asyncIterator]()
  const stream = tts.synthesize(tts.resolve({ provider: id, text: 'busy' }), never)[Symbol.asyncIterator]()
  expect((await stream.next()).value).toEqual(bytes('a'))
  const pull = stream.next()
  let withdrawn = false
  const withdrawing = dispose().then(() => { withdrawn = true })
  await expect.poll(() => aborted).toBe(true)
  expect(withdrawn).toBe(false)
  release.resolve(undefined)
  await expect(pull).rejects.toThrow('Speech synthesis provider unloaded')
  await withdrawing
  await expect(stream.next()).rejects.toThrow('Speech synthesis provider unloaded')
  await expect(idle.next()).rejects.toThrow('Speech synthesis provider unloaded')
})

it('returns the provider stream when the consumer stops early, also for a provider iterator without return', async () => {
  const { tts } = await registry()
  let returned = false
  const dispose = tts.register(provider({
    async* synthesize() {
      try { yield bytes('a'); yield bytes('b') } finally { returned = true }
    },
  }))
  for await (const chunk of tts.synthesize(tts.resolve({ provider: id, text: 'x' }), never)) { expect(chunk).toEqual(bytes('a')); break }
  expect(returned).toBe(true)
  await dispose()
  tts.register(provider({
    synthesize: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false as const, value: bytes('z') }) }) }),
  }))
  const endless = tts.synthesize(tts.resolve({ provider: id, text: 'x' }), never)[Symbol.asyncIterator]()
  expect((await endless.next()).value).toEqual(bytes('z'))
  expect(await endless.return!()).toEqual({ done: true, value: undefined })
})

it('withdraws providers and refuses registration once the service is disposed', async () => {
  const { tts, fiber } = await registry()
  tts.register(provider())
  await fiber.dispose()
  expect(tts.listProviders()).toEqual([])
  expect(() => tts.register(provider())).toThrow('Speech synthesis service disposed')
})
