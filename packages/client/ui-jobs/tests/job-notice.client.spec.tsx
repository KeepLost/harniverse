// @vitest-environment jsdom
/**
 * The tool-jobs completion notice in the transcript: the Definition that
 * takes the notice over from the generic context row, and the keyed renderer
 * that titles it by the outcome, shows the command beneath, and reveals the
 * job's output.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import type {
  ChatConversationViewNode, ConversationEventInput, ConversationNodeDefinition,
  ConversationViewDefinition,
} from '@deepseek-ai/dsh-client-runtime/client'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-runtime/client'
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import { chatViewDefinition } from '@deepseek-ai/dsh-client-ui-conversation/src/client/conversation-nodes/chat-snapshot-builder.ts'
import { messageDefinition } from '@deepseek-ai/dsh-client-ui-conversation/src/client/conversation-nodes/message.ts'
import { JobNoticeRow, type JobNoticeRowProps } from '../src/client/JobNoticeRow.tsx'
import { jobNoticeDefinition, type JobNoticeChatData } from '../src/client/job-notice.ts'
import { SESSION, START, job, listState, sourceHook, t } from './jobs-bench.client.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

/** A `user/message` event as the log carries it; `surfaceOp: 'append'` is the transcript's durable source. */
function message(seq: number, data: Record<string, unknown>, surfaceOp: unknown = 'append'): ConversationEventInput {
  return { event: { seq, time: seq * 100, type: 'user/message', surfaceOp, data } as unknown as ConversationEventInput['event'], view: undefined }
}

/** The completion notice tool-jobs writes when a background job settles. */
function notice(seq: number, jobId = 'bash-1', source: Record<string, unknown> = {}, surfaceOp: unknown = 'append'): ConversationEventInput {
  return message(seq, {
    id: `m${String(seq)}`,
    role: 'user',
    content: [{ type: 'text', text: `background job ${jobId} finished [status: completed].` }],
    source: {
      kind: 'plugin',
      plugin: 'tool-jobs',
      form: 'notice',
      summary: 'bash pnpm test [status: completed]',
      subject: { kind: 'job', id: jobId },
      ...source,
    },
  }, surfaceOp)
}

