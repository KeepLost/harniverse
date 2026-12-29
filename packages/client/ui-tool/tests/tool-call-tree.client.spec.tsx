// @vitest-environment jsdom
/** ToolCallTree-owned root/subcall markers, selection projection, the program header, the long-list fold, and the fallback's wire face. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ConversationSnapshot, SessionId, ToolResultNode } from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { ToolCallOwnerProps, ToolTreeProps } from '../src/client/contract/slots.ts'
import { ToolCallTree } from '../src/client/tool/ToolCallTree.tsx'
import { zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import { zh as zhTool } from '../src/client/locales.ts'

afterEach(cleanup)

const t: ToolTreeProps['t'] = makeTranslate(zh, commonZh)
const tTool: ToolTreeProps['tTool'] = makeTranslate(zhTool)

const root = (callId: string, call: ToolResultNode['call']): ToolResultNode => ({
  kind: 'tool-result', seq: 3, time: 3_000, callId, call, callTime: 2_000,
  content: [], isError: false, callView: null, resultView: null, subCalls: [],
})

function props(
  block: ToolResultNode,
  selectedCallId?: string,
): ToolTreeProps {
  const snapshot = {} as ConversationSnapshot
  const useSession = ((selector: (value: ConversationSnapshot) => unknown) => selector(snapshot)) as ToolTreeProps['useSession']
  const renderSlot = ((_key: string, _owner: object, options?: { fallback?: React.ReactNode }) =>
    options?.fallback ?? null) as unknown as ToolTreeProps['renderSlot']
  return {
    useSession,
    renderSlot,
    node: {
      key: `tool:${block.callId}`,
      kind: 'tool-call',
      id: block.callId,
      target: 'chat',
      anchorSeq: block.seq,
      location: { kind: 'session' },
      visibility: 'visible',
      data: { root: block },
    },
    selectedCallId,
    openFile: vi.fn(),
    inspectCall: vi.fn(),
    revealCall: vi.fn(),
    forkAt: vi.fn(),
    fileMentions: vi.fn(),
    t,
    tTool,
    useTextMask: (selector: (mask: (text: string) => string) => unknown) => selector(text => text),
  } as unknown as ToolTreeProps
}

const program = (callId: string): ToolResultNode =>
  root(callId, { name: 'run_code', argsRaw: '{"code":"return 1","description":"List the notes"}' })

describe('ToolCallTree', () => {
  it('owns the root marker, generic fallback, and selected state for a window-truncated call', () => {
    const block = root('w1', null)
    const view = render(<ToolCallTree {...props(block, 'w1')} />)
    const row = view.container.querySelector('[data-chat-call-id="w1"]')
    expect(row?.getAttribute('data-chat-anchor-key')).toBe('call:w1')
    expect(row?.getAttribute('data-selected')).toBe('true')
    expect(view.container.querySelector('[data-variant="others"]')).not.toBeNull()
    expect(view.getByText('w1')).toBeTruthy()
  })

  it('recursively renders a selected leaf without selecting its ancestors', () => {
    const leaf = root('parent:code:1:code:1', { name: 'read', argsRaw: '{"path":"a.ts"}' })
    const child = { ...program('parent:code:1'), subCalls: [leaf] }
    const block = { ...program('parent'), subCalls: [child] }
    const view = render(<ToolCallTree {...props(block, leaf.callId)} />)

    // A nested program gets its own header, open like its parent's, and every
    // wrapper keeps the paging and selection markers.
    const headers = view.container.querySelectorAll('[data-program-call="run_code"]')
    expect(headers).toHaveLength(2)
    expect(headers[0]!.querySelector('[data-disclosure-row]')?.getAttribute('aria-expanded')).toBe('true')
    expect(headers[1]!.querySelector('[data-disclosure-row]')?.getAttribute('aria-expanded')).toBe('true')
    const outer = view.container.querySelector('[data-chat-call-id="parent"]')
    const inner = view.container.querySelector('[data-chat-call-id="parent:code:1"]')
    expect(outer?.getAttribute('data-chat-anchor-key')).toBe('call:parent')
    expect(inner?.getAttribute('data-chat-anchor-key')).toBe('call:parent:code:1')
    expect(outer?.querySelector('[data-subcalls] [data-program-call="run_code"] [data-subcalls]')).not.toBeNull()
    expect(outer?.hasAttribute('data-selected')).toBe(false)
    expect(inner?.hasAttribute('data-selected')).toBe(false)
    expect(view.container.querySelector('[data-chat-call-id="parent:code:1:code:1"]')?.getAttribute('data-selected')).toBe('true')
  })

  it('hands every keyed view an inspect that names its own call', () => {
    const block = { ...program('parent'), subCalls: [root('parent:code:1', { name: 'read', argsRaw: '{"path":"a.ts"}' })] }
    const inspectCall = vi.fn()
    const owners: ToolCallOwnerProps[] = []
    const renderSlot = ((_key: string, owner: ToolCallOwnerProps) => { owners.push(owner); return null }) as unknown as ToolTreeProps['renderSlot']
    render(<ToolCallTree {...props(block)} renderSlot={renderSlot} inspectCall={inspectCall} />)

    // The program's source row and the sub-call row each dispatch once, with
    // the program's row first.
    expect(owners.map(owner => owner.callId)).toEqual(['parent', 'parent:code:1'])
    owners[1]!.inspect?.()
    expect(inspectCall).toHaveBeenCalledWith('parent:code:1')
  })

  it('lists the sub-calls of a call that is not a program under a plain nest', () => {
    // Production attaches sub-calls to `run_code` only; the recursive contract
    // keeps any call's children, without a header row.
    const block = { ...root('parent', { name: 'bash', argsRaw: '{"command":"ls"}' }), subCalls: [root('parent:code:1', { name: 'read', argsRaw: '{"path":"a.ts"}' })] }
    const view = render(<ToolCallTree {...props(block)} />)
    const wrapper = view.container.querySelector('[data-chat-call-id="parent"]')!
    expect(wrapper.querySelector('[data-program-call]')).toBeNull()
    expect(wrapper.querySelector('[data-variant="bash"]')).not.toBeNull()
    expect(wrapper.querySelector('[data-subcalls] [data-chat-call-id="parent:code:1"] [data-variant="read"]')).not.toBeNull()
  })

  it('hands its wire face and session to the fallback row, whose artifact footer reads through them', async () => {
    const reads: unknown[] = []
    const api = {
      artifacts: {
        read: (payload: unknown): Promise<unknown> => {
          reads.push(payload)
          return Promise.resolve({ rpcId: 'r', result: { ok: true, value: { text: 'complete\n' } } })
        },
      },
      jobs: {},
    } as unknown as ToolTreeProps['api']
    const block: ToolResultNode = {
      ...root('c9', { name: 'fx-shell', argsRaw: '{"command":"ls"}' }),
      callView: { card: 'terminal', title: 'ls' },
      resultView: { card: 'terminal', output: 'a\n', exitCode: 0 },
      artifact: { kind: 'full-result', locator: 'artifact:1', bytes: 12 },
    }
    const view = render(<ToolCallTree {...props(block)} api={api} sessionId={'s1' as SessionId} />)
    // An unregistered terminal tool lands on the generic `others` fallback row.
    fireEvent.click(view.container.querySelector('[data-variant="others"] [data-expandable]')!)
    expect(view.getByText('完整结果已保留')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: '查看完整' }))
    expect((await screen.findByRole('dialog', { name: 'ls' })).textContent).toContain('complete')
    expect(reads).toEqual([{ sessionId: 's1', locator: 'artifact:1' }])
  })

  it('closes a program row from its header and lists its rows again when reopened', () => {
    const block = { ...program('parent'), subCalls: [root('parent:code:1', { name: 'read', argsRaw: '{"path":"a.ts"}' })] }
    const view = render(<ToolCallTree {...props(block)} />)
    const wrapper = view.container.querySelector('[data-chat-call-id="parent"]')!
    const header = () => wrapper.querySelector('[data-program-call="run_code"] [data-disclosure-row]')!

    // The marker stays on the wrapper whether the rows show or not.
    expect(wrapper.querySelector('[data-subcalls]')).not.toBeNull()
    expect(wrapper.querySelector('[data-variant="code"]')).not.toBeNull()
    fireEvent.click(header())
    expect(header().getAttribute('aria-expanded')).toBe('false')
    expect(wrapper.querySelector('[data-subcalls]')).toBeNull()
    expect(wrapper.querySelector('[data-variant="code"]')).toBeNull()
    // Space on the focused header reopens it.
    fireEvent.keyDown(header(), { key: ' ' })
    expect(header().getAttribute('aria-expanded')).toBe('true')
    expect(wrapper.querySelector('[data-subcalls]')).not.toBeNull()
  })
})

describe('a long sub-call list', () => {
  // The documented contract: every sub-call up to 24 is listed; above that the
  // first 20 are, behind an omission row.
  const LIMIT = 24
  const reads = (count: number): ToolResultNode[] =>
    Array.from({ length: count }, (_, index) => root(`parent:code:${index + 1}`, { name: 'read', argsRaw: '{"path":"a.ts"}' }))
  const mount = (count: number) => {
    const view = render(<ToolCallTree {...props({ ...program('parent'), subCalls: reads(count) })} />)
    const wrapper = view.container.querySelector('[data-chat-call-id="parent"]')!
    return {
      view,
      wrapper,
      listed: () => wrapper.querySelectorAll('[data-subcalls] > [data-chat-call-id]').length,
      omission: () => wrapper.querySelector<HTMLElement>('[data-subcalls-omitted]'),
      header: () => wrapper.querySelector('[data-program-call="run_code"] [data-disclosure-row]')!,
    }
  }

  it('lists every sub-call up to the limit without an omission row', () => {
    const { listed, omission } = mount(LIMIT)
    expect(listed()).toBe(LIMIT)
    expect(omission()).toBeNull()
  })

  it('lists the first twenty above the limit behind an omission row that names the rest', () => {
    const { listed, omission } = mount(LIMIT + 1)
    expect(listed()).toBe(20)
    expect(omission()?.textContent).toBe('显示更多（已折叠 5 项）')
  })

  it('doubles the listed count on each activation until every sub-call is listed', () => {
    const { listed, omission } = mount(45)
    expect(listed()).toBe(20)
    expect(omission()?.getAttribute('data-subcalls-omitted')).toBe('25')
    fireEvent.click(omission()!)
    expect(listed()).toBe(40)
    expect(omission()?.getAttribute('data-subcalls-omitted')).toBe('5')
    fireEvent.keyDown(omission()!, { key: 'Enter' })
    expect(listed()).toBe(45)
    expect(omission()).toBeNull()
  })

  it('activates from the keyboard Space key as well as Enter, and ignores every other key', () => {
    const { listed, omission } = mount(LIMIT + 1)
    fireEvent.keyDown(omission()!, { key: 'a' })
    expect(listed()).toBe(20)
    fireEvent.keyDown(omission()!, { key: ' ' })
    expect(listed()).toBe(LIMIT + 1)
  })

  it('lists the first rows again after the program row closes and reopens', () => {
    const { listed, omission, header } = mount(LIMIT + 1)
    fireEvent.click(omission()!)
    expect(listed()).toBe(LIMIT + 1)
    fireEvent.click(header())
    fireEvent.click(header())
    expect(listed()).toBe(20)
    expect(omission()?.getAttribute('data-subcalls-omitted')).toBe('5')
  })
})
