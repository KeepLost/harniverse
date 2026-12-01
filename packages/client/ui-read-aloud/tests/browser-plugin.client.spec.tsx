// @vitest-environment jsdom
/**
 * ui-read-aloud browser half on a real cordis Context with fake slots/remote
 * faces: the plugin registers the read-aloud entry at
 * conversation.chat.assistant-actions, checks the Host status once per
 * activation and again on a connection reset, routes the toggle through the
 * reader, and registration plus reader disposal ride the plugin fiber (HMR
 * safety). The node half and the invariant companion are exercised over the
 * same Context.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { SlotRegistry, type SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { MessageId } from '@deepseek-ai/dsh-client-connection/client'
import type { ReadingPlan, SegmentAudio, SegmentRequest } from '@deepseek-ai/dsh-api-remotes/client'
import type { ReadAloudInjected } from '../src/client/slots.ts'
import { apply, inject } from '../src/client/index.ts'
import { apply as nodeApply } from '../src/index.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const sid = (k: string): SessionId => k as SessionId
const MSG = 'm-1' as MessageId
const PLAN: ReadingPlan = { segments: [{ start: 0, end: 5 }], dispatchBelowMs: 15_000, sampleRate: 1000, voice: 'stella' }
const AUDIO: SegmentAudio = { pcm: Buffer.alloc(2000, 1).toString('base64') }

/** A stand-in Web Audio context the reader's player can open. */
function fakeAudioContext() {
  const data = new Float32Array(1)
  return class {
    currentTime = 0
    destination = {}
    createBuffer() { return { getChannelData: () => data, duration: 0.001 } }
    createBufferSource() {
      return { buffer: undefined, connect() {}, start() {}, stop() {}, addEventListener() {} }
    }
    async close() {}
  }
}

/** Boot the plugin over fake faces; the Remote namespace records every call. */
async function bench(options: { status?: 'ok' | 'failed' | 'rejects'; planFails?: boolean; synthesizeFails?: boolean } = {}) {
  const status = options.status ?? 'ok'
  vi.stubGlobal('AudioContext', fakeAudioContext())
  const ctx = new Context()
  const calls: { method: string; request: unknown }[] = []
  const carried = <T,>(value: T) => Promise.resolve({ ok: true as const, value })
  const readAloud = {
    status: async () => {
      calls.push({ method: 'status', request: undefined })
      if (status === 'rejects') throw new Error('assembly fault')
      return status === 'ok'
        ? carried({ state: 'ready', voices: ['stella'], voice: 'stella', sampleRate: 1000 })
        : Promise.resolve({ ok: false as const, error: { code: 'internal', message: 'down', details: {} } })
    },
    plan: async (request: SegmentRequest) => {
      calls.push({ method: 'plan', request })
      return options.planFails === true
        ? Promise.resolve({ ok: false as const, error: { code: 'readAloud/message-not-found', message: 'gone', details: {} } })
        : carried(PLAN)
    },
    synthesize: async (request: SegmentRequest) => {
      calls.push({ method: 'synthesize', request })
      return options.synthesizeFails === true
        ? Promise.resolve({ ok: false as const, error: { code: 'readAloud/synthesis-failed', message: 'busy', details: {} } })
        : carried(AUDIO)
    },
  }
  class RemoteService extends Service {
    constructor(serviceCtx: Context) {
      super(serviceCtx, 'remote')
    }
  }
  new RemoteService(ctx)
  ctx.provide('remote.readAloud', readAloud)
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: { 'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' } },
  } as never, (() => null) as never)
  ctx.provide('locale', new LocaleRuntime(ctx))
  const register = vi.spyOn(ctx.locale, 'register')
  const fiber = ctx.plugin({ inject: [...inject], apply })
  return {
    ctx,
    fiber,
    calls,
    registered: register.mock.calls,
    entry: () => {
      const entry = ctx.slots.entries('conversation.chat.assistant-actions')[0]
      if (entry === undefined) return undefined
      return {
        ...entry.options,
        locale: entry.locale,
        inject: entry.inject as unknown as ((sessionId: SessionId) => ReadAloudInjected) | undefined,
      }
    },
  }
}

/** Let the reader's pending microtasks run. */
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve() }

