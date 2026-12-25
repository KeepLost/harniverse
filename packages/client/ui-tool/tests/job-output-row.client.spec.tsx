// @vitest-environment jsdom
// The job_output toolview: the collapsed title names the read or the
// extraction and the job id off the result meta; the expanded read shows the
// job's command from the mirror, the read delta as a terminal, and the status
// line; the expanded extraction shows the file path with a copy-path control
// plus lines and bytes; and any meta mismatch, like a call still running,
// lands on the generic card.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import type {
  JobView, RunningToolCall, SessionId, SessionListState, ToolResultNode,
} from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import { zh as zhTool } from '../src/client/locales.ts'
import { JobOutputRow } from '../src/client/tool/toolviews/job-output-row.tsx'

type RowProps = Parameters<typeof JobOutputRow>[0]

const SID = 's1' as SessionId
const START = 1_700_000_000_000
const ESC = '\u001b'
const t: RowProps['t'] = makeTranslate(zh, commonZh)
const tTool: RowProps['tTool'] = makeTranslate(zhTool)

afterEach(cleanup)

const ARGS = '{"job_id":"bash-3"}'

const META_READ = { kind: 'read', jobId: 'bash-3', text: 'step 1\nstep 2\n', status: 'running' }
const META_EXTRACT = {
  kind: 'extract', jobId: 'bash-3', path: '/ws/out/job-bash-3.log', bytes: 2048, lines: 42, status: 'completed', detail: 'exit code: 0',
}

function result(meta: unknown, over: Partial<ToolResultNode> = {}): ToolResultNode {
  return {
    kind: 'tool-result', seq: 10, time: START + 2_000, callId: 'c1',
    call: { name: 'job_output', argsRaw: ARGS }, callTime: START,
    content: [{ type: 'text', text: 'step 1\n[status: running]' }], isError: false, meta,
    callView: { card: 'generic', title: 'job_output', kind: 'read' }, resultView: { card: 'generic' }, subCalls: [], ...over,
  }
}

const running = (): RunningToolCall => ({
  callId: 'c1', name: 'job_output', argsRaw: ARGS, turn: 1, step: 1, time: START,
  callView: { card: 'generic', title: 'job_output', kind: 'read' }, subCalls: [],
})

function job(over: Partial<JobView> = {}): JobView {
  return { id: 'bash-3' as JobView['id'], kind: 'bash', label: 'pnpm run build', status: 'running', startedAt: START, ...over }
}

function props(
  block: RunningToolCall | ToolResultNode,
  over: { jobs?: JobView[]; maskText?: RowProps['maskText']; mirror?: boolean } = {},
): RowProps {
  const state: SessionListState = {
    ids: [SID], byId: {}, current: SID, phase: 'ready', subagentsByParent: {},
    // The Host sends no baseline for a session without jobs: no key for it then.
    jobsBySession: over.mirror === false ? {} : { [SID]: over.jobs ?? [] },
    currentAddress: undefined, selectionSeq: 0,
  }
  return {
    callId: 'c1', toolName: 'job_output', block, openFile: vi.fn(),
    loadModelImage: async () => 'data:image/png;base64,AA==', tTool,
    sessionId: SID, useSessions: bindSnapshotSelector(createSnapshotStore(state)), t,
    ...over.maskText === undefined ? {} : { maskText: over.maskText },
  } as unknown as RowProps
}

const rowOf = (container: HTMLElement): HTMLElement => container.querySelector('[data-sample="job-output"]')!
const expand = (container: HTMLElement): void => { fireEvent.click(rowOf(container).querySelector('[data-expandable]')!) }

