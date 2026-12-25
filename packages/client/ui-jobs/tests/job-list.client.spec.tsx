// @vitest-environment jsdom
/**
 * The background-task list the popover and the pinned panel share: which jobs
 * it lists and in what order, how each row reads, the ticking clock, the
 * two-press stop, the expandable output viewer with its follow polling and
 * complete-output footer, and the reveal request it consumes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import { JobList, type JobListProps } from '../src/client/JobList.tsx'
import { SESSION, START, fakeJobs, job, ok, refused, t, type FakeJobs } from './jobs-bench.client.ts'

// Live rows read the clock; the stop confirmation and the poll run on timers.
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

interface Bench {
  readonly view: ReturnType<typeof render>
  readonly fake: FakeJobs
  readonly setJobExpanded: ReturnType<typeof vi.fn>
  readonly clearReveal: ReturnType<typeof vi.fn>
  readonly rerender: (next: Partial<JobListProps>) => void
  /** The rows in display order. */
  readonly rows: () => HTMLElement[]
  /** The one terminal card an expanded row draws. */
  readonly card: () => HTMLElement
}

function mount(jobs: readonly JobView[], windows: Parameters<typeof fakeJobs>[0] = []): Bench {
  const fake = fakeJobs(windows)
  const setJobExpanded = vi.fn()
  const clearReveal = vi.fn()
  const props: JobListProps = {
    jobs,
    api: fake.api,
    sessionId: SESSION,
    setJobExpanded,
    clearReveal,
    revealJobId: undefined,
    t,
  }
  const view = render(<JobList {...props} />)
  return {
    view,
    fake,
    setJobExpanded,
    clearReveal,
    rows: () => view.getAllByRole('listitem'),
    card: () => view.container.querySelector('[data-terminal]') as HTMLElement,
    rerender(next) {
      Object.assign(props, next)
      view.rerender(<JobList {...props} />)
    },
  }
}

/** The row's toggle button, named by the command it shows. */
function toggleOf(row: HTMLElement, label: string): HTMLElement {
  return within(row).getByRole('button', { name: new RegExp(label) })
}

/** The status marker a row leads with. */
function markerOf(row: HTMLElement): string | null {
  return row.querySelector('[data-marker]')?.getAttribute('data-marker') ?? null
}

/** The outcome and duration text at the right end of a row, one span each. */
function factsOf(row: HTMLElement): string {
  const facts = row.querySelector('[data-facts]')
  return facts === null ? '' : [...facts.children].map(child => child.textContent ?? '').join(' ')
}

/** Expand the row showing `label` and let its first follow read land. */
async function expand(bench: Bench, label: string): Promise<void> {
  fireEvent.click(toggleOf(bench.rows()[0]!, label))
  await act(async () => {})
}

const settled = (over: Partial<JobView> = {}): JobView =>
  job({ status: 'completed', exitCode: 0, finishedAt: START + 3_000, ...over })

/** A first follow window whose ring dropped early output, so the complete stream is longer than the pane. */
const TRUNCATED_WINDOW = [{ text: 'kept\n', truncated: true, nextOffsetBytes: 9_000, totalBytes: 9_000 }]

describe('JobList listing', () => {
  it('reads the empty state when the session has no background tasks', () => {
    const { view } = mount([job({ foreground: true })])
    expect(view.getByText('还没有后台任务')).toBeDefined()
    expect(view.queryByRole('list')).toBeNull()
  })

  it('lists background tasks only, live first by start, then settled newest-first', () => {
    const { rows } = mount([
      job({ id: 'bash-3' as JobView['id'], label: 'old done', status: 'completed', startedAt: START, finishedAt: START + 1_000 }),
      job({ id: 'bash-4' as JobView['id'], label: 'fg live', foreground: true }),
      job({ id: 'bash-2' as JobView['id'], label: 'later live', startedAt: START + 5_000 }),
      job({ id: 'bash-1' as JobView['id'], label: 'earlier live', startedAt: START }),
      job({ id: 'bash-5' as JobView['id'], label: 'new done', status: 'failed', startedAt: START, finishedAt: START + 9_000 }),
    ])
    expect(rows().map(row => row.textContent ?? '')).toEqual([
      expect.stringContaining('earlier live'),
      expect.stringContaining('later live'),
      expect.stringContaining('new done'),
      expect.stringContaining('old done'),
    ])
  })
})

