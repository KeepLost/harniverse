/**
 * Host event-loop monitor. One unref'd timer measures how late each of its
 * ticks fires, so a blocked Host main thread shows up as a stall with the
 * length of the block. Observation only: nothing here repairs, restarts, or
 * reconfigures anything.
 * @module
 */

import type { HostLoopView, HostStallRecord } from './types.ts'

/** Tick cadence in milliseconds: fine enough to bound a stall to one tick, cheap enough to always run. */
export const LOOP_TICK_MS = 250
/** A late tick shorter than this is scheduler noise, not a blocked loop. */
export const STALL_FLOOR_MS = 50
/** A stall at or above this is kept as a record for the board. */
export const STALL_RECORD_MS = 100
/** A stall at or above this is reported as it happens. */
export const STALL_REPORT_MS = 1_000
/** How long a stall stays in the window; a stall needs a whole tick plus the floor, so the window itself bounds the records. */
export const STALL_WINDOW_MS = 60_000

/** Test-only injection points (production uses the wall clock and an unref'd interval). */
export interface LoopInternals {
  readonly now?: () => number
  readonly setTimer?: (callback: () => void, ms: number) => () => void
}

/** The production timer: an unref'd interval that never keeps the process alive. */
function interval(callback: () => void, ms: number): () => void {
  const timer = setInterval(callback, ms)
  timer.unref()
  return () => { clearInterval(timer) }
}

/**
 * Measures how late an unref'd timer's ticks fire and keeps the stalls of the
 * Host main thread for the board's one-minute window.
 */
export class EventLoopMonitor {
  private lastTick: number | undefined
  private stopTimer: (() => void) | undefined
  private readonly stalls: HostStallRecord[] = []
  private readonly now: () => number
  private readonly setTimer: (callback: () => void, ms: number) => () => void

  /**
   * @param onReport - receives each stall at or above {@link STALL_REPORT_MS} as it happens.
   * @param internals - the clock and timer to run on.
   */
  constructor(
    private readonly onReport: (stall: HostStallRecord) => void,
    internals: LoopInternals = {},
  ) {
    this.now = internals.now ?? Date.now
    this.setTimer = internals.setTimer ?? interval
  }

  /** Start the tick; a second start while running changes nothing. */
  start(): void {
    if (this.stopTimer !== undefined) return
    this.lastTick = undefined
    this.stopTimer = this.setTimer(() => { this.tick() }, LOOP_TICK_MS)
  }

  /** Stop the tick and forget every stall. */
  stop(): void {
    const stop = this.stopTimer
    this.stopTimer = undefined
    this.lastTick = undefined
    this.stalls.length = 0
    stop?.()
  }

  /**
   * The last minute for the board.
   * @returns its longest stall, the time lost to stalls, and the recorded stalls, newest first.
   */
  view(): HostLoopView {
    const cutoff = this.now() - STALL_WINDOW_MS
    const window = this.stalls.filter(stall => stall.at >= cutoff)
    return {
      maxStallMs: window.reduce((longest, stall) => Math.max(longest, stall.blockedMs), 0),
      stalledMs: window.reduce((sum, stall) => sum + stall.blockedMs, 0),
      stalls: window.filter(stall => stall.blockedMs >= STALL_RECORD_MS).reverse(),
    }
  }

  private tick(): void {
    const at = this.now()
    const previous = this.lastTick
    this.lastTick = at
    if (previous === undefined) return
    const blockedMs = at - previous - LOOP_TICK_MS
    if (blockedMs < STALL_FLOOR_MS) return
    const stall: HostStallRecord = { at, blockedMs }
    this.stalls.push(stall)
    if (blockedMs >= STALL_REPORT_MS) this.onReport(stall)
  }
}