describe('JobOutputRow collapsed title', () => {
  it('names the read and the job id off the meta', () => {
    const view = render(<JobOutputRow {...props(result(META_READ))} />)
    expect(within(rowOf(view.container)).getByText('读取后台任务输出 · bash-3')).toBeTruthy()
    expect(view.container.querySelector('[data-terminal]')).toBeNull()
  })

  it('names the extraction and the job id off the meta', () => {
    const view = render(<JobOutputRow {...props(result(META_EXTRACT))} />)
    expect(within(rowOf(view.container)).getByText('已提取后台任务输出 · bash-3')).toBeTruthy()
  })

  it('leads with the error dot and the failed state once the call errored', () => {
    const view = render(<JobOutputRow {...props(result(META_READ, { isError: true, error: { name: 'E', code: 'boom' } }))} />)
    expect(rowOf(view.container).getAttribute('data-state')).toBe('error')
    expect(rowOf(view.container).querySelector('[data-state="error"]')).not.toBeNull()
    expect(within(rowOf(view.container)).getByText('失败')).toBeTruthy()
  })
})

describe('JobOutputRow read', () => {
  it('shows the job command from the mirror, the delta as a terminal, and the status line', () => {
    const view = render(<JobOutputRow {...props(result(META_READ), { jobs: [job({ cwd: '/ws/app' })] })} />)
    expand(view.container)
    const card = view.container.querySelector<HTMLElement>('[data-terminal]')!
    expect(card.getAttribute('data-running')).toBeNull()
    expect(within(card).getByText('pnpm run build')).toBeTruthy()
    expect(within(card).getByText('app')).toBeTruthy()
    expect(view.container.querySelector('[class*="_output_"]')!.textContent).toBe('step 1step 2')
    expect(card.lastElementChild?.textContent).toBe('[status: running]')
    expect(view.getByRole('button', { name: '复制命令' })).toBeTruthy()
    expect(view.getByRole('button', { name: '复制' })).toBeTruthy()
  })

  it('carries the producer detail on the status line', () => {
    const view = render(<JobOutputRow {...props(result({ ...META_READ, status: 'completed', detail: 'exit code: 0' }))} />)
    expand(view.container)
    expect(view.container.querySelector('[data-terminal]')!.lastElementChild?.textContent).toBe('[status: completed, exit code: 0]')
  })

  it('colors the delta and draws it through the mask', () => {
    const token = 'sk-secret-value'
    const view = render(<JobOutputRow {...props(result({ ...META_READ, text: `${ESC}[31mtoken=${token}${ESC}[39m\n` }), {
      maskText: text => text.replace(token, 'sk-***'),
    })} />)
    expand(view.container)
    const colored = view.container.querySelector('[class*="_output_"] span[style]')
    expect(colored?.textContent).toBe('token=sk-***')
    expect(colored?.getAttribute('style')).toContain('--dsw-alias-state-error-primary')
    expect(view.container.textContent).not.toContain(token)
  })

  it('draws a bare prompt once the mirror no longer holds the job', () => {
    const view = render(<JobOutputRow {...props(result(META_READ))} />)
    expand(view.container)
    expect(view.container.querySelector('[data-terminal]')!.textContent).toContain('$')
    expect(view.container.textContent).not.toContain('pnpm run build')
  })

  it('draws the same bare prompt for a session whose mirror carries no job list', () => {    const view = render(<JobOutputRow {...props(result(META_READ), { mirror: false })} />)
    expand(view.container)
    expect(view.container.querySelector('[data-terminal]')!.textContent).toContain('$')
  })

  it('copies the job command as written', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const view = render(<JobOutputRow {...props(result(META_READ), { jobs: [job()] })} />)
    expand(view.container)
    fireEvent.click(view.getByRole('button', { name: '复制命令' }))
    expect(writeText).toHaveBeenCalledWith('pnpm run build')
  })
})

