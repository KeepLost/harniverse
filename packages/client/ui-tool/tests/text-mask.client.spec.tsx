// @vitest-environment jsdom
/** The conversation page's text mask over Tool text: what a card draws goes through it; the frozen call never does. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { RunningToolCall, SessionListState, ToolResultNode } from '@deepseek-ai/dsh-client-runtime/client'
import type { SentTextMask } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import { zh as zhTool } from '../src/client/locales.ts'
import { diffCardModel } from '../src/client/tool/models/diff-card-model.ts'
import { readCardModel } from '../src/client/tool/models/read-card-model.ts'
import { searchCardModel } from '../src/client/tool/models/search-card-model.ts'
import { terminalCardModel } from '../src/client/tool/models/terminal-card-model.ts'
import { toolRowModel } from '../src/client/tool/models/tool-call-model.ts'
import { unmaskedText } from '../src/client/tool/models/text-mask.ts'
import { webCardModel } from '../src/client/tool/models/web-card-model.ts'
import { GenericToolCard } from '../src/client/tool/toolviews/GenericToolCard.tsx'
import { BashRow } from '../src/client/tool/toolviews/bash-sample.tsx'

type BashRowProps = Parameters<typeof BashRow>[0]
import { ToolDetails } from '../src/client/tool/ToolDetails.tsx'
import { useTextMask } from './tool-details-render.client.tsx'

const t = makeTranslate(zh, commonZh)
const tTool = makeTranslate(zhTool)

/** A credential-shaped fixture built at runtime, so no secret scanner matches the source. */
const TOKEN = ['sk-', 'test', '123'].join('')
const CONCEALED = 'sk-***'

/** A mask concealing exactly the fixture token, like the shipped secret rule would. */
const mask: SentTextMask = text => text.replaceAll(TOKEN, CONCEALED)

afterEach(cleanup)

function settled(over: Partial<ToolResultNode> = {}): ToolResultNode {
  return {
    kind: 'tool-result', seq: 2, time: 2_000, callId: 'c1',
    call: { name: 'bash', argsRaw: JSON.stringify({ command: `export KEY=${TOKEN}`, description: `deploy with ${TOKEN}` }) },
    callTime: 1_500,
    content: [{ type: 'text', text: `token=${TOKEN}\n` }], isError: false,
    callView: { card: 'terminal', title: `export KEY=${TOKEN}`, description: `deploy with ${TOKEN}` },
    resultView: { card: 'terminal', output: `token=${TOKEN}\n`, exitCode: 0 },
    subCalls: [],
    ...over,
  }
}

