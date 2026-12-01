// @vitest-environment jsdom
/** Pacing of one reader over a fake player and fake Host calls, advanced with fake timers. */
import type { MessageId, SessionId } from '@deepseek-ai/dsh-client-connection/client'
import type { ReadingPlan, ReadingTarget, SegmentAudio, SegmentRequest } from '@deepseek-ai/dsh-api-remotes/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PcmPlayer, ReaderPorts } from '../src/client/reader.ts'
import { Reader, ReadingError } from '../src/client/reader.ts'

const sid = (k: string): SessionId => k as SessionId
const mid = (k: string): MessageId => k as MessageId
/** Slack the reader adds to a wait, in milliseconds. */
const SLACK = 20
const M1 = { sessionId: sid('s1'), messageId: mid('m1') }
const M2 = { sessionId: sid('s1'), messageId: mid('m2') }

let players: ReturnType<typeof fakePlayer>[] = []

function fakePlayer() {
  const state = { buffered: 0, closed: false, enqueued: [] as { bytes: number; sampleRate: number }[] }
  const player: PcmPlayer = {
    enqueue: (pcm, sampleRate) => {
      state.enqueued.push({ bytes: pcm.byteLength, sampleRate })
      state.buffered += pcm.byteLength / 2 / sampleRate
    },
    bufferedSeconds: () => state.buffered,
    close: () => { state.closed = true },
  }
  return { state, player }
}

/** Twenty seconds of 16-bit mono PCM at 1000 samples per second. */
const audio = (): SegmentAudio => ({ pcm: Buffer.alloc(40_000, 1).toString('base64') })

function plan(segments: readonly { start: number; end: number }[]): ReadingPlan {
  return { segments, dispatchBelowMs: 15_000, sampleRate: 1000, voice: 'low' }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  players = []
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** Let every pending microtask of the reader run. */
const settle = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0) }

interface Bench {
  readonly plan?: ReadingPlan | Error
  readonly audio?: SegmentAudio | Error
  readonly planCall?: (target: ReadingTarget, signal: AbortSignal) => Promise<ReadingPlan>
  readonly synthesize?: (request: SegmentRequest, signal: AbortSignal) => Promise<SegmentAudio>
}

function bench(options: Bench = {}) {
  const calls: SegmentRequest[] = []
  const signals: AbortSignal[] = []
  const ports: ReaderPorts = {
    plan: async (target, signal) => {
      if (options.planCall !== undefined) return await options.planCall(target, signal)
      if (options.plan instanceof Error) throw options.plan
      return options.plan ?? plan([{ start: 0, end: 10 }])
    },
    synthesize: async (request, signal) => {
      calls.push(request)
      signals.push(signal)
      if (options.synthesize !== undefined) return await options.synthesize(request, signal)
      if (options.audio instanceof Error) throw options.audio
      return options.audio ?? audio()
    },
    createPlayer: () => {
      const fake = fakePlayer()
      players.push(fake)
      return fake.player
    },
  }
  const reader = new Reader(ports)
  const phases: unknown[] = []
  reader.subscribe(() => { phases.push(reader.getSnapshot().reading?.phase ?? 'idle') })
  return { reader, calls, signals, phases }
}

