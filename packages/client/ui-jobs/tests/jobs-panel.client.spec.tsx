// @vitest-environment jsdom
/**
 * The `jobs` slot occupant: nothing while closed (still publishing the
 * unpinned fact), the title bar over the list in the column and overlay
 * forms sized by the frame's width, and the full-frame page the frame itself
 * makes a modal.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import { JobsPanel, type JobsPanelProps } from '../src/client/JobsPanel.tsx'
import { SESSION, fakeJobs, job, listState, ok, refused, sourceHook, t, type FakeJobs } from './jobs-bench.client.ts'
import { surfaceStub, type FactoryCall } from './jobs-surface-bench.client.tsx'

afterEach(cleanup)

interface Bench {
  readonly view: ReturnType<typeof render>
  readonly setPinned: ReturnType<typeof vi.fn>
  readonly togglePinned: ReturnType<typeof vi.fn>
  readonly rerender: (next: Partial<JobsPanelProps>) => void
  /** Every factory call the panel made, in order. */
  readonly factoryCalls: readonly FactoryCall[]
}

/** `absent` mounts the panel over a session whose mirror carries no jobs entry at all. */
type Mirror = readonly JobView[] | 'absent'

function mount(mode: JobsPanelProps['mode'], jobs: Mirror = [job()], width = 320, fake: FakeJobs = fakeJobs()): Bench {
  const state = listState(jobs === 'absent' ? undefined : jobs)
  const setPinned = vi.fn()
  const togglePinned = vi.fn()
  const factoryCalls: FactoryCall[] = []
  const props = {
    mode,
    width,
    sessionId: SESSION,
    useSessions: sourceHook(() => state),
    api: fake.api,
    togglePinned,
    setPinned,
    renderFactorySlot: surfaceStub({
      state: () => state,
      api: fake.api,
      setJobExpanded: vi.fn(),
      clearReveal: vi.fn(),
      reveal: () => null,
    }, factoryCalls),
    useJobsPinned: sourceHook(() => mode !== 'closed'),
    useExpandedJobs: sourceHook(() => []),
    useRevealRequest: sourceHook(() => null),
    t,
  } as unknown as JobsPanelProps
  const view = render(<JobsPanel {...props} />)
  return {
    view,
    setPinned,
    togglePinned,
    factoryCalls,
    rerender(next) {
      Object.assign(props, next)
      view.rerender(<JobsPanel {...props} />)
    },
  }
}

describe('JobsPanel closed form', () => {
  it('renders nothing, still publishes the unpinned fact, and renders no surface', () => {
    const { view, setPinned, factoryCalls } = mount('closed')
    expect(view.container.innerHTML).toBe('')
    expect(setPinned).toHaveBeenCalledWith(false)
    expect(setPinned).toHaveBeenCalledOnce()
    expect(factoryCalls).toEqual([])
  })
})

describe('JobsPanel column and overlay forms', () => {
  it('docks the title bar, with the pin pressed, over the grouped surface it shows without a dismiss verb', () => {
    const { view, togglePinned, factoryCalls } = mount('column')
    const region = view.getByRole('region', { name: '后台任务' })
    expect(region.getAttribute('data-mode')).toBe('column')
    expect(within(region).getByText('后台任务')).toBeDefined()
    const pin = within(region).getByRole('button', { name: '取消固定' })
    expect(pin.getAttribute('aria-pressed')).toBe('true')
    expect(within(region).getByRole('heading', { name: '后台作业' })).toBeDefined()
    expect(within(region).getAllByRole('listitem')).toHaveLength(1)
    // The column is not transient: its one occurrence is the surface factory, with nothing to dismiss.
    expect(factoryCalls).toHaveLength(1)
    expect(factoryCalls[0]?.name).toBe('jobs.surface')
    expect(factoryCalls[0]?.dismiss).toBeUndefined()
    fireEvent.click(pin)
    expect(togglePinned).toHaveBeenCalledOnce()
  })

  it('is sized by the width owner prop', () => {
    const { view } = mount('column', [job()], 480)
    expect(view.getByRole('region', { name: '后台任务' }).style.getPropertyValue('--dsh-jobs-width')).toBe('480px')
  })

  it('draws the same title bar and list while it overlays the conversation', () => {
    const { view } = mount('overlay', [job(), job({ id: 'bash-2' as JobView['id'], label: 'sleep 9' })], 280)
    const region = view.getByRole('region', { name: '后台任务' })
    expect(region.getAttribute('data-mode')).toBe('overlay')
    expect(within(region).getAllByRole('listitem')).toHaveLength(2)
    expect(region.style.getPropertyValue('--dsh-jobs-width')).toBe('280px')
  })

  it('publishes the pinned fact from its mode on every change', () => {
    const { setPinned, rerender } = mount('column')
    expect(setPinned).toHaveBeenLastCalledWith(true)

    rerender({ mode: 'closed' })
    expect(setPinned).toHaveBeenLastCalledWith(false)
    rerender({ mode: 'overlay' })
    expect(setPinned).toHaveBeenLastCalledWith(true)
  })

  it('reads the empty state for a session whose mirror carries no jobs at all', () => {
    const { view } = mount('column', 'absent')
    expect(view.getByText('还没有后台任务')).toBeDefined()
  })
})

describe('JobsPanel page form', () => {
  it('lays out at the frame width; the frame owns the page as a modal, so the panel adds no dialog', () => {
    const { view } = mount('page', [job()], 700)
    const panel = view.getByRole('region', { name: '后台任务' })
    expect(panel.getAttribute('data-mode')).toBe('page')
    expect(panel.style.getPropertyValue('--dsh-jobs-width')).toBe('700px')
    expect(within(panel).getByRole('button', { name: '取消固定' })).toBeDefined()
    expect(view.queryByRole('dialog')).toBeNull()
  })

  it('leaves the Escape of a viewer opened from a row to that viewer', async () => {
    const fake = fakeJobs([{ text: 'kept\n', truncated: true, nextOffsetBytes: 9_000, totalBytes: 9_000 }])
    fake.readOutput = call => Promise.resolve(call.stream === 'stderr'
      ? refused('job-unavailable', 'no stream')
      : ok({ text: 'whole\n', nextOffsetBytes: 6, totalBytes: 6 }))
    const { view } = mount('page', [job()], 320, fake)
    const page = within(view.container)
    fireEvent.click(page.getByRole('button', { name: /pnpm run build/ }))
    await act(async () => {})
    fireEvent.click(page.getByRole('button', { name: '查看完整输出' }))
    await act(async () => {})
    const viewer = screen.getByRole('dialog', { name: '完整输出' })

    fireEvent.keyDown(viewer, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '完整输出' })).toBeNull()
    expect(page.getByRole('region', { name: '后台任务' })).toBeDefined()
  })
})