describe('JobList rows', () => {
  it('shows the elapsed time of a live row under the running marker', () => {
    vi.setSystemTime(START + 65_000)
    const { rows } = mount([job()])
    expect(markerOf(rows()[0]!)).toBe('live')
    expect(factsOf(rows()[0]!)).toBe('1分5秒')
    expect(toggleOf(rows()[0]!, 'pnpm run build').getAttribute('title')).toBe('查看输出')
  })

  it('reads a clean exit as a green dot with only the duration', () => {
    const { rows } = mount([settled()])
    expect(markerOf(rows()[0]!)).toBe('success')
    expect(factsOf(rows()[0]!)).toBe('3秒')
  })

  it('reads a non-zero exit as a red dot naming the exit code', () => {
    const { rows } = mount([settled({ exitCode: 2 })])
    expect(markerOf(rows()[0]!)).toBe('failure')
    expect(factsOf(rows()[0]!)).toBe('退出码 2 3秒')
  })

  it('reads a stop as a grey dot saying 已停止, and a failure as a red dot saying 已失败', () => {
    const { rows } = mount([
      settled({ status: 'killed', label: 'sleep 9' }),
      settled({ id: 'bash-2' as JobView['id'], label: 'cargo test', status: 'failed' }),
    ])
    expect(markerOf(rows()[0]!)).toBe('stopped')
    expect(factsOf(rows()[0]!)).toBe('已停止 3秒')
    expect(markerOf(rows()[1]!)).toBe('failure')
    expect(factsOf(rows()[1]!)).toBe('已失败 3秒')
  })

  it('ticks a live row once per second and freezes a settled one', () => {
    vi.setSystemTime(START + 1_000)
    const { rows } = mount([
      job({ id: 'bash-1' as JobView['id'], label: 'live' }),
      settled({ id: 'bash-2' as JobView['id'], label: 'done' }),
    ])
    expect(factsOf(rows()[0]!)).toBe('1秒')
    expect(factsOf(rows()[1]!)).toBe('3秒')

    act(() => { vi.advanceTimersByTime(2_000) })
    expect(factsOf(rows()[0]!)).toBe('3秒')
    expect(factsOf(rows()[1]!)).toBe('3秒')
  })

  it('runs no clock while no listed row is live', () => {
    const interval = vi.spyOn(globalThis, 'setInterval')
    mount([settled(), job({ id: 'bash-2' as JobView['id'], foreground: true })])
    expect(interval).not.toHaveBeenCalled()
  })

  it('stops the clock once the last live row settles', () => {
    const interval = vi.spyOn(globalThis, 'setInterval')
    const clear = vi.spyOn(globalThis, 'clearInterval')
    const { rerender } = mount([job()])
    expect(interval).toHaveBeenCalledTimes(1)
    rerender({ jobs: [settled()] })
    expect(clear).toHaveBeenCalledTimes(1)
  })

  it('reads the elapsed time of a task that appears while the list is shown at once', () => {
    const { rows, rerender } = mount([settled({ id: 'bash-1' as JobView['id'] })])
    vi.setSystemTime(START + 5_000)
    rerender({ jobs: [job({ id: 'bash-2' as JobView['id'], label: 'sleep 9' })] })
    expect(factsOf(rows()[0]!)).toBe('5秒')
  })
})