describe('ui-read-aloud browser plugin', () => {
  it('registers the read-aloud entry with the documented id, order, and locale', async () => {
    const b = await bench()
    await b.fiber.await()
    expect(b.entry()).toMatchObject({ id: 'read-aloud', order: 20, locale: 'read-aloud' })
    expect(b.entry()?.inject).toBeTypeOf('function')
  })

  it('checks the Host status once per activation and publishes it to every control', async () => {
    const b = await bench()
    await b.fiber.await()
    await settle()
    expect(b.calls.filter(call => call.method === 'status')).toHaveLength(1)
    const face = b.entry()!.inject!(sid('s1'))
    expect(face.hooks.readAloudStatus.getSnapshot()).toEqual({ state: 'ready', voices: ['stella'], voice: 'stella', sampleRate: 1000 })
    expect(face.hooks.reader.getSnapshot()).toEqual({ reading: null })
    expect(face.toggle).toBeTypeOf('function')
    expect(face.leave).toBeTypeOf('function')
  })

  it('publishes unavailable while the status call fails, and re-checks on a connection reset', async () => {
    const failed = await bench({ status: 'failed' })
    await failed.fiber.await()
    await settle()
    expect(failed.entry()!.inject!(sid('s1')).hooks.readAloudStatus.getSnapshot()).toEqual({ state: 'unavailable' })
    const b = await bench()
    await b.fiber.await()
    await settle()
    const before = b.calls.filter(call => call.method === 'status').length
    b.ctx.emit('connection/reset')
    await settle()
    expect(b.calls.filter(call => call.method === 'status')).toHaveLength(before + 1)
  })

  it('publishes unavailable when the status call itself rejects', async () => {
    const b = await bench({ status: 'rejects' })
    await b.fiber.await()
    await settle()
    expect(b.entry()!.inject!(sid('s1')).hooks.readAloudStatus.getSnapshot()).toEqual({ state: 'unavailable' })
  })

  it('notifies the controls when the status changes, as on a connection reset', async () => {
    const b = await bench()
    await b.fiber.await()
    await settle()
    const seen: unknown[] = []
    const status = b.entry()!.inject!(sid('s1')).hooks.readAloudStatus
    const unsubscribe = status.subscribe(() => { seen.push(status.getSnapshot()) })
    b.ctx.emit('connection/reset')
    await settle()
    expect(seen).toEqual([undefined, { state: 'ready', voices: ['stella'], voice: 'stella', sampleRate: 1000 }])
    unsubscribe()
    b.ctx.emit('connection/reset')
    await settle()
    expect(seen).toHaveLength(2)
  })

  it('stops a reading with a warning when the Host refuses the plan', async () => {
    const b = await bench({ planFails: true })
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await b.fiber.await()
    await settle()
    const face = b.entry()!.inject!(sid('s1'))
    face.toggle(MSG)
    await settle()
    expect(warned).toHaveBeenCalledExactlyOnceWith('[ui-read-aloud]', 'readAloud/message-not-found', 'gone')
    expect(face.hooks.reader.getSnapshot()).toEqual({ reading: null })
  })

  it('stops a reading with a warning when the Host refuses a segment', async () => {
    const b = await bench({ synthesizeFails: true })
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await b.fiber.await()
    await settle()
    const face = b.entry()!.inject!(sid('s1'))
    face.toggle(MSG)
    await settle()
    expect(warned).toHaveBeenCalledExactlyOnceWith('[ui-read-aloud]', 'readAloud/synthesis-failed', 'busy')
    expect(face.hooks.reader.getSnapshot()).toEqual({ reading: null })
  })

  it('routes leave to the reader, which stops the reading of that message', async () => {
    const b = await bench()
    await b.fiber.await()
    await settle()
    const face = b.entry()!.inject!(sid('s1'))
    face.toggle(MSG)
    await settle()
    expect(face.hooks.reader.getSnapshot().reading).not.toBeNull()
    face.leave(MSG)
    expect(face.hooks.reader.getSnapshot()).toEqual({ reading: null })
  })

  it('routes a toggle through the reader to plan and synthesize with the Session and message', async () => {
    const b = await bench()
    await b.fiber.await()
    await settle()
    const face = b.entry()!.inject!(sid('s1'))
    face.toggle(MSG)
    await settle()
    expect(face.hooks.reader.getSnapshot().reading).toMatchObject({ sessionId: 's1', messageId: MSG })
    expect(b.calls.filter(call => call.method === 'plan').map(call => call.request)).toEqual([{ sessionId: 's1', messageId: MSG }])
    expect(b.calls.filter(call => call.method === 'synthesize').map(call => call.request)).toEqual([
      { sessionId: 's1', messageId: MSG, voice: 'stella', start: 0, end: 5 },
    ])
  })

  it('withdraws the registration and stops the reading with the plugin fiber', async () => {
    const b = await bench()
    await b.fiber.await()
    await settle()
    const face = b.entry()!.inject!(sid('s1'))
    face.toggle(MSG)
    await settle()
    expect(face.hooks.reader.getSnapshot().reading).not.toBeNull()
    await b.fiber.dispose()
    expect(b.ctx.slots.entries('conversation.chat.assistant-actions')).toHaveLength(0)
    expect(face.hooks.reader.getSnapshot()).toEqual({ reading: null })
  })

  it('re-registers cleanly when the plugin is reloaded', async () => {
    const b = await bench()
    await b.fiber.await()
    await b.fiber.dispose()
    const reloaded = b.ctx.plugin({ inject: [...inject], apply })
    await reloaded.await()
    expect(b.ctx.slots.entries('conversation.chat.assistant-actions')).toHaveLength(1)
    expect(b.entry()).toMatchObject({ id: 'read-aloud' })
  })

  it('the node half applies without host-side behavior', () => {
    // The invariant companion is mounted by the vitest-wide invariant host on
    // every Context this suite creates; its registration is covered there.
    expect(() => { nodeApply() }).not.toThrow()
  })

  it('registers the zh and en dictionaries under the read-aloud namespace', async () => {
    const b = await bench()
    await b.fiber.await()
    expect(b.registered).toEqual([['read-aloud', { zh, en }]])
    expect([zh.read, en.read]).toContain(b.ctx.locale.bind('read-aloud')('read'))
  })
})