it('requests each segment once little received audio remains unplayed, then plays to the end and closes the player', async () => {
  const b = bench({ plan: plan([{ start: 0, end: 10 }, { start: 10, end: 20 }, { start: 20, end: 30 }]) })
  b.reader.toggle(M1)
  expect(b.reader.getSnapshot()).toEqual({ reading: { ...M1, phase: 'loading' } })
  await settle()
  expect(b.calls).toEqual([{ ...M1, voice: 'low', start: 0, end: 10 }])
  const player = players[0]!
  expect(player.state.buffered).toBe(20)
  expect(b.reader.getSnapshot().reading?.phase).toBe('playing')
  // Twenty seconds are queued and the threshold is fifteen, so the next request waits five seconds.
  await vi.advanceTimersByTimeAsync(5000 + SLACK - 1)
  expect(b.calls).toHaveLength(1)
  player.state.buffered = 14
  await vi.advanceTimersByTimeAsync(SLACK + 1)
  expect(b.calls).toHaveLength(2)
  expect(player.state.buffered).toBe(34)
  // Thirty-four seconds are queued now: nineteen must play before the third request.
  player.state.buffered = 14
  await vi.advanceTimersByTimeAsync(19_000 + SLACK + 1)
  expect(b.calls.map(request => request.start)).toEqual([0, 10, 20])
  expect(player.state.enqueued.map(entry => entry.bytes)).toEqual([40_000, 40_000, 40_000])
  expect(b.reader.getSnapshot().reading?.phase).toBe('playing')
  expect(player.state.closed).toBe(false)
  // The last segment plays to its end before the reading ends and the player closes.
  player.state.buffered = 0
  await vi.advanceTimersByTimeAsync(34_000 + SLACK + 1)
  expect(b.reader.getSnapshot()).toEqual({ reading: null })
  expect(player.state.closed).toBe(true)
  expect(b.phases).toEqual(['loading', 'playing', 'idle'])
})

it('returns to loading when the queue runs dry while a later segment is still awaited', async () => {
  let release: ((audio: SegmentAudio) => void) | undefined
  const b = bench({
    plan: plan([{ start: 0, end: 10 }, { start: 10, end: 20 }]),
    synthesize: async request => (request.start === 0
      ? audio()
      : await new Promise<SegmentAudio>((resolve) => { release = resolve })),
  })
  b.reader.toggle(M1)
  await settle()
  const player = players[0]!
  expect(b.reader.getSnapshot().reading?.phase).toBe('playing')
  player.state.buffered = 0
  await vi.advanceTimersByTimeAsync(20_000 + SLACK + 1)
  expect(b.calls).toHaveLength(2)
  expect(b.reader.getSnapshot().reading?.phase).toBe('loading')
  release?.(audio())
  await settle()
  expect(b.reader.getSnapshot().reading?.phase).toBe('playing')
  expect(b.phases).toEqual(['loading', 'playing', 'loading', 'playing'])
})

it('stops on a second click: the call in flight is aborted, the player closed, and nothing is logged', async () => {
  let inFlight: AbortSignal | undefined
  const b = bench({
    synthesize: (_request, signal) => new Promise<SegmentAudio>((_resolve, reject) => {
      inFlight = signal
      signal.addEventListener('abort', () => { reject(signal.reason as Error) }, { once: true })
    }),
  })
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
  b.reader.toggle(M1)
  await settle()
  expect(inFlight?.aborted).toBe(false)
  b.reader.toggle(M1)
  expect(b.reader.getSnapshot()).toEqual({ reading: null })
  expect(players[0]?.state.closed).toBe(true)
  expect(inFlight?.aborted).toBe(true)
  await settle()
  expect(warned).not.toHaveBeenCalled()
})

it('stops while the next request waits for the buffer to drain, with nothing logged', async () => {
  const b = bench({ plan: plan([{ start: 0, end: 10 }, { start: 10, end: 20 }]) })
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
  b.reader.toggle(M1)
  await settle()
  // Twenty seconds are queued, so the second segment waits for the threshold before it is requested.
  b.reader.toggle(M1)
  await vi.advanceTimersByTimeAsync(20_000 + SLACK + 1)
  expect(b.reader.getSnapshot()).toEqual({ reading: null })
  expect(players[0]?.state.closed).toBe(true)
  expect(b.calls).toHaveLength(1)
  expect(warned).not.toHaveBeenCalled()
})

it('discards a segment that arrives after the reading stopped, and a plan that fails after it', async () => {
  let resolveLate: ((audio: SegmentAudio) => void) | undefined
  let rejectLate: ((error: unknown) => void) | undefined
  const late = bench({ synthesize: () => new Promise<SegmentAudio>((resolve) => { resolveLate = resolve }) })
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
  late.reader.toggle(M1)
  await settle()
  late.reader.toggle(M1)
  resolveLate?.(audio())
  await settle()
  expect(late.reader.getSnapshot()).toEqual({ reading: null })
  expect(players[0]?.state.enqueued).toEqual([])
  const pending = bench({ planCall: () => new Promise<ReadingPlan>((_resolve, reject) => { rejectLate = reject }) })
  pending.reader.toggle(M1)
  pending.reader.toggle(M1)
  rejectLate?.(new Error('too late'))
  await settle()
  expect(pending.reader.getSnapshot()).toEqual({ reading: null })
  expect(warned).not.toHaveBeenCalled()
})

