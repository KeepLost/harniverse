// @vitest-environment jsdom
// The command-first bash row: the collapsed chrome (command over description,
// the right-hand status area), the elapsed timer, the two-press stop through
// the connection api, the 500 ms live follow of the job's output ring with its
// `最近` hint, the background continuation of a settled call whose result
// names a job, and the two complete-output footers.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import type {
  JobView, RunningToolCall, SessionId, SessionListState, ToolResultNode,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-api-remotes/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import type { ToolWireApi } from '../src/client/contract/slots.ts'
import { zh as zhTool } from '../src/client/locales.ts'
import { BashRow } from '../src/client/tool/toolviews/bash-sample.tsx'

type BashRowProps = Parameters<typeof BashRow>[0]

const SID = 's1' as SessionId
const START = 1_700_000_000_000
const ESC = '\u001b'
const t: BashRowProps['t'] = makeTranslate(zh, commonZh)
const tTool: BashRowProps['tTool'] = makeTranslate(zhTool)

// The elapsed timer reads the clock, so every assertion pins it.
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const ARGS = '{"command":"ls -la","description":"List files"}'

const callTerminal = (over?: Partial<Extract<ToolCallView, { card: 'terminal' }>>): ToolCallView => ({
  card: 'terminal', title: 'ls -la', description: 'List files', ...over,
})

const resultTerminal = (over?: Partial<Extract<ToolResultView, { card: 'terminal' }>>): ToolResultView => ({
  card: 'terminal', output: 'a.ts\n', exitCode: 0, ...over,
})

const running = (over?: Partial<RunningToolCall>): RunningToolCall => ({
  callId: 'c1', name: 'bash', argsRaw: ARGS, turn: 1, step: 1, time: START, callView: callTerminal(), subCalls: [], ...over,
})

const settled = (over?: Partial<ToolResultNode>): ToolResultNode => ({
  kind: 'tool-result', seq: 10, time: START + 4_000, callId: 'c1',
  call: { name: 'bash', argsRaw: ARGS }, callTime: START,
  content: [{ type: 'text', text: 'a.ts\n' }], isError: false,
  callView: callTerminal(), resultView: resultTerminal(), subCalls: [], ...over,
})

/** A running bash job started at `START`, without the foreground pair, overridable field by field. */
function record(over: Partial<JobView> = {}): JobView {
  return {
    id: 'bash-1' as JobView['id'], kind: 'bash', label: 'ls -la', status: 'running', startedAt: START, ...over,
  }
}

/** The foreground job of call `c1`, overridable field by field. */
function job(over: Partial<JobView> = {}): JobView {
  return record({ foreground: true, toolCall: { callId: 'c1' }, ...over })
}

function list(jobs: readonly JobView[]): SessionListState {
  return {
    ids: [SID],
    byId: { [SID]: { id: SID, displayTitle: 'r', running: false, blank: false, updatedAt: 0 } },
    current: SID, phase: 'ready', subagentsByParent: {}, jobsBySession: { [SID]: jobs },
    currentAddress: undefined, selectionSeq: 0,
  }
}

/** A wire face recording every call; follow answers one scripted window per call, kill and reads answer `outcome`. */
interface WireScript {
  windows?: readonly string[]
  follow?: () => Promise<unknown>
  kill?: () => Promise<unknown>
  artifact?: () => Promise<unknown>
  output?: () => Promise<unknown>
}

