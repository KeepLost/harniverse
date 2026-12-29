// @vitest-environment jsdom
/**
 * Session-header entry of the background tasks: the always-present icon with
 * its live ring, the popover it toggles (title bar, pin control, empty state,
 * dismissal), the pinned posture, and the completion toast it hosts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { JobsHeaderButton, type JobsHeaderButtonProps } from '../src/client/JobsHeaderButton.tsx'
import type { RevealRequest } from '../src/client/contract.ts'
import { SESSION, START, fakeJobs, job, listState, ok, refused, sourceHook, t, type FakeJobs } from './jobs-bench.client.ts'
import { surfaceStub, type FactoryCall } from './jobs-surface-bench.client.tsx'

// Live rows and the toast hold run on the clock, so every assertion pins it.
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** One mounted header entry with the plugin-level stores behind its hooks. */
interface Bench {
  readonly view: ReturnType<typeof render>
  /** Replace the session's job mirror and re-render. */
  readonly setJobs: (next: readonly JobView[]) => void
  /** Re-render so the hook stubs read the stores again. */
  readonly flush: () => void
  readonly pinned: ReturnType<typeof createSnapshotStore<boolean>>
  readonly expanded: ReturnType<typeof createSnapshotStore<readonly JobView['id'][]>>
  readonly reveal: ReturnType<typeof createSnapshotStore<RevealRequest | null>>
  readonly togglePinned: ReturnType<typeof vi.fn>
  readonly revealJob: ReturnType<typeof vi.fn>
  /** Every factory call the popover made, in order. */
  readonly factoryCalls: readonly FactoryCall[]
}

function mount(jobs: readonly JobView[] = [], fake: FakeJobs = fakeJobs()): Bench {
  let state = listState(jobs)
  const pinned = createSnapshotStore(false)
  const expanded = createSnapshotStore<readonly JobView['id'][]>([])
  const reveal = createSnapshotStore<RevealRequest | null>(null)
  let seq = 0
  const togglePinned = vi.fn()
  const revealJob = vi.fn((jobId: JobView['id']) => {
    seq += 1
    reveal.set({ jobId, seq })
  })
  const factoryCalls: FactoryCall[] = []
  const props = {
    sessionId: SESSION,
    useSessions: sourceHook(() => state),
    togglePinned,
    setPinned: vi.fn(),
    revealJob,
    useJobsPinned: sourceHook(() => pinned.getSnapshot()),
    useExpandedJobs: sourceHook(() => expanded.getSnapshot()),
    useRevealRequest: sourceHook(() => reveal.getSnapshot()),
    renderFactorySlot: surfaceStub({
      state: () => state,
      api: fake.api,
      setJobExpanded: vi.fn(),
      clearReveal: vi.fn(() => { reveal.set(null) }),
      reveal: () => reveal.getSnapshot(),
    }, factoryCalls),
    t,
  } as unknown as JobsHeaderButtonProps
  const view = render(<JobsHeaderButton {...props} />)
  const flush = (): void => { view.rerender(<JobsHeaderButton {...props} />) }
  return {
    view,
    pinned,
    expanded,
    reveal,
    togglePinned,
    revealJob,
    flush,
    factoryCalls,
    setJobs(next) {
      state = listState(next)
      flush()
    },
  }
}

const settled = (over: Partial<JobView> = {}): JobView =>
  job({ status: 'completed', exitCode: 0, finishedAt: START + 3_000, ...over })