describe('JobList two-press stop', () => {
  it('arms on the first press and kills on the second', async () => {
    const { fake, rows } = mount([job()])
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: '停止' }))
    expect(fake.kills).toEqual([])
    expect(within(rows()[0]!).getByRole('button', { name: '确认停止' }).getAttribute('data-confirming')).toBe('true')

    await act(async () => { fireEvent.click(within(rows()[0]!).getByRole('button', { name: '确认停止' })) })
    expect(fake.kills).toEqual([{ jobId: 'bash-1' }])
    expect(within(rows()[0]!).getByRole('button', { name: '停止' })).toBeDefined()
  })

  it('reverts the confirmation on its own timeout without killing', async () => {
    const { fake, rows } = mount([job()])
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: '停止' }))

    await act(async () => { vi.advanceTimersByTime(2_500) })
    expect(within(rows()[0]!).getByRole('button', { name: '停止' })).toBeDefined()
    expect(fake.kills).toEqual([])
  })

  it('shows a refused stop as an inline alert', async () => {
    const { fake, rows } = mount([job()])
    fake.killOutcome = { ok: false, message: 'registry is absent' }
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: '停止' }))

    await act(async () => { fireEvent.click(within(rows()[0]!).getByRole('button', { name: '确认停止' })) })
    expect(screen.getByRole('alert').textContent).toBe('停止失败：registry is absent')
  })

  it('shows a transport failure of the stop as an inline alert', async () => {
    const { fake, rows } = mount([job()])
    fake.killOutcome = { reject: new Error('wire down') }
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: '停止' }))

    await act(async () => { fireEvent.click(within(rows()[0]!).getByRole('button', { name: '确认停止' })) })
    expect(screen.getByRole('alert').textContent).toBe('停止失败：wire down')
  })

  it('renders a non-Error stop rejection through its string form', async () => {
    const { fake, rows } = mount([job()])
    fake.killOutcome = { reject: 'carrier gone' }
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: '停止' }))

    await act(async () => { fireEvent.click(within(rows()[0]!).getByRole('button', { name: '确认停止' })) })
    expect(screen.getByRole('alert').textContent).toBe('停止失败：carrier gone')
  })

  it('offers no stop while the registry is already stopping the task', () => {
    const { fake, rows } = mount([job({ status: 'stopping' })])
    expect(within(rows()[0]!).getByText('正在停止')).toBeDefined()
    expect(within(rows()[0]!).queryByRole('button', { name: '停止' })).toBeNull()
    expect(fake.kills).toEqual([])
  })
})

