// @vitest-environment jsdom
/** Gapless Web Audio scheduling of PCM chunks over a stand-in AudioContext. */
import { expect, it } from 'vitest'
import { createPcmPlayer } from '../src/client/player.ts'

/** Seconds between queuing a chunk and its earliest start. */
const LEAD = 0.03

function fakeContext() {
  const sources: FakeSource[] = []
  const buffers: FakeBuffer[] = []
  const state = { currentTime: 0, closed: false }
  interface FakeBuffer {
    readonly data: Float32Array
    readonly duration: number
    readonly sampleRate: number
    readonly channels: number
    getChannelData(): Float32Array
  }
  interface FakeSource {
    buffer: FakeBuffer | undefined
    connected: unknown
    started: number | undefined
    stopped: boolean
    emitEnded(): void
  }
  const context = {
    get currentTime() { return state.currentTime },
    destination: { kind: 'destination' },
    createBuffer(channels: number, length: number, sampleRate: number): FakeBuffer {
      const data = new Float32Array(length)
      const buffer = { data, duration: length / sampleRate, sampleRate, channels, getChannelData: () => data }
      buffers.push(buffer)
      return buffer
    },
    createBufferSource(): FakeSource {
      const listeners: (() => void)[] = []
      const source: FakeSource = {
        buffer: undefined, connected: undefined, started: undefined, stopped: false,
        emitEnded: () => { for (const listener of listeners) listener() },
      }
      sources.push(source)
      return Object.assign(source, {
        connect: (node: unknown) => { source.connected = node },
        start: (when: number) => { source.started = when },
        stop: () => { source.stopped = true },
        addEventListener: (_type: string, listener: () => void) => { listeners.push(listener) },
      })
    },
    async close() { state.closed = true },
  }
  return { context, sources, buffers, state }
}

/** Interleaved-free 16-bit little-endian samples of `values`. */
const pcm = (...values: number[]): Uint8Array => {
  const bytes = new Uint8Array(values.length * 2)
  const view = new DataView(bytes.buffer)
  values.forEach((value, index) => { view.setInt16(index * 2, value, true) })
  return bytes
}

it('converts each chunk to float samples and starts it exactly where the previous one ends', () => {
  const fake = fakeContext()
  const player = createPcmPlayer(fake.context as unknown as AudioContext)
  player.enqueue(pcm(32767, -32768, 0, 16384), 8000)
  player.enqueue(pcm(1, 2), 8000)
  expect(fake.buffers.map(buffer => [buffer.channels, buffer.sampleRate, buffer.duration])).toEqual([[1, 8000, 0.0005], [1, 8000, 0.00025]])
  expect(Array.from(fake.buffers[0]!.data)).toEqual([32767 / 32_768, -1, 0, 0.5])
  expect(fake.sources.map(source => [source.connected, source.started])).toEqual([
    [{ kind: 'destination' }, LEAD], [{ kind: 'destination' }, LEAD + 0.0005],
  ])
  expect(player.bufferedSeconds()).toBe(LEAD + 0.00075)
})

it('reads a view with an offset inside a larger buffer and starts at once after a gap in arrival', () => {
  const fake = fakeContext()
  const player = createPcmPlayer(fake.context as unknown as AudioContext)
  const backing = new Uint8Array([9, 9, 1, 0, 2, 0, 9, 9])
  player.enqueue(backing.subarray(2, 6), 1000)
  expect(Array.from(fake.buffers[0]!.data)).toEqual([1 / 32_768, 2 / 32_768])
  // The audio clock passed the queued audio: the next chunk starts after the lead, not in the past.
  fake.state.currentTime = 5
  player.enqueue(pcm(7, 8), 1000)
  expect(fake.sources[1]?.started).toBe(5 + LEAD)
  expect(player.bufferedSeconds()).toBeCloseTo(LEAD + 0.002, 10)
  fake.state.currentTime = 20
  expect(player.bufferedSeconds()).toBe(0)
})

it('close stops the queued sources and releases the output, and an ended source leaves the playing set', () => {
  const fake = fakeContext()
  const player = createPcmPlayer(fake.context as unknown as AudioContext)
  player.enqueue(pcm(1), 1000)
  player.enqueue(pcm(1), 1000)
  fake.sources[0]?.emitEnded()
  player.close()
  expect(fake.sources.map(source => source.stopped)).toEqual([false, true])
  expect(fake.state.closed).toBe(true)
})
