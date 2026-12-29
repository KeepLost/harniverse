// @vitest-environment jsdom
/**
 * The background-task surfaces assembled through the real slot machinery: the
 * production apply registers its entries over one plugin-level store set, and
 * the production renderer binds the inject `hooks` compartment into selector
 * hooks. So the panel's published pinned fact reaches the header entry, a
 * reveal request opens the popover on its job, a settle raises exactly one
 * toast unless the output is expanded, and disposing the plugin withdraws
 * every surface.
 */
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, within } from '@testing-library/react'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { JobView, SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import { SlotTestRuntime, usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject } from '../src/client/index.ts'
import { SESSION, START, fakeJobs, job, type FakeJobs } from './jobs-bench.client.ts'

// The service reads its initial locale from the browser; these specs assert
// the shipped Chinese copy, so they state the browser they assume.
usePinnedBrowserLanguages('zh-CN')

const SID = SESSION

afterEach(cleanup)

/** The two registry faces a contributed group needs, as the test plugins reach them. */
interface SlotFaces {
  inject: (key: string, setup: () => () => void) => () => void
  register: (options: object, component: unknown) => () => void
}

/**
 * A group contributed the way ui-subagent and ui-scheduler contribute theirs:
 * through `slots.inject`, ordered against the built-in 后台作业 group, and
 * dressed in the chrome the slot hands every entry.
 * @param name - list entry id.
 * @param order - list position; the built-in group sits at 20.
 * @param label - heading text.
 * @returns a plugin registering the group.
 */
function contributedGroup(name: string, order: number, label: string) {
  return {
    inject: ['slots'],
    apply(ctx: unknown) {
      const slots = (ctx as { slots: SlotFaces }).slots
      slots.inject('jobs.group', () => slots.register({ name: 'jobs.group', id: name, order }, (props: { groupClass: string; headingClass: string }) => (
        <section className={props.groupClass} data-group={name}><h3 className={props.headingClass}>{label}</h3></section>
      )))
    },
  }
}

/** What the frame decides about the jobs column; the layout fake flips it. */
interface Occupancy {
  mode: 'closed' | 'column'
  width: number
}

/** The keyed Chat node the frame hands the notice renderer. */
const NOTICE_NODE = {
  key: '10:job-noticem7',
  kind: 'job-notice',
  id: 'm7',
  target: 'chat',
  anchorSeq: 7,
  location: { kind: 'unresolved' },
  visibility: 'visible',
  data: { seq: 7, time: 700, jobId: 'bash-1' },
}

const settled = (over: Partial<JobView> = {}): JobView =>
  job({ status: 'completed', exitCode: 0, finishedAt: START + 3_000, ...over })

interface Bench {
  readonly runtime: SlotTestRuntime
  readonly view: ReturnType<SlotTestRuntime['renderRoot']>
  readonly fake: FakeJobs
  readonly toggleJobsPinned: ReturnType<typeof vi.fn>
  readonly occupancy: SnapshotStore<Occupancy>
}

/** The test-owned frame: the notice row, the header utilities, and the jobs column, all under the session scope. */
type FrameProps = PropsRenderSlots<'conversation.chat.node' | 'conversation.session.header.utilities' | 'jobs'>

async function bench(initial: readonly JobView[] = [job()]): Promise<Bench> {
  const runtime = await SlotTestRuntime.create()
  const fake = fakeJobs()
  runtime.provide('connection', { api: fake.api, isLoopback: false } as never)
  const occupancy = createSnapshotStore<Occupancy>({ mode: 'closed', width: 320 })
  const toggleJobsPinned = vi.fn(() => {
    occupancy.update((draft) => { draft.mode = draft.mode === 'closed' ? 'column' : 'closed' })
  })
  runtime.provide('layout', { toggleJobsPinned })
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.provide('locale', locale)
  runtime.slots.installLocale(locale)
  await runtime.sessions.add({ id: SID, summary: { title: 'S', displayTitle: 'S', cwd: '/proj' } })
  await setJobs(runtime, initial)

  function Frame({ renderSlot, SessionProvider }: FrameProps) {
    const column = useSyncExternalStore(
      listener => occupancy.subscribe(listener),
      () => occupancy.getSnapshot(),
    )
    return (
      <SessionProvider>
        {renderSlot('conversation.chat.node', {
          node: NOTICE_NODE,
          selectedCallId: undefined,
          cwd: undefined,
          openFile: () => {},
          inspectCall: () => {},
          revealCall: () => false,
          forkAt: () => {},
          loadImage: () => Promise.reject(new Error('unused')),
          loadModelImage: () => Promise.reject(new Error('unused')),
          fileMentions: () => undefined,
          externalLinks: { open: () => true },
        } as never, { entryKey: 'job-notice', hookContext: '' } as never)}
        {renderSlot('conversation.session.header.utilities', {})}
        {renderSlot('jobs', column as never)}
      </SessionProvider>
    )
  }
  await runtime.root.declare({
    'conversation.chat.node': { kind: 'keyed', scope: 'session' },
    'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
    'jobs': { kind: 'single', scope: 'session' },
  } as never, Frame as never)
  await runtime.mount({ inject: [...inject], apply })
  const view = runtime.renderRoot()
  return { runtime, view, fake, toggleJobsPinned, occupancy }
}

/** Replace the session's job mirror the way a `session/jobs` frame would. */
async function setJobs(runtime: SlotTestRuntime, jobs: readonly JobView[]): Promise<void> {
  await act(async () => {
    runtime.sessions.list.update((draft) => { draft.jobsBySession = { ...draft.jobsBySession, [SID]: jobs } })
  })
}

describe('background tasks through the real slot machinery', () => {
  it('always shows the header entry, with the ring following the live mirror', async () => {
    const { runtime, view } = await bench([job()])
    const button = view.getByRole('button', { name: '后台任务' })
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(button.querySelector('[data-ring]')).not.toBeNull()
    expect(view.container.querySelector('[data-mode]')).toBeNull()

    await setJobs(runtime, [settled()])
    expect(button.querySelector('[data-ring]')).toBeNull()

    await setJobs(runtime, [])
    expect(view.getByRole('button', { name: '后台任务' })).toBeDefined()
    await runtime.dispose()
  })

  it('carries the panel\'s published pinned fact to the header entry, and back on unpin', async () => {
    const { runtime, view, toggleJobsPinned } = await bench()
    const button = view.getByRole('button', { name: '后台任务' })
    fireEvent.click(button)
    const popover = view.getByRole('dialog', { name: '后台任务' })

    fireEvent.click(within(popover).getByRole('button', { name: '固定面板' }))
    expect(toggleJobsPinned).toHaveBeenCalledOnce()
    // The frame seated the column; its occupant published the pinned fact.
    const panel = view.getByRole('region', { name: '后台任务' })
    expect(within(panel).getByRole('button', { name: '取消固定' }).getAttribute('aria-pressed')).toBe('true')
    expect(within(panel).getAllByRole('listitem')).toHaveLength(1)
    expect(button.getAttribute('aria-pressed')).toBe('true')
    expect(view.queryByRole('dialog')).toBeNull()

    // While pinned the entry unpins instead of opening the popover.
    fireEvent.click(button)
    expect(toggleJobsPinned).toHaveBeenCalledTimes(2)
    expect(view.queryByRole('region', { name: '后台任务' })).toBeNull()
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(view.queryByRole('dialog')).toBeNull()
    await runtime.dispose()
  })

  it('reveals a noticed job from the transcript row in the popover, or in the pinned panel', async () => {
    const { runtime, view } = await bench([job()])
    const notice = view.container.querySelector('[data-job-notice]')!
    expect(within(notice as HTMLElement).getByText('后台任务已结束 · bash-1')).toBeDefined()

    fireEvent.click(within(notice as HTMLElement).getByRole('button', { name: '查看输出' }))
    const popover = view.getByRole('dialog', { name: '后台任务' })
    expect(within(popover).getByRole('button', { name: /pnpm run build/ }).getAttribute('aria-expanded')).toBe('true')

    // The same request lands in the panel once it is pinned.
    fireEvent.click(within(popover).getByRole('button', { name: '固定面板' }))
    const panel = view.getByRole('region', { name: '后台任务' })
    expect(within(panel).getByRole('button', { name: /pnpm run build/ }).getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(within(notice as HTMLElement).getByRole('button', { name: '查看输出' }))
    expect(within(panel).getByRole('button', { name: /pnpm run build/ }).getAttribute('aria-expanded')).toBe('true')
    expect(view.queryByRole('dialog')).toBeNull()
    await runtime.dispose()
  })

  it('raises exactly one toast for a task that settles unseen, and its 查看 reveals the task', async () => {
    const { runtime, view, fake } = await bench([job()])
    await setJobs(runtime, [settled()])
    const toast = view.getByRole('alert')
    expect(toast.textContent).toBe('pnpm run build 已结束 · 已完成，查看')

    fireEvent.click(within(toast).getByRole('button', { name: '查看' }))
    const popover = view.getByRole('dialog', { name: '后台任务' })
    expect(within(popover).getByRole('button', { name: /pnpm run build/ }).getAttribute('aria-expanded')).toBe('true')
    expect(fake.follows).toEqual([{ jobId: 'bash-1', offsetBytes: 0 }])

    // Re-publishing the same settled mirror raises nothing more.
    await setJobs(runtime, [settled()])
    expect(view.getAllByRole('alert')).toHaveLength(1)
    await runtime.dispose()
  })

  it('stays silent for a settle whose output is expanded in the open popover', async () => {
    const { runtime, view } = await bench([job()])
    fireEvent.click(view.getByRole('button', { name: '后台任务' }))
    const popover = view.getByRole('dialog', { name: '后台任务' })
    fireEvent.click(within(popover).getByRole('button', { name: /pnpm run build/ }))

    await setJobs(runtime, [settled()])
    expect(view.queryByRole('alert')).toBeNull()
    await runtime.dispose()
  })

  it('withdraws every surface with the plugin fiber (HMR safety through the real runtime)', async () => {
    const runtime = await SlotTestRuntime.create()
    const fake = fakeJobs()
    runtime.provide('connection', { api: fake.api, isLoopback: false } as never)
    const locale = new LocaleRuntime(runtime.ctx)
    runtime.provide('locale', locale)
    runtime.slots.installLocale(locale)
    runtime.provide('layout', { toggleJobsPinned: vi.fn() })
    await runtime.sessions.add({ id: SID, summary: { title: 'S', displayTitle: 'S', cwd: '/proj' } })
    function BareFrame({ renderSlot, SessionProvider }: PropsRenderSlots<'conversation.session.header.utilities'>) {
      return <SessionProvider>{renderSlot('conversation.session.header.utilities', {})}</SessionProvider>
    }
    await runtime.root.declare({ 'conversation.session.header.utilities': { kind: 'list', scope: 'session' } } as never, BareFrame as never)
    const handle = await runtime.mount({ inject: [...inject], apply })
    const view = runtime.renderRoot()
    expect(view.getByRole('button', { name: '后台任务' })).toBeDefined()

    await handle.dispose()
    expect(view.queryByRole('button', { name: '后台任务' })).toBeNull()
    expect(runtime.slots.entries('conversation.session.header.utilities')).toHaveLength(0)
    await runtime.dispose()
  })

  it('groups the surface: contributed groups order around the built-in 后台作业 group under one chrome', async () => {
    const { runtime, view } = await bench([job()])
    // Registration order is not display order: the scheduler group registers first.
    await runtime.mount(contributedGroup('schedules', 30, '定时任务') as never)
    await runtime.mount(contributedGroup('subagents', 10, '子代理') as never)

    fireEvent.click(view.getByRole('button', { name: '后台任务' }))
    const popover = view.getByRole('dialog', { name: '后台任务' })
    const headings = within(popover).getAllByRole('heading')
    expect(headings.map(node => node.textContent)).toEqual(['子代理', '后台作业', '定时任务'])
    // Every group wears the chrome the slot hands it, so contributed groups match the built-in one.
    for (const heading of headings) {
      expect(heading.className).toBe(headings[1]!.className)
      expect(heading.parentElement!.className).toBe(headings[1]!.parentElement!.className)
    }
    // The job list stays flat under its heading: one list, one row, no further layering.
    const jobsGroup = within(popover).getByRole('heading', { name: '后台作业' }).parentElement!
    expect(within(jobsGroup).getAllByRole('list', { name: '后台任务列表' })).toHaveLength(1)
    expect(within(jobsGroup).getAllByRole('listitem')).toHaveLength(1)

    // The pinned panel shows the same grouped surface, and the factory leaves with the plugin.
    fireEvent.click(within(popover).getByRole('button', { name: '固定面板' }))
    const panel = view.getByRole('region', { name: '后台任务' })
    expect(within(panel).getAllByRole('heading').map(node => node.textContent)).toEqual(['子代理', '后台作业', '定时任务'])
    await runtime.dispose()
    expect(runtime.slots.entries('jobs.group')).toHaveLength(0)
  })

  it('keeps the jobs group alone with its empty state when nothing else contributes', async () => {
    const { runtime, view } = await bench([])
    fireEvent.click(view.getByRole('button', { name: '后台任务' }))
    const popover = view.getByRole('dialog', { name: '后台任务' })
    expect(within(popover).getAllByRole('heading').map(node => node.textContent)).toEqual(['后台作业'])
    expect(within(popover).getByText('还没有后台任务')).toBeDefined()
    await runtime.dispose()
  })

  it('hands a group the dismiss verb of its surface: a dismiss closes the popover but never the pinned column', async () => {
    const { runtime, view } = await bench([])
    let dismissed = 0
    await runtime.mount({
      inject: ['slots'],
      apply(ctx: unknown) {
        const slots = (ctx as { slots: SlotFaces }).slots
        slots.inject('jobs.group', () => slots.register({ name: 'jobs.group', id: 'navigating', order: 10 }, (props: { dismiss?: () => void }) => (
          <button type="button" onClick={() => { dismissed += 1; props.dismiss?.() }}>navigate away</button>
        )))
      },
    } as never)

    fireEvent.click(view.getByRole('button', { name: '后台任务' }))
    fireEvent.click(within(view.getByRole('dialog', { name: '后台任务' })).getByRole('button', { name: 'navigate away' }))
    expect(dismissed).toBe(1)
    expect(view.queryByRole('dialog', { name: '后台任务' })).toBeNull()

    fireEvent.click(view.getByRole('button', { name: '后台任务' }))
    fireEvent.click(within(view.getByRole('dialog', { name: '后台任务' })).getByRole('button', { name: '固定面板' }))
    const panel = within(view.getByRole('region', { name: '后台任务' }))
    fireEvent.click(panel.getByRole('button', { name: 'navigate away' }))
    // The column is not a transient surface: its occurrence hands no dismiss verb.
    expect(dismissed).toBe(2)
    expect(view.getByRole('region', { name: '后台任务' })).toBeDefined()
    await runtime.dispose()
  })
})