describe('JobList expandable output', () => {
  it('expands a row on click into its terminal card and collapses it again', async () => {
    const bench = mount([job()], [{ text: 'tick 1\n' }])
    const row = bench.rows()[0]!
    expect(bench.view.container.querySelector('[data-terminal]')).toBeNull()

    await expand(bench, 'pnpm run build')
    expect(bench.card().getAttribute('data-running')).toBe('')
    expect(bench.card().textContent).toContain('pnpm run build')
    expect(bench.card().textContent).toContain('tick 1')
    expect(toggleOf(row, 'pnpm run build').getAttribute('aria-expanded')).toBe('true')
    expect(toggleOf(row, 'pnpm run build').getAttribute('title')).toBe('收起输出')
    expect(bench.setJobExpanded).toHaveBeenLastCalledWith('bash-1', true)

    fireEvent.click(toggleOf(row, 'pnpm run build'))
    expect(bench.view.container.querySelector('[data-terminal]')).toBeNull()
    expect(bench.setJobExpanded).toHaveBeenLastCalledWith('bash-1', false)
  })

  it('expands a settled row as readily as a live one', async () => {
    const bench = mount([settled()], [{ text: 'done\n', status: 'completed' }])
    await expand(bench, 'pnpm run build')
    expect(bench.card().getAttribute('data-running')).toBeNull()
    expect(bench.card().textContent).toContain('done')
    expect(within(bench.rows()[0]!).queryByRole('button', { name: '停止' })).toBeNull()
  })

  it('shows 无输出 for a settled task that produced none', async () => {
    const bench = mount([settled()])
    await expand(bench, 'pnpm run build')
    expect(within(bench.card()).getByText('无输出')).toBeDefined()
  })

  it('names the terminating signal on a stopped task and never calls the stop a success', async () => {
    const bench = mount([settled({ status: 'killed', signal: 'SIGTERM', exitCode: null })])
    await expand(bench, 'pnpm run build')
    const card = within(bench.card())
    expect(card.getByText('信号 SIGTERM')).toBeDefined()
    expect(card.getByText('已停止')).toBeDefined()
    expect(card.queryByText('已完成')).toBeNull()
  })

  it('carries the copy-command, wrap, and search controls on the card', async () => {
    const bench = mount([job()], [{ text: 'alpha\nbeta\n' }])
    await expand(bench, 'pnpm run build')
    const card = within(bench.card())
    expect(card.getByRole('button', { name: '复制命令' })).toBeDefined()
    expect(card.getByRole('button', { name: '自动换行' })).toBeDefined()
    fireEvent.click(card.getByRole('button', { name: '搜索输出' }))
    fireEvent.change(card.getByRole('searchbox', { name: '搜索输出' }), { target: { value: 'beta' } })
    expect(card.getByText('1 行匹配')).toBeDefined()
  })

  it('withdraws the row from the expanded set when the list unmounts', async () => {
    const bench = mount([job()])
    await expand(bench, 'pnpm run build')
    bench.view.unmount()
    expect(bench.setJobExpanded).toHaveBeenLastCalledWith('bash-1', false)
  })

  it('follows the ring from offset 0 and appends each polled window', async () => {
    const bench = mount([job()], [{ text: 'tick 1\n' }, { text: 'tick 2\n' }, { text: 'tick 3\n' }])
    await expand(bench, 'pnpm run build')
    expect(bench.card().textContent).toContain('tick 1')
    expect(bench.fake.follows).toEqual([{ jobId: 'bash-1', offsetBytes: 0 }])

    await act(async () => { vi.advanceTimersByTime(500) })
    expect(bench.card().textContent).toContain('tick 2')
    await act(async () => { vi.advanceTimersByTime(500) })
    expect(bench.card().textContent).toContain('tick 3')
    expect(bench.fake.follows).toEqual([
      { jobId: 'bash-1', offsetBytes: 0 },
      { jobId: 'bash-1', offsetBytes: 7 },
      { jobId: 'bash-1', offsetBytes: 14 },
    ])
  })

  it('reads once more after the row settles and then stops polling', async () => {
    const bench = mount([job()], [{ text: 'tail\n', status: 'completed', nextOffsetBytes: 5, totalBytes: 5 }])
    await expand(bench, 'pnpm run build')
    // One read at a time: each tick fires the read the previous one scheduled.
    for (let tick = 0; tick < 3; tick += 1) await act(async () => { vi.advanceTimersByTime(500) })
    expect(bench.fake.follows).toHaveLength(4)

    bench.rerender({ jobs: [settled()] })
    await act(async () => {})
    expect(bench.fake.follows).toHaveLength(5)
    expect(bench.fake.follows.at(-1)).toEqual({ jobId: 'bash-1', offsetBytes: 5 })
    expect(bench.card().getAttribute('data-running')).toBeNull()
    expect(bench.card().textContent).toContain('tail')

    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(bench.fake.follows).toHaveLength(5)
  })

  it('clears the poll when the row collapses', async () => {
    const bench = mount([job()], [{ text: 'tick 1\n' }])
    const row = bench.rows()[0]!
    await expand(bench, 'pnpm run build')

    fireEvent.click(toggleOf(row, 'pnpm run build'))
    const collapsed = bench.fake.follows.length
    await act(async () => { vi.advanceTimersByTime(1_500) })
    expect(bench.fake.follows).toHaveLength(collapsed)
  })

  it('renders a refused follow inline and keeps polling while the row is live', async () => {
    const bench = mount([job()])
    let reads = 0
    bench.fake.followOverride = () => {
      reads += 1
      return Promise.resolve(reads === 1
        ? refused('job-unavailable', 'job bash-1 is gone')
        : ok({ text: 'back\n', nextOffsetBytes: 5, truncated: false, totalBytes: 5, status: 'running' }))
    }
    await expand(bench, 'pnpm run build')
    expect(screen.getByRole('alert').textContent).toBe('输出读取失败：job bash-1 is gone')
    expect(bench.card()).not.toBeNull()

    await act(async () => { vi.advanceTimersByTime(500) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(bench.card().textContent).toContain('back')
  })

  it('renders a transport failure of the follow inline', async () => {
    const bench = mount([job()])
    bench.fake.followOverride = () => Promise.reject(new Error('wire down'))
    await expand(bench, 'pnpm run build')
    expect(screen.getByRole('alert').textContent).toBe('输出读取失败：wire down')
  })

  it('renders a non-Error follow rejection through its string form', async () => {
    const bench = mount([job()])
    // oxlint-disable-next-line prefer-promise-reject-errors -- the string rejection is the case under test
    bench.fake.followOverride = () => Promise.reject('carrier dropped')
    await expand(bench, 'pnpm run build')
    expect(screen.getByRole('alert').textContent).toBe('输出读取失败：carrier dropped')
  })

  it('drops a follow settlement that lands after the row collapsed', async () => {
    const deferred = Promise.withResolvers<unknown>()
    const bench = mount([job()])
    bench.fake.followOverride = () => deferred.promise
    const row = bench.rows()[0]!
    await expand(bench, 'pnpm run build')
    fireEvent.click(toggleOf(row, 'pnpm run build'))

    deferred.resolve(ok({ text: 'late\n', nextOffsetBytes: 5, truncated: true, totalBytes: 5, status: 'running' }))
    await act(async () => {})
    expect(bench.view.container.querySelector('[data-terminal]')).toBeNull()
    expect(bench.fake.follows).toHaveLength(1)

    // A fresh pane starts from the ring's start, untouched by the dropped read.
    bench.fake.followOverride = () => Promise.resolve(ok({ text: 'fresh\n', nextOffsetBytes: 6, truncated: false, totalBytes: 6, status: 'running' }))
    await expand(bench, 'pnpm run build')
    expect(bench.card().textContent).toContain('fresh')
    expect(bench.fake.follows.at(-1)).toEqual({ jobId: 'bash-1', offsetBytes: 0 })
  })

  it('drops a follow rejection that lands after the row collapsed', async () => {
    const deferred = Promise.withResolvers<unknown>()
    const bench = mount([job()])
    bench.fake.followOverride = () => deferred.promise
    const row = bench.rows()[0]!
    await expand(bench, 'pnpm run build')
    fireEvent.click(toggleOf(row, 'pnpm run build'))

    deferred.reject(new Error('late failure'))
    await act(async () => {})
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('JobList complete-output footer', () => {
  it('draws no footer while the pane shows everything the ring holds', async () => {
    const bench = mount([job()], [{ text: 'all\n' }])
    await expand(bench, 'pnpm run build')
    expect(within(bench.rows()[0]!).queryByRole('button', { name: '查看完整输出' })).toBeNull()
    expect(bench.fake.reads).toEqual([])
  })

  it('offers the footer once the ring holds more than the pane received', async () => {
    const bench = mount([job()], [{ text: 'part', nextOffsetBytes: 4, totalBytes: 9 }])
    await expand(bench, 'pnpm run build')
    expect(within(bench.rows()[0]!).getByRole('button', { name: '查看完整输出' })).toBeDefined()
  })

  it('pages the complete stream in the viewer once the ring truncated early output', async () => {
    const bench = mount([job()], TRUNCATED_WINDOW)
    bench.fake.readOutput = call => Promise.resolve(call.stream === 'stderr'
      ? ok({ text: '', nextOffsetBytes: 0, totalBytes: 0 })
      : call.offsetBytes === undefined
        ? ok({ text: 'page 1\n', nextOffsetBytes: 65_536, totalBytes: 70_000 })
        : ok({ text: 'page 2\n', nextOffsetBytes: 70_000, totalBytes: 70_000 }))
    await expand(bench, 'pnpm run build')

    // One probe decides whether a second stream exists before any viewer opens.
    expect(bench.fake.reads).toEqual([{ jobId: 'bash-1', stream: 'stderr', offsetBytes: 0, maxBytes: 1 }])
    const row = within(bench.rows()[0]!)
    expect(row.queryByRole('tab')).toBeNull()

    fireEvent.click(row.getByRole('button', { name: '查看完整输出' }))
    await act(async () => {})
    const viewer = screen.getByRole('dialog', { name: '完整输出' })
    expect(within(viewer).getByText('page 1')).toBeDefined()
    expect(bench.fake.reads[1]).toEqual({ jobId: 'bash-1', stream: 'stdout', offsetBytes: undefined, maxBytes: 65_536 })

    fireEvent.click(within(viewer).getByRole('button', { name: '加载更多' }))
    await act(async () => {})
    expect(within(viewer).getByText('page 2')).toBeDefined()
    expect(bench.fake.reads[2]).toEqual({ jobId: 'bash-1', stream: 'stdout', offsetBytes: 65_536, maxBytes: 65_536 })
    expect(within(viewer).queryByRole('button', { name: '加载更多' })).toBeNull()

    fireEvent.click(within(viewer).getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('surfaces a refused page read inside the viewer and retries it', async () => {
    const bench = mount([job()], TRUNCATED_WINDOW)
    let attempts = 0
    bench.fake.readOutput = call => Promise.resolve(call.stream === 'stderr'
      ? ok({ text: '', nextOffsetBytes: 0, totalBytes: 0 })
      : (attempts += 1) === 1
        ? refused('job-unavailable', 'output unavailable')
        : ok({ text: 'retried', nextOffsetBytes: 0, totalBytes: 0 }))
    await expand(bench, 'pnpm run build')
    fireEvent.click(within(bench.rows()[0]!).getByRole('button', { name: '查看完整输出' }))
    await act(async () => {})
    const viewer = screen.getByRole('dialog', { name: '完整输出' })
    expect(within(viewer).getByRole('alert').textContent).toBe('加载失败：output unavailable')

    fireEvent.click(within(viewer).getByRole('button', { name: '加载更多' }))
    await act(async () => {})
    expect(within(viewer).getByText('retried')).toBeDefined()
  })

  it('offers the stdout / stderr tabs once the stderr probe reports bytes, and reads the selected stream', async () => {
    const bench = mount([job()], TRUNCATED_WINDOW)
    let stderrBytes = 0
    // The probe reads one byte at offset 0; a viewer page is anything else.
    bench.fake.readOutput = call => Promise.resolve(call.stream === 'stderr' && call.maxBytes === 1
      ? ok({ text: '', nextOffsetBytes: 0, totalBytes: stderrBytes })
      : ok({ text: `${call.stream} page\n`, nextOffsetBytes: 0, totalBytes: 0 }))
    await expand(bench, 'pnpm run build')
    const row = within(bench.rows()[0]!)
    expect(row.queryByRole('tablist')).toBeNull()

    // stderr that arrives later is found by the probe settling runs.
    stderrBytes = 12
    bench.rerender({ jobs: [settled()] })
    await act(async () => {})
    expect(row.getByRole('tab', { name: '标准输出' }).getAttribute('aria-selected')).toBe('true')
    expect(row.getByRole('tab', { name: '错误输出' }).getAttribute('aria-selected')).toBe('false')

    fireEvent.click(row.getByRole('tab', { name: '错误输出' }))
    expect(row.getByRole('tab', { name: '错误输出' }).getAttribute('aria-selected')).toBe('true')
    // The tab only selects the stream the viewer reads; switching back is free.
    fireEvent.click(row.getByRole('tab', { name: '标准输出' }))
    expect(row.getByRole('tab', { name: '标准输出' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(row.getByRole('tab', { name: '错误输出' }))
    fireEvent.click(row.getByRole('button', { name: '查看完整输出' }))
    await act(async () => {})
    const viewer = screen.getByRole('dialog', { name: '完整输出 · 错误输出' })
    expect(within(viewer).getByText('stderr page')).toBeDefined()
    expect(bench.fake.reads.at(-1)).toEqual({ jobId: 'bash-1', stream: 'stderr', offsetBytes: undefined, maxBytes: 65_536 })
  })

  it('leaves the stream tabs away while the stderr probe cannot read', async () => {
    const bench = mount([job()], TRUNCATED_WINDOW)
    bench.fake.readOutput = () => Promise.reject(new Error('no stream'))
    await expand(bench, 'pnpm run build')
    let row = within(bench.rows()[0]!)
    expect(row.queryByRole('tab')).toBeNull()
    expect(row.getByRole('button', { name: '查看完整输出' })).toBeDefined()

    // A refused probe is just as undecided.
    bench.fake.readOutput = call => Promise.resolve(call.stream === 'stderr'
      ? refused('job-unavailable', 'stream gone')
      : ok({ text: 'out', nextOffsetBytes: 0, totalBytes: 0 }))
    bench.rerender({ jobs: [settled()] })
    await act(async () => {})
    row = within(bench.rows()[0]!)
    expect(row.queryByRole('tab')).toBeNull()
    expect(row.getByRole('button', { name: '查看完整输出' })).toBeDefined()
  })
  it('drops a stderr probe that lands after the job settled, keeping the newer answer', async () => {
    const deferred = Promise.withResolvers<unknown>()
    const bench = mount([job()], TRUNCATED_WINDOW)
    let probes = 0
    bench.fake.readOutput = (call) => {
      if (call.stream !== 'stderr') return Promise.resolve(ok({ text: 'out\n', nextOffsetBytes: 0, totalBytes: 0 }))
      probes += 1
      return probes === 1 ? deferred.promise : Promise.resolve(ok({ text: '', nextOffsetBytes: 0, totalBytes: 12 }))
    }
    await expand(bench, 'pnpm run build')
    expect(within(bench.rows()[0]!).queryByRole('tablist')).toBeNull()

    bench.rerender({ jobs: [settled()] })
    await act(async () => {})
    const row = within(bench.rows()[0]!)
    expect(row.getByRole('tablist')).toBeDefined()

    deferred.resolve(ok({ text: '', nextOffsetBytes: 0, totalBytes: 0 }))
    await act(async () => {})
    expect(row.getByRole('tablist')).toBeDefined()
  })

  it('drops a failed stderr probe that lands after the job settled', async () => {
    const deferred = Promise.withResolvers<unknown>()
    const bench = mount([job()], TRUNCATED_WINDOW)
    let probes = 0
    bench.fake.readOutput = (call) => {
      if (call.stream !== 'stderr') return Promise.resolve(ok({ text: 'out\n', nextOffsetBytes: 0, totalBytes: 0 }))
      probes += 1
      return probes === 1 ? deferred.promise : Promise.resolve(ok({ text: '', nextOffsetBytes: 0, totalBytes: 12 }))
    }
    await expand(bench, 'pnpm run build')
    bench.rerender({ jobs: [settled()] })
    await act(async () => {})

    deferred.reject(new Error('too late'))
    await act(async () => {})
    expect(within(bench.rows()[0]!).getByRole('tablist')).toBeDefined()
  })
})

describe('JobList reveal request', () => {
  it('expands the row a reveal request names and withdraws the request', async () => {
    const bench = mount([job({ id: 'bash-1' as JobView['id'] }), job({ id: 'bash-2' as JobView['id'], label: 'sleep 9' })])
    bench.rerender({ revealJobId: 'bash-2' as JobView['id'] })
    await act(async () => {})
    expect(toggleOf(bench.rows()[1]!, 'sleep 9').getAttribute('aria-expanded')).toBe('true')
    expect(toggleOf(bench.rows()[0]!, 'pnpm run build').getAttribute('aria-expanded')).toBe('false')
    expect(bench.clearReveal).toHaveBeenCalledOnce()
  })

  it('withdraws a reveal request no listed row matches', () => {
    const bench = mount([])
    bench.rerender({ revealJobId: 'bash-9' as JobView['id'] })
    expect(bench.clearReveal).toHaveBeenCalledOnce()
  })
})