describe('JobsHeaderButton entry', () => {
  it('is always present, even with no tasks, and then carries neither ring nor popover', () => {
    const { view } = mount([])
    const button = view.getByRole('button', { name: '后台任务' })
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[data-ring]')).toBeNull()
    expect(view.queryByRole('dialog')).toBeNull()
  })

  it('wraps the icon in a ring exactly while a listed task is live', () => {
    const { view, setJobs } = mount([job()])
    expect(view.container.querySelector('[data-ring]')).not.toBeNull()

    setJobs([settled()])
    expect(view.container.querySelector('[data-ring]')).toBeNull()

    setJobs([job({ id: 'bash-2' as JobView['id'], status: 'stopping' })])
    expect(view.container.querySelector('[data-ring]')).not.toBeNull()

    // A foreground command's record is followed by its transcript card, never by the ring.
    setJobs([job({ id: 'bash-3' as JobView['id'], foreground: true })])
    expect(view.container.querySelector('[data-ring]')).toBeNull()
  })

  it('toggles the popover while the panel is unpinned', () => {
    const { view } = mount([])
    const button = view.getByRole('button', { name: '后台任务' })
    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(view.getByRole('dialog', { name: '后台任务' })).toBeDefined()
    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(view.queryByRole('dialog')).toBeNull()
  })

  it('reads the pinned fact as its pressed state and unpins on click instead of opening the popover', () => {
    const { view, pinned, togglePinned, flush } = mount([])
    const button = view.getByRole('button', { name: '后台任务' })

    pinned.set(true)
    flush()
    expect(button.getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(button)
    expect(togglePinned).toHaveBeenCalledOnce()
    expect(view.queryByRole('dialog')).toBeNull()
  })
})

describe('JobsHeaderButton popover', () => {
  it('shows the grouped surface under the title and the pin control, and hands it the popover\x27s own close', () => {
    const { view, togglePinned, factoryCalls } = mount([])
    expect(factoryCalls).toEqual([])
    fireEvent.click(view.getByRole('button', { name: '后台任务' }))
    const dialog = view.getByRole('dialog', { name: '后台任务' })
    expect(within(dialog).getByText('后台任务')).toBeDefined()
    expect(within(dialog).getByRole('heading', { name: '后台作业' })).toBeDefined()
    expect(within(dialog).getByText('还没有后台任务')).toBeDefined()

    // One occurrence, of the surface factory, with a dismiss that closes this popover.
    expect(factoryCalls).toHaveLength(1)
    expect(factoryCalls[0]?.name).toBe('jobs.surface')
    act(() => { factoryCalls[0]?.dismiss?.() })
    expect(view.queryByRole('dialog')).toBeNull()

    fireEvent.click(view.getByRole('button', { name: '后台任务' }))
    const pin = within(view.getByRole('dialog', { name: '后台任务' })).getByRole('button', { name: '固定面板' })
    expect(pin.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(pin)
    expect(togglePinned).toHaveBeenCalledOnce()
  })

  it('closes on Escape and returns focus to the trigger', () => {
    const { view } = mount([])
    const trigger = view.getByRole('button', { name: '后台任务' })
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = view.getByRole('dialog', { name: '后台任务' })
    within(dialog).getByRole('button', { name: '固定面板' }).focus()

    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(view.queryByRole('dialog')).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
  })

  it('leaves the Escape of a viewer opened from a row to that viewer, keeping the popover', async () => {
    const fake = fakeJobs([{ text: 'kept\n', truncated: true, nextOffsetBytes: 9_000, totalBytes: 9_000 }])
    fake.readOutput = call => Promise.resolve(call.stream === 'stderr'
      ? refused('job-unavailable', 'no stream')
      : ok({ text: 'whole\n', nextOffsetBytes: 6, totalBytes: 6 }))
    const bench = mount([job()], fake)
    fireEvent.click(bench.view.getByRole('button', { name: '后台任务' }))
    const dialog = bench.view.getByRole('dialog', { name: '后台任务' })
    fireEvent.click(within(dialog).getByRole('button', { name: /pnpm run build/ }))
    await act(async () => {})
    fireEvent.click(within(dialog).getByRole('button', { name: '查看完整输出' }))
    await act(async () => {})
    const viewer = screen.getByRole('dialog', { name: '完整输出' })

    fireEvent.keyDown(viewer, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '完整输出' })).toBeNull()
    expect(bench.view.getByRole('dialog', { name: '后台任务' })).toBeDefined()
    expect(bench.view.getByRole('button', { name: '后台任务' }).getAttribute('aria-expanded')).toBe('true')
  })

  it('ignores other keys, and an Escape while closed', () => {
    const { view } = mount([])
    const trigger = view.getByRole('button', { name: '后台任务' })
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(view.queryByRole('dialog')).toBeNull()

    fireEvent.click(trigger)
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(view.getByRole('dialog', { name: '后台任务' })).toBeDefined()
  })

  it('closes on an outside pointer press but not on one inside', () => {
    const { view } = mount([])
    const trigger = view.getByRole('button', { name: '后台任务' })
    fireEvent.click(trigger)
    const dialog = view.getByRole('dialog', { name: '后台任务' })

    fireEvent.pointerDown(dialog)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')

    fireEvent.pointerDown(document.body)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('yields to the panel once pinned: an open popover closes and its focus returns to the trigger', () => {
    const { view, pinned, flush } = mount([])
    const trigger = view.getByRole('button', { name: '后台任务' })
    fireEvent.click(trigger)
    within(view.getByRole('dialog', { name: '后台任务' })).getByRole('button', { name: '固定面板' }).focus()

    pinned.set(true)
    flush()
    expect(view.queryByRole('dialog')).toBeNull()
    expect(trigger.getAttribute('aria-pressed')).toBe('true')
    expect(document.activeElement).toBe(trigger)
  })

  it('closes an open popover on pin without moving a focus that was outside it', () => {
    const { view, pinned, flush } = mount([])
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    fireEvent.click(view.getByRole('button', { name: '后台任务' }))
    outside.focus()

    pinned.set(true)
    flush()
    expect(view.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })
})

describe('JobsHeaderButton completion toast', () => {
  const TOAST_HOLD_MS = 4_000

  it('toasts a task seen live once it settles, exactly once', () => {
    const { setJobs, flush } = mount([job()])
    expect(screen.queryByRole('alert')).toBeNull()

    setJobs([settled()])
    const toast = screen.getByRole('alert')
    expect(toast.textContent).toBe('pnpm run build 已结束 · 已完成，查看')

    // The same settled mirror re-rendered raises nothing more, nor does a later collapse of the banner.
    flush()
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    act(() => { vi.advanceTimersByTime(TOAST_HOLD_MS) })
    expect(screen.queryByRole('alert')).toBeNull()
    flush()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('names a non-zero exit, a stop, and a failure by their outcome words', () => {
    const { setJobs } = mount([
      job({ id: 'bash-1' as JobView['id'], label: 'pnpm test' }),
      job({ id: 'bash-2' as JobView['id'], label: 'sleep 5' }),
      job({ id: 'bash-3' as JobView['id'], label: 'cargo check' }),
    ])
    setJobs([
      settled({ id: 'bash-1' as JobView['id'], label: 'pnpm test', exitCode: 1 }),
      settled({ id: 'bash-2' as JobView['id'], label: 'sleep 5', status: 'killed' }),
      settled({ id: 'bash-3' as JobView['id'], label: 'cargo check', status: 'failed' }),
    ])
    expect(screen.getByRole('alert').textContent).toBe('pnpm test 已结束 · 退出码 1，查看')
    act(() => { vi.advanceTimersByTime(TOAST_HOLD_MS) })
    expect(screen.getByRole('alert').textContent).toBe('sleep 5 已结束 · 已停止，查看')
    act(() => { vi.advanceTimersByTime(TOAST_HOLD_MS) })
    expect(screen.getByRole('alert').textContent).toBe('cargo check 已结束 · 已失败，查看')
    act(() => { vi.advanceTimersByTime(TOAST_HOLD_MS) })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('quotes only the first line of a multi-line command', () => {
    const { setJobs } = mount([job({ label: 'cd client\npnpm run build\n' })])
    setJobs([settled({ label: 'cd client\npnpm run build\n' })])
    expect(screen.getByRole('alert').textContent).toBe('cd client 已结束 · 已完成，查看')
  })

  it('raises no toast for a task already settled when the session loads, nor for a foreground record', () => {
    const { setJobs, flush } = mount([
      settled({ id: 'bash-1' as JobView['id'] }),
      job({ id: 'bash-2' as JobView['id'], foreground: true }),
    ])
    setJobs([
      settled({ id: 'bash-1' as JobView['id'] }),
      settled({ id: 'bash-2' as JobView['id'], foreground: true }),
    ])
    expect(screen.queryByRole('alert')).toBeNull()
    flush()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('stays silent while the settling task has its output expanded in a shown surface', () => {
    const { setJobs, expanded, flush } = mount([job()])
    expanded.set(['bash-1' as JobView['id']])
    flush()

    setJobs([settled()])
    expect(screen.queryByRole('alert')).toBeNull()

    // The settle was consumed by the open viewer: collapsing it later raises nothing either.
    expanded.set([])
    flush()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('offers 查看, which reveals the settling task by opening the popover on it', () => {
    const bench = mount([job()])
    bench.setJobs([settled()])
    expect(bench.view.getByRole('button', { name: '后台任务' }).getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '查看' }))
    expect(bench.revealJob).toHaveBeenCalledWith('bash-1')

    // Unpinned: the request opens the popover, and its list takes the request.
    bench.flush()
    const dialog = bench.view.getByRole('dialog', { name: '后台任务' })
    expect(within(dialog).getByRole('button', { name: /pnpm run build/ }).getAttribute('aria-expanded')).toBe('true')
    expect(bench.reveal.getSnapshot()).toBeNull()
  })

  it('opens the popover for a reveal request while unpinned, and leaves it to the pinned panel while pinned', () => {
    const bench = mount([])
    bench.pinned.set(true)
    bench.flush()
    bench.reveal.set({ jobId: 'bash-1' as JobView['id'], seq: 1 })
    bench.flush()
    expect(bench.view.queryByRole('dialog')).toBeNull()

    // The request still waits when the panel unpins, so the popover opens for it then.
    bench.pinned.set(false)
    bench.flush()
    expect(bench.view.getByRole('dialog', { name: '后台任务' })).toBeDefined()
  })
})
