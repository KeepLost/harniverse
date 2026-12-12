// @vitest-environment jsdom
/** The program call header on its own: the title per activity, the count, the description, and the Tool row state rule. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import type { RunningToolCall, ToolCallBlock, ToolResultNode } from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import { ProgramCallRow, type ProgramCallRowProps } from '../src/client/tool/components/ProgramCallRow.tsx'
import { zh as zhTool } from '../src/client/locales.ts'
import type { SubCallActivity } from '../src/client/tool/models/sub-call-activity.ts'

afterEach(cleanup)

const t: ProgramCallRowProps['t'] = makeTranslate(zh, commonZh)
const tTool: ProgramCallRowProps['tTool'] = makeTranslate(zhTool)

const ARGS = JSON.stringify({ code: 'return 1', description: 'List the notes\ndirectory and report' })

const settled = (over: Partial<ToolResultNode> = {}): ToolResultNode => ({
  kind: 'tool-result', seq: 10, time: 2_000, callId: 'p1',
  call: { name: 'run_code', argsRaw: ARGS },
  callTime: 1_000, content: [], isError: false, callView: null, resultView: null, subCalls: [], ...over,
})

const sub = (name: string): ToolResultNode => ({
  kind: 'tool-result', seq: 1, time: 1_000, callId: `p1:code:${name}`,
  call: { name, argsRaw: '{}' },
  callTime: 1_000, content: [], isError: false, callView: null, resultView: null, subCalls: [],
})

const running = (over: Partial<RunningToolCall> = {}): RunningToolCall => ({
  phase: 'start', callId: 'p1', name: 'run_code', argsRaw: ARGS, turn: 1, step: 0, time: 1_000, callView: null, subCalls: [], ...over,
})

function mount(block: ToolCallBlock, over: Partial<ProgramCallRowProps> = {}) {
  const props: ProgramCallRowProps = {
    t, tTool, toolName: 'run_code', block, maskText: text => text, open: true, onToggle: vi.fn(), children: <p>rows</p>, ...over,
  }
  const view = render(<ProgramCallRow {...props} />)
  const root = view.container.querySelector('[data-program-call="run_code"]')!
  return { view, props, root, header: () => root.querySelector('[data-disclosure-row]')! }
}

describe('ProgramCallRow', () => {
  it('names each activity with its title and an icon of its own', () => {
    const TOOL_OF: Record<SubCallActivity, string> = {
      read: 'read', search: 'grep', edit: 'write', commands: 'bash', web: 'web_search', agents: 'subagent', plan: 'todo_write',
      questions: 'ask_user_question', tasks: 'job_list', sessions: 'session_search', skills: 'skill', deliverables: 'present',
      plugins: 'cordis_run', workflows: 'ralph',
    }
    const leading = new Set<string>()
    for (const activity of Object.keys(TOOL_OF) as SubCallActivity[]) {
      // A closed row shows the icon in its leading slot; an open one shows the chevron.
      const { view, header } = mount(settled({ subCalls: [sub(TOOL_OF[activity])] }), { open: false })
      expect(header().textContent).toBe(`${zhTool[`tool.activity.${activity}`]}List the notes`)
      // The lookup's glyph, never the state dot or a missing entry.
      expect(header().firstElementChild?.querySelector('svg')).not.toBeNull()
      leading.add(header().firstElementChild?.innerHTML ?? '')
      view.unmount()
    }
    expect(leading.size).toBeGreaterThan(1)
  })

  it('keeps the generic title and the program icon when the sub-calls share no activity', () => {
    const { header } = mount(settled({ subCalls: [sub('read'), sub('bash')] }), { open: false })
    expect(header().textContent).toBe('工具调用×2List the notes')
    const read = mount(settled({ subCalls: [sub('read')] }), { open: false })
    // The generic program glyph is not an activity's.
    expect(header().firstElementChild?.innerHTML).not.toBe(read.header().firstElementChild?.innerHTML)
  })

  it('counts the sub-calls from the second one', () => {
    expect(mount(settled({ subCalls: [sub('read')] })).header().textContent).toBe('读取文件List the notes')
    expect(mount(settled({ subCalls: [sub('grep'), sub('glob')] })).header().textContent).toBe('查找文本×2List the notes')
  })

  it('draws the description through the conversation mask', () => {
    const maskText = (text: string) => text.replace('notes', '••••')
    const { header } = mount(settled({ subCalls: [sub('read')] }), { maskText })
    expect(header().textContent).toBe('读取文件List the ••••')
  })

  it('takes the description alone as its title before the first sub-call', () => {
    // Only the first line of a multi-line description is a title.
    const { header } = mount(settled())
    expect(header().textContent).toBe('List the notes')
  })

  it('falls back to the generic title when the arguments name no description', () => {
    const { header } = mount(settled({ call: { name: 'run_code', argsRaw: '{"code":"return 1"}' } }))
    expect(header().textContent).toBe('工具调用')
  })

  it('gives a failed program the error dot and a stopped one the warning dot, keeping the description', () => {
    // The dot takes the leading slot of a closed row, as on every Tool row; the
    // description stays, and the failure itself reads on the source row.
    const failed = mount(settled({ isError: true, content: [{ type: 'text', text: 'Error: boom' }], subCalls: [sub('read')] }), { open: false })
    expect(failed.root.getAttribute('data-state')).toBe('error')
    expect(failed.header().querySelector('[data-state="error"]')).not.toBeNull()
    expect(failed.header().textContent).toBe('读取文件List the notes')
    expect(failed.root.textContent).toContain('失败')

    const stopped = mount(settled({ isError: true, error: { name: 'Interrupted', code: 'interrupted' } }), { open: false })
    expect(stopped.root.getAttribute('data-state')).toBe('stopped')
    expect(stopped.header().querySelector('[data-state="warning"]')).not.toBeNull()
    expect(stopped.root.textContent).toContain('已停止')
    expect(stopped.header().textContent).toBe('List the notes')
  })

  it('announces a running program and shows its rows', () => {
    const { root } = mount(running({ subCalls: [sub('bash')] }))
    expect(root.getAttribute('data-state')).toBe('running')
    expect(root.textContent).toContain('运行中')
    expect(root.textContent).toContain('rows')
  })

  it('offers no disclosure to a preparation or to a running program with nothing to show', () => {
    const preparing = mount(running({ phase: 'preparing', argsRaw: '' }))
    expect(preparing.root.getAttribute('data-state')).toBe('preparing')
    expect(preparing.header().hasAttribute('aria-expanded')).toBe(false)
    expect(preparing.root.textContent).toContain('正在准备调用')
    expect(preparing.root.textContent).not.toContain('rows')

    // Dispatched arguments still carry a program to open; an empty argument
    // string with no output and no sub-call discloses nothing.
    const empty = mount(running({ argsRaw: '' }))
    expect(empty.header().hasAttribute('aria-expanded')).toBe(false)
    expect(empty.root.textContent).not.toContain('rows')
  })

  it('toggles through the whole row', () => {
    const { props, header } = mount(settled({ subCalls: [sub('read')] }))
    expect(header().getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(header())
    expect(props.onToggle).toHaveBeenCalledTimes(1)
  })
})
