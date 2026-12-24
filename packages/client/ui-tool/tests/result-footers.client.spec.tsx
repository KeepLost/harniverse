// @vitest-environment jsdom
// Complete-output footers on the transcript rows: a footer rides inside a
// terminal card under its output or stands as a row's body; a terminal result
// that an artifact took over draws its retained bar, whose 查看完整 opens the
// paged viewer over artifacts.read; and the generic fallback row — the path
// every terminal tool without its own keyed row takes (pwsh) — passes exactly
// that artifact footer through and draws nothing else.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SessionId, ToolResultNode } from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import type { ToolWireApi } from '../src/client/contract/slots.ts'
import { zh as zhTool } from '../src/client/locales.ts'
import { GenericToolCard, type GenericToolCardProps } from '../src/client/tool/toolviews/GenericToolCard.tsx'
import { ToolRow } from '../src/client/tool/components/ToolRow.tsx'
import { terminalCardModel } from '../src/client/tool/models/terminal-card-model.ts'

afterEach(cleanup)

const t: GenericToolCardProps['t'] = makeTranslate(zh, commonZh)
const tTool = makeTranslate(zhTool)
const SID = 's1' as SessionId
const ARTIFACT = { kind: 'full-result', locator: 'artifact:7f3a', bytes: 4096 }

const settled = (over: Partial<ToolResultNode> = {}): ToolResultNode => ({
  kind: 'tool-result', seq: 10, time: 2_000, callId: 'c1',
  call: { name: 'pwsh', argsRaw: '{"command":"Get-ChildItem"}' },
  callTime: 1_000,
  content: [{ type: 'text', text: 'a.txt\n' }], isError: false,
  callView: { card: 'terminal', title: 'Get-ChildItem' },
  resultView: { card: 'terminal', output: 'a.txt\n', exitCode: 0 },
  subCalls: [], ...over,
})

function owner(block: ToolResultNode, over: Partial<GenericToolCardProps> = {}): GenericToolCardProps {
  return {
    callId: 'c1', toolName: 'pwsh', block, openFile: vi.fn(),
    loadModelImage: async () => 'data:image/png;base64,AA==', t, tTool, ...over,
  }
}

/** A wire face recording every artifact read and answering one page. */
function artifactWire(page: unknown = { text: 'the complete result\n' }): { api: ToolWireApi; reads: unknown[] } {
  const reads: unknown[] = []
  const api = {
    artifacts: {
      read: (payload: unknown): Promise<unknown> => {
        reads.push(payload)
        return Promise.resolve({ rpcId: 'r', result: { ok: true, value: page } })
      },
    },
    jobs: {},
  } as unknown as ToolWireApi
  return { api, reads }
}

describe('ToolRow footer', () => {
  const footer = <span>输出已截断</span>

  it('rides inside the terminal card, under its output box', () => {
    const block = settled()
    const view = render(<ToolRow t={t} variant="bash" icon={null} title="Pwsh" summary="s" body={null}
      terminal={terminalCardModel(block)} state="ok" footer={footer} />)
    fireEvent.click(view.container.querySelector('[data-expandable]')!)
    const card = view.container.querySelector('[data-terminal]')!
    expect(card.lastElementChild?.textContent).toBe('输出已截断')
    expect(card.lastElementChild?.previousElementSibling?.getAttribute('class')).toContain('_output_')
  })

  it('stands as the body of a row that has nothing else to expand to', () => {
    const view = render(<ToolRow t={t} variant="others" icon={null} title="Tool call" summary="s" body={null}
      state="ok" footer={footer} />)
    const row = view.container.querySelector('[data-expandable]')!
    expect(row.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(row)
    expect(row.getAttribute('aria-expanded')).toBe('true')
    expect(view.getByText('输出已截断')).toBeTruthy()
    expect(view.container.querySelector('[data-terminal]')).toBeNull()
  })

  it('leaves a footerless row exactly as it was', () => {
    const view = render(<ToolRow t={t} variant="others" icon={null} title="Tool call" summary="s" body={null} state="ok" />)
    expect(view.container.querySelector('[data-expandable]')).toBeNull()
  })
})

describe('GenericToolCard artifact footer', () => {
  it('draws the retained bar under the terminal card and opens the viewer over artifacts.read', async () => {
    const { api, reads } = artifactWire()
    const view = render(<GenericToolCard {...owner(settled({ artifact: ARTIFACT }), { api, sessionId: SID })} />)
    fireEvent.click(view.container.querySelector('[data-expandable]')!)
    const card = view.container.querySelector('[data-terminal]')!
    const bar = card.lastElementChild!
    expect(bar.textContent).toContain('完整结果已保留')
    expect(bar.textContent).toContain('artifact:7f3a')
    expect(bar.textContent).toContain('4096 字节')

    fireEvent.click(view.getByRole('button', { name: '查看完整' }))
    const dialog = await screen.findByRole('dialog', { name: 'Get-ChildItem' })
    await waitFor(() => { expect(dialog.textContent).toContain('the complete result') })
    expect(reads).toEqual([{ sessionId: SID, locator: 'artifact:7f3a' }])

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('draws no bar without the wire face or without a session', () => {
    const noWire = render(<GenericToolCard {...owner(settled({ artifact: ARTIFACT }))} />)
    fireEvent.click(noWire.container.querySelector('[data-expandable]')!)
    expect(noWire.container.querySelector('[data-terminal]')!.lastElementChild?.getAttribute('class')).toContain('_output_')
    cleanup()
    const { api } = artifactWire()
    const noSession = render(<GenericToolCard {...owner(settled({ artifact: ARTIFACT }), { api })} />)
    fireEvent.click(noSession.container.querySelector('[data-expandable]')!)
    expect(noSession.container.querySelector('[data-terminal]')!.lastElementChild?.getAttribute('class')).toContain('_output_')
  })

  it('draws no bar for an inline result, and no truncation bar on the generic path', () => {
    const { api } = artifactWire()
    const output = 'tail\n[output truncated; full output: /spill/out.log]'
    const view = render(<GenericToolCard {...owner(settled({ resultView: { card: 'terminal', output, exitCode: 0 } }), {
      api, sessionId: SID,
    })} />)
    fireEvent.click(view.container.querySelector('[data-expandable]')!)
    const card = view.container.querySelector('[data-terminal]')!
    expect(card.textContent).not.toContain('输出已截断')
    expect(card.textContent).not.toContain('完整结果已保留')
    expect(card.lastElementChild?.getAttribute('class')).toContain('_output_')
  })
})