it('names a non-Error failure by its text', async () => {
  // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- a non-Error rejection is the input under test
  const b = bench({ planCall: () => Promise.reject('offline') })
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
  b.reader.toggle(M1)
  await settle()
  expect(warned).toHaveBeenCalledExactlyOnceWith('[ui-read-aloud]', 'offline')
})

it('re-arms the drain check while the queue still holds audio at the check', async () => {
  const b = bench({ plan: plan([{ start: 0, end: 10 }, { start: 10, end: 20 }]) })
  b.reader.toggle(M1)
  await settle()
  // The pacing loop keeps waiting above the threshold, so the drain checks keep finding audio and re-arming.
  await vi.advanceTimersByTimeAsync(40_000 + 2 * SLACK + 1)
  expect(b.calls).toHaveLength(1)
  expect(b.reader.getSnapshot().reading?.phase).toBe('playing')
  expect(b.phases).toEqual(['loading', 'playing'])
})

it('stops with a console warning of the code and message when a segment fails, requesting nothing after it', async () => {
  const failure = new ReadingError('readAloud/synthesis-failed', 'Cloud synthesis failed: HTTP 429: busy')
  const b = bench({ plan: plan([{ start: 0, end: 10 }, { start: 10, end: 20 }]), audio: failure })
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
  b.reader.toggle(M1)
  await settle()
  expect(warned).toHaveBeenCalledExactlyOnceWith('[ui-read-aloud]', 'readAloud/synthesis-failed', 'Cloud synthesis failed: HTTP 429: busy')
  expect(b.reader.getSnapshot()).toEqual({ reading: null })
  expect(players[0]?.state.closed).toBe(true)
  await settle()
  expect(b.calls).toHaveLength(1)
})

it('stops with a console warning when the plan fails, and ends at once when the plan holds no segment', async () => {
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const failing = bench({ plan: new Error('assembly fault') })
  failing.reader.toggle(M1)
  await settle()
  expect(warned).toHaveBeenCalledExactlyOnceWith('[ui-read-aloud]', 'assembly fault')
  expect(failing.reader.getSnapshot()).toEqual({ reading: null })
  expect(players[0]?.state.closed).toBe(true)
  const empty = bench({ plan: plan([]) })
  empty.reader.toggle(M1)
  await settle()
  expect(empty.reader.getSnapshot()).toEqual({ reading: null })
  expect(empty.calls).toEqual([])
  expect(players[1]?.state.closed).toBe(true)
})

it('keeps one reading at a time: another message replaces it, and leaving the message being read stops it', async () => {
  const b = bench()
  b.reader.toggle(M1)
  await settle()
  b.reader.toggle(M2)
  expect(players[0]?.state.closed).toBe(true)
  expect(b.reader.getSnapshot().reading).toEqual({ ...M2, phase: 'loading' })
  await settle()
  b.reader.leave(M1)
  expect(b.reader.getSnapshot().reading).toEqual({ ...M2, phase: 'playing' })
  b.reader.leave(M2)
  expect(b.reader.getSnapshot()).toEqual({ reading: null })
  expect(players[1]?.state.closed).toBe(true)
})

it('dispose stops the reading, and an unsubscribed listener hears nothing afterwards', async () => {
  const b = bench()
  const listener = vi.fn()
  const unsubscribe = b.reader.subscribe(listener)
  b.reader.toggle(M1)
  await settle()
  b.reader.dispose()
  expect(b.reader.getSnapshot()).toEqual({ reading: null })
  expect(players[0]?.state.closed).toBe(true)
  unsubscribe()
  listener.mockClear()
  b.reader.toggle(M1)
  await settle()
  expect(listener).not.toHaveBeenCalled()
})
