/** Status, planning, segment synthesis, failures, and cancellation through the read-aloud Remote methods. */
import { Context } from '@deepseek-ai/cordis'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import TextToSpeech, { SpeechSynthesisError } from '@deepseek-ai/dsh-text-to-speech'
import type { SynthesisProvider, SynthesisProviderId } from '@deepseek-ai/dsh-text-to-speech'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, expect, it } from 'vitest'
import ReadAloudController from '../src/index.ts'
import type { Config } from '../src/config.ts'
import { logPages, prompt, reply, STORED } from './log-double.ts'

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => root.fiber.dispose())) })

const providerId = 'tone' as SynthesisProviderId
const never = new AbortController().signal
const live = 'live' as SessionId
const first = 'm-first' as MessageId
/** Two sentences of about six seconds each: with a 5 s target they are two segments, and the line break between them is in neither. */
const FIRST = '第一句话在这里说完了三十个字以便测试分段逻辑是否正确工作。'
const SECOND = '第二句话也在这里说完了三十个字以便测试分段逻辑是否正确。'
const MARKDOWN = `**第一句**话在这里说完了三十个字以便测试分段逻辑是否正确工作。\n\n\`\`\`sh\nskip me\n\`\`\`\n\n${SECOND}`
const SEGMENTS = [{ start: 0, end: FIRST.length }, { start: FIRST.length + 1, end: FIRST.length + 1 + SECOND.length }]
const AUDIO = Uint8Array.from({ length: 1000 }, (_unused, index) => index % 251)

interface Options {
  readonly provider?: Partial<SynthesisProvider>
  readonly registered?: boolean
  readonly config?: Partial<Config>
}

async function fixture(options: Options = {}) {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(TextToSpeech)
  const spoken: string[] = []
  const voices: string[] = []
  const provider: SynthesisProvider = {
    info: {
      id: providerId, name: 'Tone', location: 'host-local', audio: { encoding: 'pcm-s16le', sampleRate: 1000 }, maxCharacters: 1000,
      voices: ['low', 'high'],
    },
    async* synthesize(input) {
      spoken.push(input.text)
      voices.push(input.voice)
      // 1000 bytes in uneven chunks.
      yield AUDIO.subarray(0, 333)
      yield AUDIO.subarray(333)
    },
    ...options.provider,
  }
  const events = [prompt(0), reply(1, first, MARKDOWN), prompt(2), reply(3, 'm-code', '```ts\nconst a = 1\n```')]
  const pages = logPages(events)
  const flushed: SessionId[] = []
  ctx.provide('sessions', {
    get: (id: SessionId) => (id === live ? { id } : undefined),
    flush: async (session: { id: SessionId }) => { flushed.push(session.id); return true },
  } as never)
  ctx.provide('sessionPersistence', {
    listSnapshots: async () => [{ header: { id: STORED }, revision: 'r1' }],
    readRawEventPage: async (id: SessionId) => {
      if (id !== STORED && id !== live) throw new Error(`session "${id}" not found`)
      return await pages.reader.read({ maxEvents: 256 }, new AbortController().signal)
    },
  } as never)
  if (options.registered !== false) ctx.get('textToSpeech')!.register(provider)
  const api = new ReadAloudController(ctx, ReadAloudController.Config({
    providerId, segmentSeconds: 5, dispatchBelowSeconds: 2, ...options.config,
  }))
  return { api, spoken, voices, flushed, reads: pages.reads }
}

async function pcmOf(pending: Promise<{ pcm: string }>): Promise<Uint8Array> {
  return new Uint8Array(Buffer.from((await pending).pcm, 'base64'))
}

it('reports the status from the configured provider, its availability, and the configured voice', async () => {
  await expect((await fixture({ registered: false })).api.status()).resolves.toEqual({ state: 'unavailable' })
  await expect((await fixture()).api.status()).resolves.toEqual({ state: 'ready', voices: ['low', 'high'], voice: 'low', sampleRate: 1000 })
  await expect((await fixture({ config: { voice: 'high' } })).api.status()).resolves.toMatchObject({ voice: 'high' })
  await expect((await fixture({ config: { voice: 'nasal' } })).api.status()).resolves.toEqual({ state: 'unavailable' })
  await expect((await fixture({ config: { providerId: 'nobody' } })).api.status()).resolves.toEqual({ state: 'unavailable' })
  let state: NonNullable<SynthesisProvider['availability']> = async () => ({ phase: 'unavailable', reason: 'api-key-missing' })
  const keyed = await fixture({ provider: { availability: () => state() } })
  await expect(keyed.api.status()).resolves.toEqual({ state: 'unavailable' })
  state = async () => ({ phase: 'failed', message: 'keychain locked' })
  await expect(keyed.api.status()).resolves.toEqual({ state: 'unavailable' })
  state = async () => ({ phase: 'ready' })
  await expect(keyed.api.status()).resolves.toMatchObject({ state: 'ready' })
})

it('plans a stored reply from its readable text', async () => {
  const { api, flushed } = await fixture()
  expect(await api.plan({ sessionId: STORED, messageId: first }, never))
    .toEqual({ segments: SEGMENTS, dispatchBelowMs: 2000, sampleRate: 1000, voice: 'low' })
  expect(flushed).toEqual([])
  expect(await api.plan({ sessionId: STORED, messageId: 'm-code' as MessageId }, never)).toMatchObject({ segments: [] })
  expect(await (await fixture({ config: { voice: 'high' } })).api.plan({ sessionId: STORED, messageId: first }, never)).toMatchObject({ voice: 'high' })
})

