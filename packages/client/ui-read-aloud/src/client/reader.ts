/**
 * One reading at a time per plugin. A reply's segments are requested one by one, each only once little of the received
 * audio is still unplayed, so stopping early leaves the later segments unsynthesized and unbilled.
 * @module @deepseek-ai/dsh-client-ui-read-aloud/client/reader
 */

import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { ReadingPlan, ReadingTarget, SegmentAudio, SegmentRequest } from '@deepseek-ai/dsh-api-remotes/client'

/** Gapless playback of PCM chunks in arrival order. */
export interface PcmPlayer {
  /**
   * Queue samples behind the audio already queued.
   * @param pcm - whole 16-bit little-endian mono samples.
   * @param sampleRate - samples per second.
   */
  enqueue(pcm: Uint8Array, sampleRate: number): void
  /** @returns seconds of queued audio not yet played. */
  bufferedSeconds(): number
  /** Silence the queue and release the audio device. */
  close(): void
}

/** Host calls and the audio output a reader drives. */
export interface ReaderPorts {
  plan(target: ReadingTarget, signal: AbortSignal): Promise<ReadingPlan>
  synthesize(request: SegmentRequest, signal: AbortSignal): Promise<SegmentAudio>
  /** Called while the click that starts a reading is handled, so the browser lets the output start. */
  createPlayer(): PcmPlayer
}

/** What every action row shows: the reading in progress, `loading` until audio is queued and whenever the queue runs dry. */
export interface ReaderState {
  readonly reading: (ReadingTarget & { readonly phase: 'loading' | 'playing' }) | null
}

interface Run {
  readonly target: ReadingTarget
  readonly abort: AbortController
  readonly player: PcmPlayer
  /** Wakes when the queued audio should have run out. */
  drain?: ReturnType<typeof setTimeout>
  /** Set once nothing more will be queued, so running out of audio is the end and not a wait. */
  closing?: true
}

/** Slack added to a wait for queued audio, in milliseconds, so the wake lands after the audio clock passed the mark. */
const SLACK_MS = 20
const LOG_TAG = '[ui-read-aloud]'

const same = (a: ReadingTarget, b: ReadingTarget): boolean => a.sessionId === b.sessionId && a.messageId === b.messageId

/** A Remote failure of the readAloud namespace, carried as an Error so its stable code stays available to the reader. */
export class ReadingError extends Error {
  override readonly name = 'ReadingError'

  /**
   * @param code - the Remote failure code, such as `readAloud/synthesis-failed`.
   * @param message - the Host's diagnostic.
   */
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

/** The code and message of a Remote failure, or the message of any other error. */
function describe(error: unknown): unknown[] {
  return error instanceof ReadingError ? [error.code, error.message] : [error instanceof Error ? error.message : String(error)]
}

/** Decode base64 PCM the way the browser exposes it. */
function samples(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Reading state and its pacing loop, shared by every action row of one Client plugin. */
export class Reader implements HostObservable<ReaderState> {
  private state: ReaderState = { reading: null }
  private readonly listeners = new Set<() => void>()
  private current: Run | undefined

  /** @param ports - Host calls and audio output. */
  constructor(private readonly ports: ReaderPorts) {}

  /** @returns the current reading state; a new reference per change. */
  getSnapshot = (): ReaderState => this.state

  /** @param listener - invalidation callback. @returns unsubscribe function. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Stop the reading of this message, or start reading it and stop any other reading.
   * @param target - Session and message of the clicked action.
   */
  toggle(target: ReadingTarget): void {
    if (this.current !== undefined && same(this.current.target, target)) {
      this.stop()
      return
    }
    this.stop()
    const run: Run = { target, abort: new AbortController(), player: this.ports.createPlayer() }
    this.current = run
    this.publish({ reading: { ...target, phase: 'loading' } })
    void this.read(run)
  }

  /**
   * Stop the reading of this message, as when its action row unmounts or its Session leaves the screen.
   * @param target - Session and message that is no longer on screen.
   */
  leave(target: ReadingTarget): void {
    if (this.current !== undefined && same(this.current.target, target)) this.stop()
  }

  /** Stop the reading in progress; a disposed reader still accepts later toggles. */
  dispose(): void {
    this.stop()
  }

  /** End the run's request, timers, and audio; pending steps of its loop then find another current run. */
  private release(run: Run): void {
    this.current = undefined
    run.abort.abort()
    clearTimeout(run.drain)
    run.player.close()
  }

  private stop(): void {
    if (this.current === undefined) return
    this.release(this.current)
    this.publish({ reading: null })
  }

  private publish(state: ReaderState): void {
    this.state = state
    for (const listener of this.listeners) listener()
  }

  /** Publish a phase change of the run; an unchanged phase publishes nothing. */
  private phase(run: Run, phase: 'loading' | 'playing'): void {
    if (this.current !== run || this.state.reading?.phase === phase) return
    this.publish({ reading: { ...run.target, phase } })
  }

  private async read(run: Run): Promise<void> {
    let plan: ReadingPlan
    try {
      plan = await this.ports.plan(run.target, run.abort.signal)
    } catch (error) {
      if (this.current === run) this.fail(error)
      return
    }
    for (const segment of plan.segments) {
      await this.playedDownTo(run, plan.dispatchBelowMs)
      if (this.current !== run) return
      let audio: SegmentAudio
      try {
        audio = await this.ports.synthesize({ ...run.target, ...segment, voice: plan.voice }, run.abort.signal)
      } catch (error) {
        if (this.current === run) this.fail(error)
        return
      }
      if (this.current !== run) return
      run.player.enqueue(samples(audio.pcm), plan.sampleRate)
      this.audible(run)
    }
    // Audio already received plays to its end before the reading ends.
    run.closing = true
    await this.playedDownTo(run, 0)
    if (this.current === run) this.stop()
  }

  /** A failed plan or segment stops the reading at once; the failure is reported, never surfaced as a result. */
  private fail(error: unknown): void {
    console.warn(LOG_TAG, ...describe(error))
    this.stop()
  }

  /** Wait until at most `ms` of queued audio is unplayed, or until the run stops. */
  private async playedDownTo(run: Run, ms: number): Promise<void> {
    for (;;) {
      const excess = run.player.bufferedSeconds() * 1000 - ms
      if (this.current !== run || excess <= 0) return
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          clearTimeout(timer)
          run.abort.signal.removeEventListener('abort', wake)
          resolve()
        }
        const timer = setTimeout(wake, excess + SLACK_MS)
        run.abort.signal.addEventListener('abort', wake, { once: true })
      })
    }
  }

  /** Audio was queued: the run is audible until the queue runs dry, which returns it to loading while more is expected. */
  private audible(run: Run): void {
    this.phase(run, 'playing')
    clearTimeout(run.drain)
    const check = (): void => {
      if (this.current !== run || run.closing === true) return
      const left = run.player.bufferedSeconds() * 1000
      if (left <= 0) this.phase(run, 'loading')
      else run.drain = setTimeout(check, left + SLACK_MS)
    }
    run.drain = setTimeout(check, run.player.bufferedSeconds() * 1000 + SLACK_MS)
  }
}
