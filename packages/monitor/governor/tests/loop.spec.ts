/** Event-loop monitor: stall measurement, the one-minute window, and the board view. */

import { describe, expect, it, vi } from 'vitest'
import { EventLoopMonitor, LOOP_TICK_MS, STALL_WINDOW_MS } from '../src/loop.ts'

/** A monitor on a hand-driven clock whose timer only fires when the case says so. */
function harness() {
  const onReport = vi.fn()
  let now = 1_000
  let tick: (() => void) | undefined
  const setTimer = vi.fn((callback: () => void) => {
    tick = callback
    return stop
  })
  const stop = vi.fn()
  const monitor = new EventLoopMonitor(onReport, { now: () => now, setTimer })
  const fire = (elapsed: number): void => {
    now += elapsed
    tick?.()
  }
  return { monitor, fire, onReport, setTimer, stop, advance: (ms: number) => { now += ms } }
}

describe('EventLoopMonitor', () => {
  it('measures each stall against the tick cadence and reports long ones as they happen', () => {
    const { monitor, fire, onReport } = harness()
    monitor.start()
    fire(LOOP_TICK_MS) // the first tick only sets the baseline
    expect(onReport).not.toHaveBeenCalled()

    fire(LOOP_TICK_MS + 1_500)
    expect(onReport).toHaveBeenCalledOnce()
    expect(onReport).toHaveBeenCalledWith({ at: 3_000, blockedMs: 1_500 })
    fire(LOOP_TICK_MS + 30) // scheduler noise: neither counted nor recorded
    fire(LOOP_TICK_MS + 120) // kept for the board, too short to report
    expect(onReport).toHaveBeenCalledOnce()
    expect(monitor.view()).toEqual({
      maxStallMs: 1_500,
      stalledMs: 1_620,
      stalls: [{ at: 3_650, blockedMs: 120 }, { at: 3_000, blockedMs: 1_500 }],
    })
  })

  it('keeps only the last minute and starts and stops once', () => {
    const { monitor, fire, advance, setTimer, stop } = harness()
    monitor.start()
    monitor.start()
    expect(setTimer).toHaveBeenCalledOnce()
    fire(LOOP_TICK_MS)
    fire(LOOP_TICK_MS + 400)
    expect(monitor.view().stalledMs).toBe(400)

    advance(STALL_WINDOW_MS + 1)
    expect(monitor.view()).toEqual({ maxStallMs: 0, stalledMs: 0, stalls: [] })

    monitor.stop()
    monitor.stop()
    expect(stop).toHaveBeenCalledOnce()
    monitor.start()
    expect(setTimer).toHaveBeenCalledTimes(2)
  })

  it('runs on the wall clock and an unref’d interval when nothing is injected', () => {
    const monitor = new EventLoopMonitor(() => { throw new Error('no stall can happen between these lines') })
    monitor.start()
    expect(monitor.view()).toEqual({ maxStallMs: 0, stalledMs: 0, stalls: [] })
    monitor.stop()
  })
})