/** An ordinary prompt from the human. */
function prompt(seq: number, text: string): ConversationEventInput {
  return message(seq, { id: `m${String(seq)}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** The Definition set under test: the generic message classifier beside the notice Definition. */
class Definitions {
  constructor(private readonly list: readonly ConversationNodeDefinition[]) {}
  entries(): readonly ConversationNodeDefinition[] {
    return this.list
  }

  fallbackEntry(): undefined {
    return undefined
  }
}

class Views {
  entries(): readonly ConversationViewDefinition[] {
    return [chatViewDefinition]
  }
}

/** Assemble a chat window over both definitions and return its final nodes. */
function assembled(
  events: readonly ConversationEventInput[],
  definitions: readonly ConversationNodeDefinition[] = [messageDefinition, jobNoticeDefinition],
): ChatConversationViewNode[] {
  const run = new ConversationNodeAssembler(new Definitions(definitions), new Views())
  run.replaceWindow(events, false)
  run.flush()
  const snapshot = run.snapshot('chat') as { nodes: { values(): readonly ChatConversationViewNode[] } } | undefined
  return [...(snapshot?.nodes.values() ?? [])]
}

describe('jobNoticeDefinition match', () => {
  it('claims a tool-jobs job notice for the chat target exclusively', () => {
    expect(jobNoticeDefinition.match(notice(7).event)).toEqual({ id: 'm7', role: 'start', exclusive: true })
  })

  it('leaves every other message alone', () => {
    expect(jobNoticeDefinition.match(prompt(7, 'hello').event)).toBeNull()
    expect(jobNoticeDefinition.match(notice(7, 'bash-1', { plugin: 'plan-mode' }).event)).toBeNull()
    expect(jobNoticeDefinition.match(notice(7, 'bash-1', { form: 'instructions' }).event)).toBeNull()
    expect(jobNoticeDefinition.match(notice(7, 'bash-1', { subject: undefined }).event)).toBeNull()
    expect(jobNoticeDefinition.match(notice(7, 'bash-1', { subject: { kind: 'session', id: 's1' } }).event)).toBeNull()
    expect(jobNoticeDefinition.match(notice(7, 'bash-1', { kind: 'user' }).event)).toBeNull()
    // A replacement copy of the surface is model-only, never transcript material.
    expect(jobNoticeDefinition.match(notice(7, 'bash-1', {}, { op: 'replace' }).event)).toBeNull()
    expect(jobNoticeDefinition.match({ seq: 8, time: 0, type: 'turn/start', data: { turn: 1 } })).toBeNull()
  })
})

describe('jobNoticeDefinition fold', () => {
  it('takes the notice over from the generic input-message definition, whatever the registration order', () => {
    for (const definitions of [[messageDefinition, jobNoticeDefinition], [jobNoticeDefinition, messageDefinition]]) {
      const [node, ...rest] = assembled([notice(7)], definitions)
      expect(rest).toEqual([])
      expect(node).toMatchObject({
        key: '10:job-noticem7',
        kind: 'job-notice',
        id: 'm7',
        target: 'chat',
        anchorSeq: 7,
        visibility: 'visible',
        data: { seq: 7, time: 700, jobId: 'bash-1' },
      })
    }
  })

  it('leaves prompts and subject-less plugin notices to the generic definition', () => {
    const nodes = assembled([
      prompt(6, 'run the tests'),
      notice(7, 'bash-1', { subject: undefined }),
    ])
    expect(nodes.map(node => node.kind)).toEqual(['user', 'context'])
    expect(nodes.every(node => node.kind !== 'job-notice')).toBe(true)
  })

  it('folds the notice identically from replay, live append, and history prepend', () => {
    const replay = assembled([notice(7)])
    expect(replay).toHaveLength(1)

    const live = new ConversationNodeAssembler(new Definitions([messageDefinition, jobNoticeDefinition]), new Views())
    live.replaceWindow([], false)
    live.append(notice(7))
    live.flush()
    const liveNodes = [...((live.snapshot('chat') as { nodes: { values(): readonly ChatConversationViewNode[] } }).nodes.values())]
    expect(liveNodes.map(({ location: _location, ...node }) => node)).toEqual(replay.map(({ location: _location, ...node }) => node))

    const prepend = new ConversationNodeAssembler(new Definitions([messageDefinition, jobNoticeDefinition]), new Views())
    prepend.replaceWindow([], true)
    prepend.flush()
    prepend.prepend([notice(7)], false)
    prepend.flush()
    const prepended = [...((prepend.snapshot('chat') as { nodes: { values(): readonly ChatConversationViewNode[] } }).nodes.values())]
    expect(prepended.map(({ location: _location, ...node }) => node)).toEqual(replay.map(({ location: _location, ...node }) => node))
  })

  it('covers the Definition interface paths directly', () => {
    const match = { event: notice(7).event, id: 'm7', role: 'start', location: { kind: 'unresolved' as const } }
    const state = jobNoticeDefinition.start({} as never, match as never, {} as never)
    expect(state).toEqual({ seq: 7, time: 700, jobId: 'bash-1' })
    // The engine only starts a Context from a matched event; any other start is a defect and fails loud.
    const turnStart = { seq: 8, time: 0, type: 'turn/start', data: { turn: 1 } } as ConversationEventInput['event']
    for (const event of [turnStart, prompt(7, 'x').event, notice(7, 'bash-1', { subject: undefined }).event]) {
      expect(() => { jobNoticeDefinition.start({} as never, { ...match, event } as never, {} as never) })
        .toThrow('job-notice start requires a tool-jobs job notice')
    }
    // The notice is a single-event Context: an update leaves the state untouched.
    expect(jobNoticeDefinition.update({ state } as never, { ...match, role: 'update' } as never)).toBe(state)
    // A Context that never started publishes nothing.
    expect(jobNoticeDefinition.buildViewNode!({ state: undefined } as never)).toBeNull()
    const fallback = jobNoticeDefinition.buildViewNode!({ key: 'k', id: 'm7', state } as never)
    expect(fallback).toMatchObject({ key: 'k', location: { kind: 'unresolved' } })
  })
})

/** The outcome and duration at the right end of a notice row, one span each. */
function factsOf(container: HTMLElement): string | null {
  const facts = container.querySelector('[data-facts]')
  return facts === null ? null : [...facts.children].map(child => child.textContent ?? '').join(' ')
}

function node(jobId = 'bash-1'): JobNoticeRowProps['node'] {
  return {
    key: '10:job-noticem7',
    kind: 'job-notice',
    id: 'm7',
    target: 'chat',
    anchorSeq: 7,
    location: { kind: 'unresolved' },
    visibility: 'visible',
    data: { seq: 7, time: 700, jobId } satisfies JobNoticeChatData,
  }
}

/** Mount one notice row over a session mirror holding `jobs`. */
function mount(jobs: readonly JobView[] | undefined, jobId = 'bash-1') {
  let state = listState(jobs)
  const revealJob = vi.fn()
  const props = {
    node: node(jobId),
    sessionId: SESSION,
    useSessions: sourceHook(() => state),
    useSession: () => undefined,
    useProjection: () => undefined,
    useWorkspaces: () => undefined,
    useContextMenu: () => ({ getTriggerProps: () => ({}) }),
    useTurnData: () => undefined,
    revealJob,
    t,
  } as unknown as JobNoticeRowProps
  const view = render(<JobNoticeRow {...props} />)
  return {
    view,
    revealJob,
    setJobs(next: readonly JobView[]) {
      state = listState(next)
      view.rerender(<JobNoticeRow {...props} />)
    },
  }
}

const settled = (over: Partial<JobView> = {}): JobView =>
  job({ status: 'completed', exitCode: 0, finishedAt: START + 3_000, ...over })

describe('JobNoticeRow', () => {
  it('titles the notice by the outcome, with the duration on the right and the command beneath', () => {
    const { view } = mount([settled()])
    const row = view.getByText('后台任务完成 · bash-1').closest<HTMLElement>('[data-job-notice]')!
    expect(row.textContent).toContain('pnpm run build')
    expect(factsOf(row)).toBe('3秒')
    expect(row.textContent).not.toContain('这条通知触发了本轮回复')
    expect(row.textContent).not.toContain('background job bash-1 finished')
  })

  it('names a non-zero exit, a stop, and a failure on the right and in the title', () => {
    const first = mount([
      settled({ exitCode: 2 }),
      settled({ id: 'bash-2' as JobView['id'], status: 'killed' }),
      settled({ id: 'bash-3' as JobView['id'], status: 'failed' }),
    ])
    expect(factsOf(first.view.container)).toBe('退出码 2 3秒')
    first.view.unmount()

    const stopped = mount([settled({ status: 'killed' })])
    expect(stopped.view.getByText('后台任务已停止 · bash-1')).toBeDefined()
    expect(factsOf(stopped.view.container)).toBe('已停止 3秒')
    stopped.view.unmount()

    const failed = mount([settled({ status: 'failed' })])
    expect(failed.view.getByText('后台任务已失败 · bash-1')).toBeDefined()
    expect(factsOf(failed.view.container)).toBe('已失败 3秒')
  })

  it('states no outcome while the mirror still shows the job live', () => {
    const { view } = mount([job()])
    expect(view.getByText('后台任务已结束 · bash-1')).toBeDefined()
    expect(factsOf(view.container)).toBeNull()
  })

  it('reads a settle without a finish time as zero duration', () => {
    const { view } = mount([job({ status: 'killed' })])
    expect(factsOf(view.container)).toBe('已停止 0秒')
  })

  it('shows the first line of a multi-line command and expands to the whole command', () => {
    const { view } = mount([settled({ label: 'cd client\npnpm run build\necho done' })])
    const code = view.container.querySelector('code')!
    expect(code.textContent).toBe('cd client')
    expect(code.getAttribute('data-expanded')).toBeNull()

    fireEvent.click(view.getByRole('button', { name: '展开命令' }))
    expect(view.container.querySelector('code')?.textContent).toBe('cd client\npnpm run build\necho done')
    expect(view.container.querySelector('code')?.getAttribute('data-expanded')).toBe('true')
    fireEvent.click(view.getByRole('button', { name: '收起命令' }))
    expect(view.container.querySelector('code')?.textContent).toBe('cd client')
  })

  it('offers no expansion for a single-line command', () => {
    const { view } = mount([settled()])
    expect(view.queryByRole('button', { name: '展开命令' })).toBeNull()
  })

  it('copies the raw command, every line of it, and confirms for a moment', async () => {
    const writeText = vi.fn(async () => { await Promise.resolve() })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const { view } = mount([settled({ label: 'cd client\npnpm run build' })])

    fireEvent.click(view.getByRole('button', { name: '复制命令' }))
    expect(writeText).toHaveBeenCalledWith('cd client\npnpm run build')
    await act(async () => {})
    expect(view.getByRole('button', { name: '命令已复制' })).toBeDefined()
  })

  it('reveals the job on 查看输出', () => {
    const { view, revealJob } = mount([settled()])
    fireEvent.click(view.getByRole('button', { name: '查看输出' }))
    expect(revealJob).toHaveBeenCalledWith('bash-1')
  })

  it('says the task ended with the service restart, and offers nothing, once the mirror drops the job', () => {
    const bench = mount([settled()])
    bench.setJobs([])
    const row = bench.view.container.querySelector<HTMLElement>('[data-job-notice]')!
    expect(row.textContent).toContain('后台任务已结束 · bash-1')
    expect(row.textContent).toContain('任务已随服务重启结束。')
    expect(within(row).queryByRole('button')).toBeNull()
    expect(bench.revealJob).not.toHaveBeenCalled()
  })

  it('reads the same restart note when the session mirror holds no jobs at all', () => {
    const { view } = mount(undefined)
    expect(view.getByText('任务已随服务重启结束。')).toBeDefined()
  })
})