describe('JobOutputRow extraction', () => {
  it('shows the file path with a copy-path control, the line and byte counts, and the status line', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const view = render(<JobOutputRow {...props(result(META_EXTRACT))} />)
    expand(view.container)
    expect(view.container.querySelector('[data-terminal]')).toBeNull()
    expect(within(rowOf(view.container)).getByText('/ws/out/job-bash-3.log')).toBeTruthy()
    expect(within(rowOf(view.container)).getByText('42 行 · 2048 字节')).toBeTruthy()
    expect(rowOf(view.container).textContent).toContain('[status: completed, exit code: 0]')
    // No document opener composed in: the receipt offers no Open control.
    expect(view.queryByRole('button', { name: '打开' })).toBeNull()

    fireEvent.click(view.getByRole('button', { name: '复制路径' }))
    expect(writeText).toHaveBeenCalledWith('/ws/out/job-bash-3.log')
    await screen.findByRole('button', { name: '路径已复制' })
  })

  it('opens the extracted file as a workbench document of its session', () => {
    const openDocument = vi.fn().mockReturnValue(true)
    const openFile = vi.fn()
    const view = render(<JobOutputRow {...props(result(META_EXTRACT))} openDocument={openDocument} openFile={openFile} />)
    expand(view.container)
    fireEvent.click(view.getByRole('button', { name: '打开' }))
    expect(openDocument).toHaveBeenCalledTimes(1)
    const [sessionId, path, fallback] = openDocument.mock.calls[0]! as [string, string, () => void]
    expect(sessionId).toBe(SID)
    expect(path).toBe('/ws/out/job-bash-3.log')
    expect(openFile).not.toHaveBeenCalled()
    // The workbench runs the fallback itself when it cannot show the file.
    fallback()
    expect(openFile).toHaveBeenCalledWith('/ws/out/job-bash-3.log')
  })

  it('leaves the extracted file to the Host opener when no workbench takes the request', () => {
    const openFile = vi.fn()
    const view = render(<JobOutputRow {...props(result(META_EXTRACT))} openDocument={vi.fn().mockReturnValue(false)} openFile={openFile} />)
    expand(view.container)
    fireEvent.click(view.getByRole('button', { name: '打开' }))
    expect(openFile).toHaveBeenCalledTimes(1)
    expect(openFile).toHaveBeenCalledWith('/ws/out/job-bash-3.log')
  })

  it('draws the path through the mask and still copies it as written', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const view = render(<JobOutputRow {...props(result(META_EXTRACT), { maskText: text => text.replace('job-bash-3', 'job-***') })} />)
    expand(view.container)
    expect(within(rowOf(view.container)).getByText('/ws/out/job-***.log')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: '复制路径' }))
    expect(writeText).toHaveBeenCalledWith('/ws/out/job-bash-3.log')
  })
})

describe('JobOutputRow generic fallback', () => {
  it('lands a call still running on the generic card', () => {
    const view = render(<JobOutputRow {...props(running())} />)
    expect(rowOf(view.container)).toBeNull()
    expect(view.container.querySelector('[data-tool="job_output"][data-state="running"]')).not.toBeNull()
    expect(view.getByText('Tool call')).toBeTruthy()
  })

  it('offers the Inspect pill over an expanded body when the render site passes one', () => {
    const inspect = vi.fn()
    const view = render(<JobOutputRow {...props(result(META_EXTRACT))} inspect={inspect} />)
    expand(view.container)
    fireEvent.click(view.getByRole('button', { name: 'Inspect' }))
    expect(inspect).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['an absent meta', undefined],
    ['a non-object meta', 'bash-3'],
    ['an unknown kind', { kind: 'tail', jobId: 'bash-3', text: 'x', status: 'running' }],
    ['a blank job id', { kind: 'read', jobId: '', text: 'x', status: 'running' }],
    ['a missing status', { kind: 'read', jobId: 'bash-3', text: 'x' }],
    ['a non-string detail', { kind: 'read', jobId: 'bash-3', text: 'x', status: 'running', detail: 3 }],
    ['a non-string delta', { kind: 'read', jobId: 'bash-3', text: 7, status: 'running' }],
    ['an extraction without its path', { kind: 'extract', jobId: 'bash-3', bytes: 1, lines: 1, status: 'completed' }],
    ['an extraction with a fractional count', { kind: 'extract', jobId: 'bash-3', path: '/p', bytes: 1.5, lines: 1, status: 'completed' }],
  ])('lands %s on the generic card', (_case, meta) => {
    const view = render(<JobOutputRow {...props(result(meta))} />)
    expect(rowOf(view.container)).toBeNull()
    expect(view.container.querySelector('[data-tool="job_output"][data-variant="others"]')).not.toBeNull()
  })
})