it('refuses to plan with a configured voice the provider does not offer, as a synthesis failure', async () => {
  const { api } = await fixture({ config: { voice: 'nasal' } })
  await expect(api.plan({ sessionId: STORED, messageId: first }, never)).rejects.toMatchObject({
    code: 'readAloud/synthesis-failed', details: { reason: 'Speech synthesis provider tone offers no voice nasal' },
  })
})

it('flushes a live Session before reading it', async () => {
  const { api, flushed } = await fixture()
  expect(await api.plan({ sessionId: live, messageId: first }, never)).toMatchObject({ segments: SEGMENTS })
  expect(flushed).toEqual([live])
})

it('refuses a plan for an unknown Session or message, after cancellation, and without a provider', async () => {
  const { api } = await fixture()
  const missing = { code: 'readAloud/message-not-found', message: 'The Session holds no such assistant message', details: { reason: 'message-not-found' } }
  await expect(api.plan({ sessionId: 'gone' as SessionId, messageId: first }, never)).rejects.toMatchObject(missing)
  await expect(api.plan({ sessionId: STORED, messageId: 'gone' as MessageId }, never)).rejects.toMatchObject(missing)
  const cancelled = new AbortController()
  cancelled.abort(new Error('listener left'))
  await expect(api.plan({ sessionId: STORED, messageId: first }, cancelled.signal)).rejects.toThrow('listener left')
  await expect((await fixture({ registered: false })).api.plan({ sessionId: STORED, messageId: first }, never)).rejects.toMatchObject({
    code: 'readAloud/synthesis-failed', details: { code: 'service-unavailable', reason: 'Speech synthesis provider is unavailable: tone' },
  })
})

it('speaks exactly the planned segment in the plan\'s voice and returns its audio as base64', async () => {
  const { api, spoken, voices } = await fixture()
  const request = { sessionId: STORED, messageId: first, voice: 'high' }
  expect(await pcmOf(api.synthesize({ ...request, ...SEGMENTS[1]! }, never))).toEqual(AUDIO)
  expect(spoken).toEqual([SECOND])
  await api.synthesize({ ...request, ...SEGMENTS[0]! }, never)
  expect(spoken[1]).toBe(FIRST)
  expect(voices).toEqual(['high', 'high'])
})

it('refuses a range that is no segment of the message and a voice the provider does not offer', async () => {
  const { api, spoken } = await fixture()
  await expect(api.synthesize({ sessionId: STORED, messageId: first, voice: 'low', start: 0, end: 5 }, never))
    .rejects.toMatchObject({ code: 'readAloud/stale-plan', details: { reason: 'range-mismatch' } })
  await expect(api.synthesize({ sessionId: STORED, messageId: first, voice: 'nasal', ...SEGMENTS[0]! }, never))
    .rejects.toMatchObject({ code: 'readAloud/stale-plan', details: { reason: 'voice-not-offered' } })
  await expect(api.synthesize({ sessionId: STORED, messageId: 'gone' as MessageId, voice: 'low', ...SEGMENTS[0]! }, never))
    .rejects.toMatchObject({ code: 'readAloud/message-not-found' })
  const cancelled = new AbortController()
  cancelled.abort(new Error('listener left'))
  await expect(api.synthesize({ sessionId: STORED, messageId: first, voice: 'low', ...SEGMENTS[0]! }, cancelled.signal))
    .rejects.toThrow('listener left')
  expect(spoken).toEqual([])
})

it('reports a classified provider failure with its code and any other failure with its reason only', async () => {
  const request = { sessionId: STORED, messageId: first, voice: 'low', ...SEGMENTS[0]! }
  const failing = async (error: unknown) => (await fixture({
    provider: { synthesize: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => { throw error } }) }) },
  })).api
  await expect((await failing(new SpeechSynthesisError('rate-limited', 'HTTP 429: busy'))).synthesize(request, never))
    .rejects.toMatchObject({ code: 'readAloud/synthesis-failed', details: { code: 'rate-limited', reason: 'HTTP 429: busy' } })
  const plain = await (await failing(new Error('socket closed'))).synthesize(request, never).catch((error: unknown) => error)
  expect(plain).toMatchObject({ code: 'readAloud/synthesis-failed', details: { reason: 'socket closed' } })
  expect(plain).not.toHaveProperty('details.code')
  await expect((await failing('boom')).synthesize(request, never)).rejects.toMatchObject({ details: { reason: 'boom' } })
})

it('propagates the caller cancellation instead of a synthesis failure', async () => {
  const caller = new AbortController()
  const { api } = await fixture({
    provider: {
      async* synthesize(_input, signal) {
        yield new Uint8Array(400)
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
        signal.throwIfAborted()
      },
    },
  })
  const pending = api.synthesize({ sessionId: STORED, messageId: first, voice: 'low', ...SEGMENTS[0]! }, caller.signal)
  caller.abort(new Error('listener left'))
  await expect(pending).rejects.toThrow('listener left')
})

it('reads the message again for every call, paging from the newest window', async () => {
  const { api, reads } = await fixture()
  await api.plan({ sessionId: STORED, messageId: first }, never)
  await api.synthesize({ sessionId: STORED, messageId: first, voice: 'low', ...SEGMENTS[0]! }, never)
  expect(reads).toEqual([{ beforeSeq: undefined, maxEvents: 256 }, { beforeSeq: undefined, maxEvents: 256 }])
})

it('declares the Remote methods with their capabilities', async () => {
  const { api } = await fixture()
  expect(remoteMethods(api).map(marker => [marker.method, marker.requiredCapability])).toEqual([
    ['status', 'harniverse.observe'], ['plan', 'harniverse.observe'], ['synthesize', 'harniverse.operate'],
  ])
})