function wire(script: WireScript = {}): { api: ToolWireApi; calls: Record<'follow' | 'kill' | 'artifact' | 'output', unknown[]> } {
  const calls = { follow: [] as unknown[], kill: [] as unknown[], artifact: [] as unknown[], output: [] as unknown[] }
  let served = 0
  let offset = 0
  const api = {
    jobs: {
      follow: (payload: unknown): Promise<unknown> => {
        calls.follow.push(payload)
        if (script.follow !== undefined) return script.follow()
        const windows = script.windows ?? []
        const text = served < windows.length ? windows[served] ?? '' : ''
        served += 1
        offset += text.length
        return Promise.resolve({
          rpcId: 'r', result: { ok: true, value: { text, nextOffsetBytes: offset, truncated: false, totalBytes: offset, status: 'running' } },
        })
      },
      kill: (payload: unknown): Promise<unknown> => {
        calls.kill.push(payload)
        return script.kill === undefined
          ? Promise.resolve({ rpcId: 'r', result: { ok: true, value: { result: 'requested' } } })
          : script.kill()
      },
      readOutput: (payload: unknown): Promise<unknown> => {
        calls.output.push(payload)
        // The stream spans two pages: 15 of 40 bytes, then the rest.
        const first = calls.output.length === 1
        return script.output === undefined
          ? Promise.resolve({
            rpcId: 'r',
            result: { ok: true, value: { text: first ? 'complete stream\n' : 'rest\n', nextOffsetBytes: first ? 15 : 40, totalBytes: 40 } },
          })
          : script.output()
      },
    },
    artifacts: {
      read: (payload: unknown): Promise<unknown> => {
        calls.artifact.push(payload)
        return script.artifact === undefined
          ? Promise.resolve({ rpcId: 'r', result: { ok: true, value: { text: 'complete result\n' } } })
          : script.artifact()
      },
    },
  } as unknown as ToolWireApi
  return { api, calls }
}

function props(
  block: RunningToolCall | ToolResultNode,
  over: { jobs?: readonly JobView[]; api?: ToolWireApi; maskText?: BashRowProps['maskText'] } = {},
): BashRowProps {
  return {
    callId: 'c1', toolName: 'bash', block, openFile: vi.fn(),
    loadModelImage: async () => 'data:image/png;base64,AA==', tTool,
    sessionId: SID, useSessions: bindSnapshotSelector(createSnapshotStore(list(over.jobs ?? []))), t,
    ...over.api === undefined ? {} : { api: over.api },
    ...over.maskText === undefined ? {} : { maskText: over.maskText },
  } as unknown as BashRowProps
}