describe('the models through a mask', () => {
  it('the row model conceals the summary, the body, and the output, and keeps the file path the open action uses', () => {
    const read = settled({
      call: { name: 'read', argsRaw: JSON.stringify({ path: `/notes/${TOKEN}/guide.md` }) },
      callView: null,
      resultView: { card: 'read', path: `/notes/${TOKEN}/guide.md`, offset: 1, lines: [{ number: 1, text: `see ${TOKEN}` }], lang: 'md' },
    })
    const model = toolRowModel('read', read, undefined, mask)
    expect(model.summary).toBe(`/notes/${CONCEALED}/guide.md`)
    expect(model.filePath).toBe(`/notes/${TOKEN}/guide.md`)
    expect(model.body).toContain(CONCEALED)
    expect(model.output).toContain(`token=${CONCEALED}`)
    expect(model.output).not.toContain(TOKEN)
    const bash = toolRowModel('bash', settled(), undefined, mask)
    expect(bash.summary).toBe(`deploy with ${CONCEALED}`)
    expect(bash.body).not.toContain(TOKEN)
    expect(bash.output).toContain(`token=${CONCEALED}`)
  })

  it('the terminal card conceals the command, the description, and the output, and keeps the cwd', () => {
    const running: RunningToolCall = {
      callId: 'c1', name: 'bash', argsRaw: '{}', turn: 1, step: 1, time: 1_000,
      callView: { card: 'terminal', title: `echo ${TOKEN}`, description: `show ${TOKEN}`, cwd: '/w' }, subCalls: [],
    }
    expect(terminalCardModel(running, undefined, mask)).toEqual({
      description: `show ${CONCEALED}`,
      card: { command: `echo ${CONCEALED}`, cwd: '/w', output: undefined, exitCode: undefined, signal: undefined, running: true },
      jobId: undefined, stopped: false, artifact: undefined, truncatedPaths: [],
    })
    const done = terminalCardModel(settled(), undefined, mask)
    expect(done?.card.command).toBe(`export KEY=${CONCEALED}`)
    expect(done?.card.output).toBe(`token=${CONCEALED}\n`)
  })

  it('the read, diff, search, and web cards conceal their drawn text and keep paths and URLs', () => {
    const read = readCardModel(settled({
      resultView: { card: 'read', path: '/n/a.md', offset: 3, title: `about ${TOKEN}`, lines: [{ number: 3, text: `key ${TOKEN} here` }], lang: 'md' },
    }), undefined, mask)
    expect(read).toEqual({ label: `about ${CONCEALED}`, lines: [{ number: 3, text: `key ${CONCEALED} here` }], totalLines: 1, lang: 'md' })

    const diff = diffCardModel(settled({
      resultView: { card: 'diff', diffs: [{ path: '/n/a.md', oldText: null, newText: `${TOKEN}\n` }] },
    }), mask)
    expect(diff).toEqual({ card: { diffs: [{ path: '/n/a.md', oldText: null, newText: `${CONCEALED}\n` }] } })

    const search = searchCardModel(settled({
      resultView: {
        card: 'search', shape: 'matches', title: `found ${TOKEN}`, truncated: true, total: 1,
        files: [{ path: '/n/a.md', matches: [{ lineNumber: 1, line: `${TOKEN} = 1` }] }],
      },
    }), mask)
    expect(search?.title).toBe(`found ${CONCEALED}`)
    expect(search?.card).toEqual({ kind: 'matches', truncated: true, total: 1, files: [{ path: '/n/a.md', matches: [{ lineNumber: 1, line: `${CONCEALED} = 1` }] }] })
    expect(search?.recovery).toContain(CONCEALED)

    const web = webCardModel(settled({
      resultView: {
        card: 'web', kind: 'search', answer: `${TOKEN} is a key`, truncated: false,
        sources: [{ url: `https://example.test/${TOKEN}`, title: TOKEN, snippet: `see ${TOKEN}` }],
      },
    }), mask)
    expect(web).toEqual({
      kind: 'search', answer: `${CONCEALED} is a key`, truncated: false,
      sources: [{ url: `https://example.test/${TOKEN}`, title: CONCEALED, snippet: `see ${CONCEALED}` }],
    })
  })

  it('without a mask everything draws as written', () => {
    expect(unmaskedText(TOKEN)).toBe(TOKEN)
    expect(toolRowModel('bash', settled()).summary).toBe(`deploy with ${TOKEN}`)
    expect(terminalCardModel(settled())?.card.output).toBe(`token=${TOKEN}\n`)
  })
})

describe('the views through a mask', () => {
  it('the generic row and the bash row draw the concealed command and output', () => {
    const read = settled({
      call: { name: 'read', argsRaw: JSON.stringify({ path: '/notes/guide.md' }) },
      callView: null,
      resultView: { card: 'read', path: '/notes/guide.md', offset: 1, lines: [{ number: 1, text: `see ${TOKEN}` }], lang: 'md' },
    })
    const generic = render(
      <GenericToolCard callId="c1" toolName="read" block={read} openFile={vi.fn()} maskText={mask}
        loadModelImage={async () => 'data:image/png;base64,AA=='} t={t} tTool={tTool} />,
    )
    fireEvent.click(generic.container.querySelector('[data-expandable]')!)
    expect(generic.container.textContent).toContain('notes/guide.md')
    expect(generic.container.textContent).toContain(`see ${CONCEALED}`)
    expect(generic.container.textContent).not.toContain(TOKEN)

    const sessions = createSnapshotStore<SessionListState>({
      ids: [], byId: {}, current: undefined, phase: 'ready', subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined, selectionSeq: 0,
    })
    const bash = render(
      <BashRow {...{
        callId: 'c2', toolName: 'bash', block: settled(), openFile: vi.fn(), maskText: mask,
        sessionId: 's1', useSessions: bindSnapshotSelector(sessions),
        loadModelImage: async () => 'data:image/png;base64,AA==', t, tTool,
      } as unknown as BashRowProps} />,
    )
    fireEvent.click(bash.container.querySelector('[data-expandable]')!)
    expect(bash.container.textContent).toContain(`export KEY=${CONCEALED}`)
    expect(bash.container.textContent).toContain(`token=${CONCEALED}`)
    expect(bash.container.textContent).not.toContain(TOKEN)
  })

  it('the details output draws through the mask', () => {
    const view = render(
      <ToolDetails block={settled()} loadModelImage={async () => 'data:image/png;base64,AA=='} t={t}
        useTextMask={selector => selector(mask)} />,
    )
    expect(view.container.textContent).toContain(`token=${CONCEALED}`)
    expect(view.container.textContent).not.toContain(TOKEN)
    // The identity seat leaves the same call as written.
    cleanup()
    const plain = render(
      <ToolDetails block={settled()} loadModelImage={async () => 'data:image/png;base64,AA=='} t={t} useTextMask={useTextMask} />,
    )
    expect(plain.container.textContent).toContain(`token=${TOKEN}`)
  })
})