const rowOf = (container: HTMLElement): HTMLElement => container.querySelector('[data-sample="bash"]')!
const statusArea = (container: HTMLElement): HTMLElement => rowOf(container).querySelector('[class*="_statusArea_"]')!
const expandRow = (container: HTMLElement): void => { fireEvent.click(rowOf(container)) }

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe('BashRow collapsed chrome', () => {
  it('leads with the command and keeps the tool title and description on one muted line', () => {
    const view = render(<BashRow {...props(settled())} />)
    const row = rowOf(view.container)
    expect(within(row).getByText('ls -la').getAttribute('class')).toContain('_command_')
    const muted = row.querySelector('[class*="_line_"]')!
    expect([...muted.children].map(child => child.textContent)).toEqual(['Bash', '', 'List files'])
    expect(view.queryByText('a.ts')).toBeNull()
  })

  it('shows two command lines and counts the rest', () => {
    const four = settled({ callView: callTerminal({ title: 'echo one\necho two\necho three\necho four' }) })
    const view = render(<BashRow {...props(four)} />)
    const command = rowOf(view.container).querySelector('[class*="_command_"]')!
    expect(command.textContent).toBe('echo one\necho two +2 行')
    cleanup()
    const two = render(<BashRow {...props(settled({ callView: callTerminal({ title: 'echo one\necho two' }) }))} />)
    expect(two.queryByText(/\+\d+ 行/u)).toBeNull()
  })

  it('leads a non-terminal error row with the args command over the failure line', () => {
    const failed = settled({
      callView: { card: 'generic', title: 'boom' }, resultView: { card: 'generic' }, isError: true,
      content: [{ type: 'text', text: 'Error: command aborted' }],
      call: { name: 'bash', argsRaw: '{"command":"boom","description":"Break"}' },
    })
    const view = render(<BashRow {...props(failed)} />)
    const row = rowOf(view.container)
    expect(within(row).getByText('boom')).toBeTruthy()
    expect(row.textContent).toContain('Error: command aborted')
    expect(row.getAttribute('data-state')).toBe('error')
  })

  it('falls back to the summary when the args name no command', () => {
    const failed = settled({
      callView: null, resultView: null, isError: true,
      content: [{ type: 'text', text: 'Error: command aborted' }],
      call: { name: 'bash', argsRaw: '{"command":42}' },
    })
    const view = render(<BashRow {...props(failed)} />)
    // The args summary is the raw arguments line; the failure stays on the muted line.
    expect(rowOf(view.container).textContent).toContain('{"command":42}')
    expect(rowOf(view.container).textContent).toContain('Error: command aborted')
    // Mid-stream arguments that are not JSON name no command either.
    view.rerender(<BashRow {...props({ ...failed, call: { name: 'bash', argsRaw: '{"comm' } })} />)
    expect(rowOf(view.container).textContent).toContain('{"comm')
    // Arguments that parse to something other than an object name none.
    view.rerender(<BashRow {...props({ ...failed, call: { name: 'bash', argsRaw: '"just-a-string"' } })} />)
    expect(rowOf(view.container).textContent).toContain('"just-a-string"')
    // No call head at all leaves the call id as the summary.
    view.rerender(<BashRow {...props({ ...failed, call: null })} />)
    expect(rowOf(view.container).textContent).toContain('c1')
  })

  it('expands from Enter and Space on the row, and ignores other keys', () => {
    const view = render(<BashRow {...props(settled())} />)
    const row = rowOf(view.container)
    fireEvent.keyDown(row, { key: 'Tab' })
    expect(row.getAttribute('aria-expanded')).toBe('false')
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(row.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(row, { key: ' ' })
    expect(row.getAttribute('aria-expanded')).toBe('false')
    // A row with nothing to expand ignores the keys outright.
    view.rerender(<BashRow {...props(settled({ callView: { card: 'generic', title: 'ls -la' }, resultView: { card: 'generic' } }))} />)
    const passive = rowOf(view.container)
    expect(passive.getAttribute('role')).toBeNull()
    fireEvent.keyDown(passive, { key: 'Enter' })
    expect(passive.hasAttribute('aria-expanded')).toBe(false)
  })
})

describe('BashRow status area', () => {
  it('marks a clean exit green with its duration', () => {
    const view = render(<BashRow {...props(settled())} />)
    const area = statusArea(view.container)
    expect(rowOf(view.container).getAttribute('data-state')).toBe('ok')
    expect(area.querySelector('[data-state="done"]')).not.toBeNull()
    expect(area.textContent).toBe('4秒')
    expect(within(area).getByText('4秒').getAttribute('title')).toBe('耗时 4秒')
  })

  it('names a failing exit and a terminating signal in red', () => {
    const exit = render(<BashRow {...props(settled({ resultView: resultTerminal({ exitCode: 2 }) }))} />)
    expect(rowOf(exit.container).getAttribute('data-state')).toBe('error')
    expect(within(statusArea(exit.container)).getByText('退出码 2')).toBeTruthy()
    cleanup()
    const signal = render(<BashRow {...props(settled({ resultView: { card: 'terminal', output: 'a.ts\n', signal: 'SIGKILL' } }))} />)
    expect(within(statusArea(signal.container)).getByText('信号 SIGKILL')).toBeTruthy()
  })

  it('marks a human stop amber, and keeps the stop out of the card exit status', () => {
    const view = render(<BashRow {...props(settled({ meta: { stopped: true }, resultView: resultTerminal({ output: 'partial\n[stopped by the user]' }) }))} />)
    expect(rowOf(view.container).getAttribute('data-state')).toBe('stopped')
    expect(within(statusArea(view.container)).getByText('已停止')).toBeTruthy()
    expandRow(view.container)
    const card = view.container.querySelector('[data-terminal]')!
    expect(card.textContent).not.toContain('退出码')
    expect(card.textContent).toContain('[stopped by the user]')
    expect(view.getByRole('button', { name: '复制命令' })).toBeTruthy()
  })

  it('draws no duration once the window dropped the call time', () => {
    const view = render(<BashRow {...props(settled({ callTime: null }))} />)
    expect(statusArea(view.container).textContent).toBe('')
  })

  it('runs no clock for a settled row', () => {
    const interval = vi.spyOn(globalThis, 'setInterval')
    render(<BashRow {...props(settled())} />)
    expect(interval).not.toHaveBeenCalled()
  })
})

describe('BashRow running command', () => {
  it('shows an elapsed timer that ticks while the command runs and freezes on settle', async () => {
    vi.setSystemTime(START + 3_000)
    const view = render(<BashRow {...props(running())} />)
    expect(rowOf(view.container).getAttribute('data-state')).toBe('running')
    expect(statusArea(view.container).textContent).toBe('3秒')
    expect(within(statusArea(view.container)).getByText('3秒').getAttribute('title')).toBe('已运行 3秒')
    vi.setSystemTime(START + 4_000)
    // Advancing the clock a second also moves it a second.
    await advance(1_000)
    expect(statusArea(view.container).textContent).toBe('5秒')

    view.rerender(<BashRow {...props(settled())} />)
    expect(statusArea(view.container).textContent).toBe('4秒')
    vi.setSystemTime(START + 9_000)
    await advance(5_000)
    expect(statusArea(view.container).textContent).toBe('4秒')
  })

  it('offers no stop and polls nothing while the mirror holds no job for the call', async () => {
    const { api, calls } = wire({ windows: ['tick\n'] })
    const view = render(<BashRow {...props(running(), { api })} />)
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull()
    await advance(2_000)
    expect(calls.follow).toEqual([])
    expect(view.queryByText(/^最近: /u)).toBeNull()
  })

  it('follows the job ring every 500 ms from the last offset and names the latest line', async () => {
    const { api, calls } = wire({ windows: ['tick 1\n', `${ESC}[32m100%${ESC}[0m\rtick 2\n`, ''] })
    const view = render(<BashRow {...props(running(), { api, jobs: [job()] })} />)
    await flush()
    expect(calls.follow).toEqual([{ sessionId: SID, jobId: 'bash-1', offsetBytes: 0 }])
    expect(within(rowOf(view.container)).getByText('最近: tick 1')).toBeTruthy()

    await advance(500)
    expect(calls.follow[1]).toEqual({ sessionId: SID, jobId: 'bash-1', offsetBytes: 7 })
    expect(within(rowOf(view.container)).getByText('最近: tick 2')).toBeTruthy()

    // The expanded card is the terminal over the live output.
    expandRow(view.container)
    const card = view.container.querySelector('[data-terminal]')!
    expect(card.getAttribute('data-running')).toBe('')
    expect(card.textContent).toContain('tick 1')
    expect(card.textContent).toContain('tick 2')
    expect(view.getByRole('button', { name: '复制' })).toBeTruthy()

    // The call settles: polling stops with one last read of the ring.
    view.rerender(<BashRow {...props(settled(), { api, jobs: [job({ status: 'completed', finishedAt: START + 4_000 })] })} />)
    await flush()
    const settledCalls = calls.follow.length
    await advance(2_000)
    expect(calls.follow).toHaveLength(settledCalls)
    // The result view owns a settled foreground card's output.
    expect(view.container.querySelector('[data-terminal]')!.textContent).toContain('a.ts')
  })

  it('stops polling once the row unmounts', async () => {
    const { api, calls } = wire({ windows: ['tick\n'] })
    const view = render(<BashRow {...props(running(), { api, jobs: [job()] })} />)
    await flush()
    view.unmount()
    await advance(2_000)
    expect(calls.follow).toHaveLength(1)
  })

  it('starts the ring over for another job, dropping the previous job output', async () => {
    const { api, calls } = wire({ windows: ['one\n', 'two\n'] })
    const view = render(<BashRow {...props(running(), { api, jobs: [job()] })} />)
    await flush()
    expect(within(rowOf(view.container)).getByText('最近: one')).toBeTruthy()
    view.rerender(<BashRow {...props(running(), { api, jobs: [job({ id: 'bash-2' as JobView['id'] })] })} />)
    await flush()
    expect(calls.follow[1]).toEqual({ sessionId: SID, jobId: 'bash-2', offsetBytes: 0 })
    expect(within(rowOf(view.container)).getByText('最近: two')).toBeTruthy()
    expect(within(rowOf(view.container)).queryByText('最近: one')).toBeNull()
  })

  it('drops its last read error once the job left the mirror', async () => {
    const { api } = wire({
      follow: () => Promise.resolve({ rpcId: 'r', result: { ok: false, error: { code: 'internal', message: 'ring is away', details: {} } } }),
      windows: [],
    })
    const view = render(<BashRow {...props(running(), { api, jobs: [job()] })} />)
    await flush()
    expect(view.container.querySelector('[role="alert"]')).not.toBeNull()
    view.rerender(<BashRow {...props(running(), { api, jobs: [] })} />)
    expect(view.container.querySelector('[role="alert"]')).toBeNull()
  })

  it('draws the followed output and the latest line through the mask', async () => {
    const token = 'sk-secret-value'
    const { api } = wire({ windows: [`token=${token}\n`] })
    const mask = (text: string): string => text.replace(token, 'sk-***')
    const view = render(<BashRow {...props(running(), { api, jobs: [job()], maskText: mask })} />)
    await flush()
    expect(within(rowOf(view.container)).getByText('最近: token=sk-***')).toBeTruthy()
    expandRow(view.container)
    expect(view.container.textContent).not.toContain(token)
  })

  it('shows a refused follow inline and keeps following', async () => {
    let refused = true
    const { api } = wire({
      follow: () => Promise.resolve(refused
        ? { rpcId: 'r', result: { ok: false, error: { code: 'internal', message: 'ring is away', details: {} } } }
        : { rpcId: 'r', result: { ok: true, value: { text: 'back\n', nextOffsetBytes: 5, truncated: false, totalBytes: 5, status: 'running' } } }),
      windows: [],
    })
    const view = render(<BashRow {...props(running(), { api, jobs: [job()] })} />)
    await flush()
    expect(within(rowOf(view.container).parentElement!).getByRole('alert').textContent).toBe('输出读取失败：ring is away')
    refused = false
    await advance(500)
    expect(within(rowOf(view.container).parentElement!).queryByRole('alert')).toBeNull()
    expect(within(rowOf(view.container)).getByText('最近: back')).toBeTruthy()
  })

  it('shows a transport failure of the follow through its string form', async () => {
    const { api } = wire({
      // oxlint-disable-next-line prefer-promise-reject-errors -- the string rejection is the case under test
      follow: () => Promise.reject('carrier dropped'),
      windows: [],
    })
    const view = render(<BashRow {...props(running(), { api, jobs: [job()] })} />)
    await flush()
    expect(within(rowOf(view.container).parentElement!).getByRole('alert').textContent).toBe('输出读取失败：carrier dropped')
  })

  it('shows a transport failure of the follow through the error\'s message', async () => {
    const { api } = wire({ follow: () => Promise.reject(new Error('socket closed')), windows: [] })
    const view = render(<BashRow {...props(running(), { api, jobs: [job()] })} />)
    await flush()
    expect(within(rowOf(view.container).parentElement!).getByRole('alert').textContent).toBe('输出读取失败：socket closed')
  })

  it('drops a follow settlement that lands after the row unmounted', async () => {
    const deferred = Promise.withResolvers<unknown>()
    const { api } = wire({ follow: () => deferred.promise, windows: [] })
    const view = render(<BashRow {...props(running(), { api, jobs: [job()] })} />)
    view.unmount()
    deferred.resolve({ rpcId: 'r', result: { ok: true, value: { text: 'late\n', nextOffsetBytes: 5, truncated: false, totalBytes: 5, status: 'running' } } })
    await flush()
    expect(document.querySelector('[data-sample="bash"]')).toBeNull()
  })

  it('drops a follow rejection that lands after the row unmounted', async () => {
    const deferred = Promise.withResolvers<unknown>()
    const { api } = wire({ follow: () => deferred.promise, windows: [] })
    const view = render(<BashRow {...props(running(), { api, jobs: [job()] })} />)
    view.unmount()
    deferred.reject(new Error('late failure'))
    await flush()
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })
})

describe('BashRow two-press stop', () => {
  /** A running row whose mirror holds its live job; `control` is the stop control, whatever word it shows. */
  function armed(kill?: WireScript['kill']) {
    const { api, calls } = wire({ windows: ['tick\n'], ...kill === undefined ? {} : { kill } })
    const view = render(<BashRow {...props(running(), { api, jobs: [job()] })} />)
    const control = (): HTMLElement => within(statusArea(view.container)).getByRole('button')
    const word = (): string | null => control().textContent
    return { view, calls, control, word }
  }

  it('arms on the first press and kills the job on the second, without toggling the row', async () => {
    const { view, calls, control, word } = armed()
    fireEvent.click(control())
    expect(calls.kill).toEqual([])
    expect(word()).toBe('确认停止')
    // The control sits inside the expand toggle; its press never expands the row.
    expect(rowOf(view.container).getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(control())
    expect(calls.kill).toEqual([{ sessionId: SID, jobId: 'bash-1' }])
    expect(rowOf(view.container).getAttribute('aria-expanded')).toBe('false')
    await flush()
    expect(word()).toBe('停止')

    // Its activation keys stay its own too: Enter and Space never reach the row's toggle.
    fireEvent.keyDown(control(), { key: 'Enter' })
    fireEvent.keyDown(control(), { key: ' ' })
    fireEvent.keyDown(control(), { key: 'Tab' })
    expect(rowOf(view.container).getAttribute('aria-expanded')).toBe('false')
    expect(calls.kill).toHaveLength(1)
  })

  it('reverts the confirm posture on its own timeout without killing', async () => {
    const { calls, control, word } = armed()
    fireEvent.click(control())
    expect(word()).toBe('确认停止')
    await advance(2_500)
    expect(word()).toBe('停止')
    expect(calls.kill).toEqual([])
  })

  it('shows a refused kill as an inline alert', async () => {
    const { view, calls, control } = armed(() => Promise.resolve({
      rpcId: 'r', result: { ok: false, error: { code: 'internal', message: 'registry is absent', details: {} } },
    }))
    fireEvent.click(control())
    await act(async () => { fireEvent.click(control()) })
    expect(within(rowOf(view.container)).getByRole('alert').textContent).toBe('停止失败：registry is absent')
    expect(calls.kill).toHaveLength(1)
  })

  it('shows a transport failure of the kill through its string form', async () => {
    const { view, control } = armed(
      // oxlint-disable-next-line prefer-promise-reject-errors -- the string rejection is the case under test
      () => Promise.reject('carrier gone'),
    )
    fireEvent.click(control())
    await act(async () => { fireEvent.click(control()) })
    expect(within(rowOf(view.container)).getByRole('alert').textContent).toBe('停止失败：carrier gone')
  })

  it('shows a transport failure of the kill through the error\'s message', async () => {
    const { view, control } = armed(() => Promise.reject(new Error('registry is sealed')))
    fireEvent.click(control())
    await act(async () => { fireEvent.click(control()) })
    expect(within(rowOf(view.container)).getByRole('alert').textContent).toBe('停止失败：registry is sealed')
  })

  it('leaves with the job once the mirror settles it', () => {
    const { api } = wire({ windows: ['tick\n'] })
    const view = render(<BashRow {...props(running(), { api, jobs: [job()] })} />)
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()
    view.rerender(<BashRow {...props(running(), { api, jobs: [job({ status: 'killed', exitCode: null, signal: 'SIGTERM', finishedAt: START + 1_000 })] })} />)
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull()
  })
})

describe('BashRow background continuation', () => {
  const continued = (over: Partial<ToolResultNode> = {}): ToolResultNode => settled({
    meta: { jobId: 'bash-3' },
    callView: callTerminal({ title: 'sleep 30' }),
    resultView: resultTerminal({ output: 'timed out after 1000ms; the command keeps running as background job bash-3' }),
    ...over,
  })
  /** The registry record of the job both continuations name (`bash-3`). */
  const namedJob = (over: Partial<JobView> = {}): JobView => record({
    id: 'bash-3' as JobView['id'], label: 'sleep 30', ...over,
  })

  it('stays running with a 后台 tag and follows the job the result names', async () => {
    vi.setSystemTime(START + 65_000)
    const { api, calls } = wire({ windows: ['still running\n', 'more\n'] })
    const view = render(<BashRow {...props(continued(), { api, jobs: [namedJob()] })} />)
    const row = rowOf(view.container)
    expect(row.getAttribute('data-state')).toBe('running')
    expect(row.getAttribute('data-background')).toBe('')
    expect(within(row).getByText('后台')).toBeTruthy()
    expect(within(row).getByText('sleep 30')).toBeTruthy()
    await flush()
    expect(calls.follow).toEqual([{ sessionId: SID, jobId: 'bash-3', offsetBytes: 0 }])
    expect(within(row).getByText('最近: still running')).toBeTruthy()
    expect(within(statusArea(view.container)).getByText('1分5秒')).toBeTruthy()
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()
    expandRow(view.container)
    expect(view.container.querySelector('[data-terminal]')!.textContent).toContain('still running')
    expect(view.container.querySelector('[data-terminal]')!.textContent).not.toContain('timed out after')
    await advance(500)
    expect(calls.follow).toHaveLength(2)
  })

  it('takes its settlement words from the job once it settles, after one last read', async () => {
    const { api, calls } = wire({ windows: ['done\n', 'tail\n'] })
    const view = render(<BashRow {...props(continued(), { api, jobs: [namedJob()] })} />)
    await flush()
    const settledJob = namedJob({ status: 'completed', exitCode: 2, signal: null, finishedAt: START + 9_000 })
    view.rerender(<BashRow {...props(continued(), { api, jobs: [settledJob] })} />)
    await flush()
    // The settling read resumes from the ring offset, so nothing is read twice.
    expect(calls.follow).toEqual([
      { sessionId: SID, jobId: 'bash-3', offsetBytes: 0 },
      { sessionId: SID, jobId: 'bash-3', offsetBytes: 5 },
    ])
    expect(rowOf(view.container).getAttribute('data-state')).toBe('error')
    const area = statusArea(view.container)
    expect(within(area).getByText('退出码 2')).toBeTruthy()
    expect(within(area).getByText('9秒')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull()
    expandRow(view.container)
    // The card keeps the job's output, not the result view's acknowledgement.
    const card = view.container.querySelector('[data-terminal]')!
    expect([...card.querySelectorAll('[class*="_output_"] [class^="_line_"]')].map(line => line.textContent)).toEqual([
      'done', 'tail',
    ])
    expect(card.textContent).toContain('退出码 2')
    const killed = namedJob({ status: 'killed', exitCode: null, signal: 'SIGTERM', finishedAt: START + 2_000 })
    view.rerender(<BashRow {...props(continued(), { api, jobs: [killed] })} />)
    expect(within(statusArea(view.container)).getByText('已停止')).toBeTruthy()
    const failed = namedJob({ status: 'failed', exitCode: null, signal: null, finishedAt: START + 2_000 })
    view.rerender(<BashRow {...props(continued(), { api, jobs: [failed] })} />)
    expect(within(statusArea(view.container)).getByText('已失败')).toBeTruthy()
  })

  it('reads a settled job once, so a replayed row shows its retained output', async () => {
    const { api, calls } = wire({ windows: ['final\n'] })
    const view = render(<BashRow {...props(continued(), {
      api, jobs: [namedJob({ status: 'completed', exitCode: 0, signal: null, finishedAt: START + 3_000 })],
    })} />)
    await flush()
    expect(calls.follow).toEqual([{ sessionId: SID, jobId: 'bash-3', offsetBytes: 0 }])
    await advance(2_000)
    expect(calls.follow).toHaveLength(1)
    expandRow(view.container)
    expect(view.container.querySelector('[data-terminal]')!.textContent).toContain('final')
  })

  it('falls back to the result view once the mirror no longer holds the job', () => {
    const { api, calls } = wire({ windows: ['tick\n'] })
    const view = render(<BashRow {...props(continued(), { api, jobs: [] })} />)
    expect(rowOf(view.container).getAttribute('data-state')).toBe('ok')
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull()
    expandRow(view.container)
    expect(view.container.querySelector('[data-terminal]')!.textContent).toContain('timed out after')
    expect(calls.follow).toEqual([])
  })

  describe('an explicit background start', () => {
    // The tool presents a background start as a generic card and names the job in its meta.
    const started = (): ToolResultNode => settled({
      meta: { jobId: 'bash-3' },
      callView: { card: 'generic', title: 'sleep 30', kind: 'execute' },
      resultView: { card: 'generic' },
      content: [{ type: 'text', text: 'started background job bash-3' }],
    })

    it('draws the job itself as the running card and follows it', async () => {
      const { api, calls } = wire({ windows: ['working\n'] })
      const view = render(<BashRow {...props(started(), { api, jobs: [namedJob({ cwd: '/ws' })] })} />)
      const row = rowOf(view.container)
      expect(row.getAttribute('data-state')).toBe('running')
      expect(row.getAttribute('data-background')).toBe('')
      expect(within(row).getByText('后台')).toBeTruthy()
      await flush()
      expect(calls.follow).toEqual([{ sessionId: SID, jobId: 'bash-3', offsetBytes: 0 }])
      expect(within(row).getByText('最近: working')).toBeTruthy()
      expandRow(view.container)
      const card = view.container.querySelector<HTMLElement>('[data-terminal]')!
      expect(card.getAttribute('data-running')).toBe('')
      expect(within(card).getByText('sleep 30')).toBeTruthy()
      expect(within(card).getByText('ws')).toBeTruthy()
      expect(card.textContent).toContain('working')
      expect(card.textContent).not.toContain('started background job')
    })

    it('takes its settlement words from the job', async () => {
      const { api } = wire({ windows: ['working\n', 'late\n'] })
      const view = render(<BashRow {...props(started(), { api, jobs: [namedJob()] })} />)
      await flush()
      view.rerender(<BashRow {...props(started(), {
        api, jobs: [namedJob({ status: 'failed', exitCode: null, signal: null, finishedAt: START + 2_000 })],
      })} />)
      await flush()
      const area = statusArea(view.container)
      expect(within(area).getByText('已失败')).toBeTruthy()
      expect(within(area).getByText('2秒')).toBeTruthy()
    })

    it('is a settled summary row with no card once the mirror no longer holds the job', () => {
      const { api, calls } = wire({ windows: ['tick\n'] })
      const view = render(<BashRow {...props(started(), { api, jobs: [] })} />)
      const row = rowOf(view.container)
      expect(row.getAttribute('data-state')).toBe('ok')
      expect(row.hasAttribute('data-expandable')).toBe(false)
      expect(within(row).getByText('后台')).toBeTruthy()
      expect(calls.follow).toEqual([])
    })
  })
})

describe('BashRow complete-output footers', () => {
  const artifact = { kind: 'full-result', locator: 'artifact:7f3a', bytes: 4096 }

  it('opens the retained artifact over artifacts.read from under the card', async () => {
    const { api, calls } = wire({})
    const view = render(<BashRow {...props(settled({ artifact }), { api })} />)
    expandRow(view.container)
    const bar = view.container.querySelector('[data-terminal]')!.lastElementChild!
    expect(bar.textContent).toContain('完整结果已保留')
    expect(bar.textContent).toContain('artifact:7f3a')
    expect(bar.textContent).toContain('4096 字节')
    fireEvent.click(view.getByRole('button', { name: '查看完整' }))
    await flush()
    expect(screen.getByRole('dialog', { name: 'ls -la' }).textContent).toContain('complete result')
    expect(calls.artifact).toEqual([{ sessionId: SID, locator: 'artifact:7f3a' }])
  })

  it('opens the complete output over the job stream while the mirror retains the call job', async () => {
    const { api, calls } = wire({})
    const output = 'tail\n[output truncated; full output: /spill/out.1.log, /spill/out.2.log]\n[exit code: 1]'
    const view = render(<BashRow {...props(settled({
      resultView: resultTerminal({ output, exitCode: 1 }),
      content: [{ type: 'text', text: output }],
    }), { api, jobs: [job({ status: 'completed', exitCode: 1, signal: null, finishedAt: START + 4_000 })] })} />)
    expandRow(view.container)
    const bar = view.container.querySelector('[data-terminal]')!.lastElementChild!
    expect(bar.textContent).toContain('输出已截断')
    expect(bar.textContent).toContain('/spill/out.1.log, /spill/out.2.log')
    fireEvent.click(view.getByRole('button', { name: '查看完整输出' }))
    await flush()
    expect(screen.getByRole('dialog', { name: 'ls -la' }).textContent).toContain('complete stream')
    expect(calls.output).toEqual([{ sessionId: SID, jobId: 'bash-1', stream: 'stdout' }])
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await flush()
    expect(calls.output[1]).toEqual({ sessionId: SID, jobId: 'bash-1', stream: 'stdout', offsetBytes: 15 })
  })

  it('draws no truncation bar without the job record, and no bar without a notice', () => {
    const { api } = wire({})
    const output = 'tail\n[output truncated; full output: /spill/out.log]'
    const view = render(<BashRow {...props(settled({ resultView: resultTerminal({ output }) }), { api, jobs: [] })} />)
    expandRow(view.container)
    expect(view.container.textContent).not.toContain('输出已截断')
    cleanup()
    const plain = render(<BashRow {...props(settled(), { api, jobs: [job({ status: 'completed', finishedAt: START })] })} />)
    expandRow(plain.container)
    expect(plain.container.textContent).not.toContain('输出已截断')
    expect(plain.container.textContent).not.toContain('完整结果已保留')
  })
})
