// @vitest-environment jsdom
/**
 * ui-deliverables browser half: the derivation contract of
 * `producedForClosing`/`presentedForClosing` over engine-published Turn data,
 * the rows' rendering and opener wiring, and the plugin registrations'
 * fiber-teardown removal (HMR safety) against the real SlotRegistry.
 */
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ConversationEventRegistry, ConversationNodeAssembler, SlotRegistry,
} from '@deepseek-ai/dsh-client-runtime/client'
import type {
  ConversationEventInput, ConversationLocationDataStore, ConversationMatch, ConversationNodeDefinition,
  ConversationTimelineSnapshot, ConversationTurnDataMap, ConversationViewDefinition,
  ConversationViewNode, SessionId, ToolResultNode, TurnLocation,
} from '@deepseek-ai/dsh-client-runtime/client'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import type {
  ChatDocumentOpener, ChatFileMentions, TurnTailOwnerProps,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { makeTranslate, stubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import {
  fitProducedFiles, ProducedFiles, type ProducedFilesInjected, type ProducedFilesProps,
} from '../src/client/ProducedFiles.tsx'
import {
  basename, deliverablesDefinition, deliverablesFileMentions, editsForClosing, producedForClosing,
  presentedForClosing, selectDeliverables, type DeliverablesTurnData, type FileEdits,
} from '../src/client/turn-deliverables.ts'
import { EDIT_BATCH, FILE_BATCH, TurnEdits } from '../src/client/TurnEdits.tsx'
import type { PresentedPath } from '../src/client/presented.ts'
import { apply, inject } from '../src/client/index.ts'
import { apply as applyInvariant } from '../src/invariant.ts'
import { en, zh } from '../src/client/locales.ts'

const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  if (originalClientWidth === undefined) {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
  } else {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth)
  }
})

class TestTurnDataStore implements ConversationLocationDataStore<ConversationTurnDataMap> {
  private readonly values = new Map<string, unknown>()

  get<Key extends Extract<keyof ConversationTurnDataMap, string>>(
    key: Key,
  ): Readonly<ConversationTurnDataMap[Key]> | undefined {
    return this.values.get(key) as Readonly<ConversationTurnDataMap[Key]> | undefined
  }

  set<Key extends Extract<keyof ConversationTurnDataMap, string>>(
    key: Key,
    value: ConversationTurnDataMap[Key],
  ): void {
    this.values.set(key, value)
  }
}

const turnLocation = (turn: number, deliverables?: DeliverablesTurnData, status: TurnLocation['status'] = 'closed'): TurnLocation => {
  const data = new TestTurnDataStore()
  if (deliverables !== undefined) data.set('deliverables', deliverables)
  return { turn, start: undefined, end: undefined, status, steps: [], data }
}

const produced = (...values: ReadonlyArray<readonly [seq: number, path: string]>): DeliverablesTurnData => ({
  produced: values.map(([seq, path]) => ({ seq, path, callId: `call-${seq}` })),
})

const presented = (
  ...values: ReadonlyArray<readonly [seq: number, path: string, description?: string]>
): DeliverablesTurnData => ({
  produced: [],
  presented: values.map(([seq, path, description]) => ({
    seq, index: 0, path, ...description !== undefined ? { description } : {},
  })),
})

const SID = 's1' as SessionId

function tailOwner(
  data: DeliverablesTurnData | undefined,
  seq: number,
  openFile: (path: string) => void = () => {},
  turn = 1,
  status: TurnLocation['status'] = 'closed',
): TurnTailOwnerProps {
  return { seq, sessionId: SID, openFile, revealCall: () => true, turn: turnLocation(turn, data, status) }
}

interface TimelineSnapshot {
  readonly timeline: ConversationTimelineSnapshot
}

class TestEventDefinitions {
  entries(): readonly ConversationNodeDefinition[] { return [deliverablesDefinition] }
  fallbackEntry(): ConversationNodeDefinition | undefined { return undefined }
}

class TestViewDefinitions {
  entries(): readonly ConversationViewDefinition[] { return [timelineViewDefinition] }
}

const timelineViewDefinition: ConversationViewDefinition<ConversationViewNode, TimelineSnapshot> = {
  target: 'test',
  create: () => {
    let current: TimelineSnapshot = { timeline: { turnOrder: [], turns: new Map() } }
    return {
      empty: current,
      replace: ({ timeline }) => (current = { timeline }),
      apply: ({ timeline }) => (current = { timeline }),
    }
  },
}

function at(
  seq: number,
  type: string,
  data: unknown,
  view?: ConversationEventInput['view'],
): ConversationEventInput {
  return {
    event: {
      seq, time: seq * 1_000, type, data,
      ...(type === 'tool/result' ? { surfaceOp: 'append' } : {}),
    } as ConversationEventInput['event'],
    view,
  }
}

function matched(input: ConversationEventInput, role: ConversationMatch['role']): ConversationMatch {
  return { ...input, role, location: { kind: 'unresolved' } }
}

function call(
  seq: number,
  callId: string,
  view: ToolResultNode['callView'],
  turn = 1,
): ConversationEventInput {
  return at(
    seq,
    'tool/call',
    { turn, step: 1, callId, name: 'fixture', arguments: '{}' },
    { for: 'call', view: view ?? { card: 'generic', title: 'fixture' } },
  )
}

function result(seq: number, callId: string, isError = false, turn = 1): ConversationEventInput {
  return at(seq, 'tool/result', {
    turn,
    step: 1,
    message: {
      source: { type: 'tool-result', callId },
      content: [{ type: 'tool-result', content: [], isError }],
    },
  })
}

function diff(...paths: string[]): ToolResultNode['callView'] {
  return {
    card: 'diff', title: `Write ${paths[0] ?? ''}`,
    diffs: paths.map(path => ({ path, oldText: null, newText: 'x' })),
    locations: paths.map(path => ({ path })),
  }
}

function edit(path: string): ToolResultNode['callView'] {
  return { card: 'generic', title: `insert ${path}`, kind: 'edit', locations: [{ path }] }
}

function assembler(entries: readonly ConversationEventInput[], hasMore = false): ConversationNodeAssembler {
  const value = new ConversationNodeAssembler(new TestEventDefinitions(), new TestViewDefinitions())
  value.replaceWindow(entries, hasMore)
  value.flush()
  return value
}

function deliverablesOf(value: ConversationNodeAssembler, turn = 1): Readonly<DeliverablesTurnData> | undefined {
  const snapshot = value.snapshot('test') as TimelineSnapshot
  return snapshot.timeline.turns.get(turn)?.data.get('deliverables')
}

describe('produced-file Turn data', () => {
  it('deduplicates paths in first-seen order and stops at the closing Assistant seq', () => {
    const data = produced(
      [3, 'out/index.html'],
      [4, 'out/app.css'],
      [4, 'out/index.html'],
      [8, 'after.txt'],
    )
    expect(producedForClosing(data, 6)).toEqual(['out/index.html', 'out/app.css'])
    expect(selectDeliverables(tailOwner(data, 6))).toEqual({
      produced: ['out/index.html', 'out/app.css'],
      presented: [],
      edits: [
        {
          path: 'out/index.html',
          edits: [
            { seq: 3, path: 'out/index.html', callId: 'call-3' },
            { seq: 4, path: 'out/index.html', callId: 'call-4' },
          ],
        },
        { path: 'out/app.css', edits: [{ seq: 4, path: 'out/app.css', callId: 'call-4' }] },
      ],
      partial: false,
    })
    expect(producedForClosing(undefined)).toEqual([])
    expect(editsForClosing(undefined)).toEqual([])
    expect(selectDeliverables(tailOwner(undefined, 9, () => {}, 2))).toBeNull()
  })

  it('claims a turn whose start is outside the loaded window with no vocabulary and the partial mark', () => {
    expect(selectDeliverables(tailOwner(produced([3, 'out/index.html']), 9, () => {}, 1, 'unknown'))).toEqual({
      produced: [], presented: [], edits: [], partial: true,
    })
  })

  it('folds successful diff and generic-edit calls while ignoring reads, failures, and missing locations', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      call(2, 'write', diff('out/index.html', 'out/app.css')),
      result(3, 'write'),
      call(4, 'edit', edit('notes.md')),
      result(5, 'edit'),
      call(6, 'read', { card: 'generic', title: 'Read', locations: [{ path: 'input.txt' }] }),
      result(7, 'read'),
      call(8, 'failed', diff('broken.txt')),
      result(9, 'failed', true),
      call(10, 'locationless', { card: 'diff', title: 'Write', diffs: [] }),
      result(11, 'locationless'),
    ])

    expect(producedForClosing(deliverablesOf(value))).toEqual([
      'out/index.html', 'out/app.css', 'notes.md',
    ])
  })

  it('ignores calls without mutation locations, orphan results, and replacement results', () => {
    const replacement = result(8, 'replacement')
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'tool/call', { turn: 1, step: 1, callId: 'no-view', name: 'fixture', arguments: '{}' }),
      result(3, 'no-view'),
      call(4, 'locationless-edit', { card: 'generic', title: 'Edit', kind: 'edit' }),
      result(5, 'locationless-edit'),
      result(6, 'orphan'),
      call(7, 'replacement', diff('replaced.txt')),
      {
        ...replacement,
        event: {
          ...replacement.event,
          surfaceOp: { op: 'replace', start: 1, end: 1 },
        } as ConversationEventInput['event'],
      },
      at(9, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])

    expect(producedForClosing(deliverablesOf(value))).toEqual([])
  })

  it('rejects an invalid start match and preserves state for an unrelated update', () => {
    const startMatch = matched(at(1, 'turn/start', { turn: 1 }), 'start')
    const emptyContext: Parameters<typeof deliverablesDefinition.start>[0] = {
      key: 'deliverables:1',
      kind: 'deliverables',
      id: '1',
      matches: [startMatch],
      start: startMatch,
      state: undefined,
      current: new Map(),
    }
    const reader: Parameters<typeof deliverablesDefinition.start>[2] = { previous: () => undefined }
    const state = deliverablesDefinition.start(emptyContext, startMatch, reader)
    const unrelated = matched(at(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }), 'update')
    const context: Parameters<typeof deliverablesDefinition.update>[0] = { ...emptyContext, state }

    expect(() => deliverablesDefinition.start(emptyContext, unrelated, reader))
      .toThrow('deliverables start requires turn/start')
    expect(deliverablesDefinition.update(context, unrelated)).toBe(state)
  })

  it('replays a tail page once prepend supplies its missing Turn start', () => {
    const value = assembler([
      call(10, 'late', diff('history.txt')),
      result(11, 'late'),
    ], true)
    expect(deliverablesOf(value)).toBeUndefined()

    value.prepend([at(1, 'turn/start', { turn: 1 })], false)
    value.flush()
    expect(producedForClosing(deliverablesOf(value))).toEqual(['history.txt'])
  })

  it('extends the same Turn data incrementally on live append', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      call(2, 'first', diff('first.txt')),
      result(3, 'first'),
    ])
    const first = deliverablesOf(value)
    expect(producedForClosing(first)).toEqual(['first.txt'])

    value.append(call(4, 'second', diff('second.txt')))
    value.append(result(5, 'second'))
    value.flush()
    expect(producedForClosing(deliverablesOf(value))).toEqual(['first.txt', 'second.txt'])
  })
})

describe('presented-file Turn data', () => {
  it('folds deliverables/presented declarations with their event seq and file index', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'deliverables/presented', {
        turn: 1,
        callId: 'call-1',
        files: [{ path: 'report.pdf', description: 'final' }, { path: 'data.csv' }],
      }),
      at(3, 'deliverables/presented', { turn: 1, callId: 'call-2', files: [{ path: 'report.pdf' }] }),
    ])
    expect(deliverablesOf(value)).toEqual({
      produced: [],
      presented: [
        { seq: 2, index: 0, path: 'report.pdf', description: 'final' },
        { seq: 2, index: 1, path: 'data.csv' },
        { seq: 3, index: 0, path: 'report.pdf' },
      ],
    })
  })

  it('ignores malformed declarations at the match gate', () => {
    // Null data cannot ride the assembler (the location index reads event.data),
    // so the null shape is asserted through the definition's own match gate.
    expect(deliverablesDefinition.match(at(2, 'deliverables/presented', null).event)).toBeNull()
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(3, 'deliverables/presented', { turn: 1, callId: 'call-1', files: [] }),
      at(4, 'deliverables/presented', { turn: 1, callId: 'call-2', files: [{ path: '' }] }),
      at(5, 'deliverables/presented', { turn: 0, callId: 'call-3', files: [{ path: 'x.txt' }] }),
      at(6, 'deliverables/presented', { turn: 1, callId: 42, files: [{ path: 'x.txt' }] }),
      at(7, 'deliverables/presented', { turn: 1, callId: 'call-5', files: [42] }),
    ])
    // The value keeps the produced-only shape while presented stays empty.
    expect(deliverablesOf(value)).toEqual({ produced: [] })
  })

  it('keeps the latest declaration per path in first-declared order before the closing seq', () => {
    const data = presented(
      [2, 'a.txt', 'first'],
      [3, 'b.txt'],
      [4, 'a.txt'],
      [6, 'c.txt'],
    )
    expect(presentedForClosing(data, 5)).toEqual([
      { seq: 4, index: 0, path: 'a.txt' },
      { seq: 3, index: 0, path: 'b.txt' },
    ])
    expect(presentedForClosing(data)).toEqual([
      { seq: 4, index: 0, path: 'a.txt' },
      { seq: 3, index: 0, path: 'b.txt' },
      { seq: 6, index: 0, path: 'c.txt' },
    ])
    expect(presentedForClosing(undefined)).toEqual([])
    expect(presentedForClosing({ produced: [] })).toEqual([])
    // A turn with only declarations still claims the tail; produced stays empty.
    expect(selectDeliverables(tailOwner(data, 7))).toEqual({
      produced: [],
      presented: [
        { seq: 4, index: 0, path: 'a.txt' },
        { seq: 3, index: 0, path: 'b.txt' },
        { seq: 6, index: 0, path: 'c.txt' },
      ],
      edits: [],
      partial: false,
    })
  })
})

describe('ProducedFiles row', () => {
  const t = makeTranslate(zh)
  /** A document view that takes nothing and a chat view that locates every call: files fall to the Host opener. */
  const declining: Pick<ProducedFilesProps, 'sessionId' | 'openDocument' | 'revealCall'> = {
    sessionId: SID, openDocument: () => false, revealCall: () => true,
  }
  const capability = (
    canOpenPath: boolean | undefined,
    isLoopback = true,
  ): Pick<ProducedFilesProps, 'isLoopback' | 'useHostDescription'> => {
    const description = canOpenPath === undefined
      ? undefined
      : { bootId: 'test-boot' as never, version: 'test', cwd: '/workspace', attachedSessions: 1, canOpenPath }
    return {
      isLoopback,
      useHostDescription: selector => selector(description),
    }
  }

  it('selects the largest prefix using the exact remainder width', () => {
    expect(fitProducedFiles(230, 8, [70, 60, 60], [55, 55, 55, 55])).toBe(2)
    expect(fitProducedFiles(145, 8, [70, 60, 60], [55, 55, 55, 55])).toBe(1)
    expect(fitProducedFiles(300, 8, [70, 60, 60], [55, 55, 55, 55])).toBe(3)
    // A zero-width lane is a pre-layout test/hidden state, not evidence that
    // every chip overflowed; keep the bounded initial prefix until measured.
    expect(fitProducedFiles(0, 8, [70, 60], [60, 50, undefined])).toBe(2)
    expect(fitProducedFiles(128, 8, [60, 60], [70, 50, undefined])).toBe(2)
    // Candidate-specific suffix widths matter at the 10 -> 9 digit boundary.
    expect(fitProducedFiles(126, 8, [60], [70, 50])).toBe(1)
    expect(fitProducedFiles(20, 8, [60], [70, 50])).toBe(0)
  })

  it('measures once where the runtime has no ResizeObserver', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const view = render(
      <ProducedFiles matched={{ produced: ['only.ts'], presented: [], edits: [], partial: false }} openFile={vi.fn()} {...declining} {...capability(true)} t={t} />,
    )
    expect(view.getByRole('button', { name: '打开 only.ts' })).toBeDefined()
    view.unmount()
  })

  it('keeps one measured line, updates on resize, and opens a file or the workspace folder', () => {
    const paths = ['deep/a.html', 'b.css', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts']
    const openFile = vi.fn<(path: string) => void>()
    let available = 226
    let resize: ResizeObserverCallback | undefined
    const disconnect = vi.fn()
    const observeNode = vi.fn<(target: Element) => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resize = callback }
      observe(target: Element): void {
        expect(target).toBeInstanceOf(Element)
        observeNode(target)
      }
      disconnect(): void { disconnect() }
    })
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) { return this.hasAttribute('data-produced-files-row') ? available : 0 },
    })
    const rect = (width: number): DOMRect => ({
      x: 0, y: 0, width, height: 22, top: 0, right: width, bottom: 22, left: 0,
      toJSON: () => ({}),
    })
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function getProbeRect(this: HTMLElement) {
        if (this.closest('[aria-hidden="true"]') === null) return rect(0)
        if (this.tagName !== 'BUTTON') return rect(60)
        return rect(this.textContent === 'a.html' || this.textContent === 'b.css' ? 50 : 100)
      })

    const view = render(
      <ProducedFiles
        matched={{ produced: paths, presented: [], edits: [], partial: false }}
        openFile={openFile} {...declining} {...capability(true)} t={t}
      />,
    )
    expect(view.getByText('产物')).toBeTruthy()
    const row = view.container.querySelector('[data-produced-files-row]')
    if (!(row instanceof HTMLElement)) throw new Error('produced row missing')
    // The third probe is 100px: two chips plus the remainder fit, three do not.
    expect(within(row).getAllByRole('button')).toHaveLength(2)
    expect(within(row).getByText('+ 5 个文件')).toBeTruthy()
    const chip = view.getByRole('button', { name: '打开 deep/a.html' })
    expect(chip.textContent).toBe('a.html')
    expect(chip.getAttribute('title')).toBe('deep/a.html')
    expect(view.queryByRole('button', { name: '打开 g.ts' })).toBeNull()
    fireEvent.click(chip)
    expect(openFile).toHaveBeenCalledWith('deep/a.html')

    const showFolder = view.getByRole('button', { name: '在文件夹中显示' })
    fireEvent.click(showFolder)
    expect(openFile).toHaveBeenLastCalledWith('.')

    available = 150
    act(() => { resize?.([], {} as ResizeObserver) })
    expect(within(row).getAllByRole('button')).toHaveLength(1)
    expect(within(row).getByText('+ 6 个文件')).toBeTruthy()

    // A missing/unsupported computed gap falls back to zero rather than NaN.
    vi.stubGlobal('getComputedStyle', () => ({ columnGap: '', gap: '' } as CSSStyleDeclaration))
    available = 165
    act(() => { resize?.([], {} as ResizeObserver) })
    expect(within(row).getAllByRole('button')).toHaveLength(2)

    // Ref callbacks leave nulls in the probe arrays when the candidate set
    // shrinks; the replacement observer must skip those stale slots.
    observeNode.mockClear()
    view.rerender(
      <ProducedFiles
        matched={{ produced: paths.slice(0, 1), presented: [], edits: [], partial: false }}
        openFile={openFile} {...declining}
        {...capability(true)}
        t={t}
      />,
    )
    expect(within(row).getAllByRole('button')).toHaveLength(1)
    expect(observeNode).toHaveBeenCalledTimes(3)

    view.unmount()
    expect(disconnect).toHaveBeenCalledTimes(2)
    bounds.mockRestore()
  })

  it('keeps the folder action absent without overflow or a local native opener', () => {
    const openFile = vi.fn<(path: string) => void>()
    const view = render(
      <ProducedFiles
        matched={{ produced: ['a.md'], presented: [], edits: [], partial: false }}
        openFile={openFile} {...declining}
        {...capability(true)}
        t={t}
      />,
    )
    const overflowing = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md', 'g.md']
    expect(view.queryByRole('button', { name: '在文件夹中显示' })).toBeNull()
    for (const unavailable of [capability(false), capability(true, false), capability(undefined)]) {
      view.rerender(
        <ProducedFiles
          matched={{ produced: overflowing, presented: [], edits: [], partial: false }}
          openFile={openFile} {...declining}
          {...unavailable}
          t={t}
        />,
      )
      expect(view.queryByRole('button', { name: '在文件夹中显示' })).toBeNull()
    }
  })

  it('opens produced and declared files in the document view first and falls back to the Host opener when it declines', () => {
    const openFile = vi.fn<(path: string) => void>()
    const openDocument = vi.fn<(sessionId: SessionId, path: string, fallback: () => void) => boolean>(() => true)
    const declared: readonly PresentedPath[] = [{ seq: 2, index: 0, path: 'out/report.pdf' }]
    const view = render(
      <ProducedFiles
        matched={{ produced: ['deep/a.html'], presented: declared, edits: [], partial: false }}
        openFile={openFile}
        sessionId={SID}
        openDocument={openDocument}
        revealCall={() => true}
        {...capability(false)}
        t={t}
      />,
    )
    fireEvent.click(view.getByRole('button', { name: '打开 deep/a.html' }))
    fireEvent.click(view.getByRole('button', { name: '打开 out/report.pdf' }))
    // The document view is asked for the closing Session's file and takes
    // both; the Host opener stays out of it.
    expect(openDocument.mock.calls).toEqual([
      [SID, 'deep/a.html', expect.any(Function)], [SID, 'out/report.pdf', expect.any(Function)],
    ])
    expect(openFile).not.toHaveBeenCalled()
    // A file the view took but cannot show comes back through the fallback.
    openDocument.mock.calls[0]![2]()
    expect(openFile).toHaveBeenCalledOnce()
    expect(openFile).toHaveBeenCalledWith('deep/a.html')
    openFile.mockClear()
    // A declined file — no Workspace accounts the Session, or the file lies
    // outside it — goes to the Host opener exactly as before.
    openDocument.mockReturnValue(false)
    fireEvent.click(view.getByRole('button', { name: '打开 deep/a.html' }))
    expect(openFile).toHaveBeenCalledOnce()
    expect(openFile).toHaveBeenCalledWith('deep/a.html')
  })

  it('uses singular English copy when exactly one file is hidden', () => {
    const view = render(
      <ProducedFiles
        matched={{ produced: ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md', 'g.md'], presented: [], edits: [], partial: false }}
        openFile={() => {}} {...declining}
        {...capability(false)}
        t={makeTranslate(en)}
      />,
    )
    const row = view.container.querySelector('[data-produced-files-row]')
    if (!(row instanceof HTMLElement)) throw new Error('produced row missing')
    expect(within(row).getByText('+ 1 file')).toBeTruthy()
  })

  it('renders declared deliverables as wrapping chips and hides the produced lane when empty', () => {
    const openFile = vi.fn<(path: string) => void>()
    const declared: readonly PresentedPath[] = [
      { seq: 2, index: 0, path: 'out/report.pdf', description: '最终报告' },
      { seq: 3, index: 0, path: 'out/data.csv' },
    ]
    const view = render(
      <ProducedFiles
        matched={{ produced: [], presented: declared, edits: [], partial: false }}
        openFile={openFile} {...declining}
        {...capability(false)}
        t={t}
      />,
    )
    expect(view.getByText('交付')).toBeTruthy()
    expect(view.queryByText('产物')).toBeNull()
    expect(view.container.querySelector('[data-produced-files-row]')).toBeNull()
    const lane = view.container.querySelector('[data-presented-files-row]')
    if (!(lane instanceof HTMLElement)) throw new Error('presented lane missing')
    expect(within(lane).getAllByRole('button')).toHaveLength(2)

    const chip = view.getByRole('button', { name: '打开 out/report.pdf' })
    expect(chip.textContent).toBe('report.pdf')
    expect(chip.getAttribute('title')).toBe('out/report.pdf — 最终报告')
    expect(view.getByRole('button', { name: '打开 out/data.csv' }).getAttribute('title')).toBe('out/data.csv')
    fireEvent.click(chip)
    expect(openFile).toHaveBeenCalledWith('out/report.pdf')
  })
})

describe('edits behind the produced files', () => {
  const t = makeTranslate(zh)
  const capability: Pick<ProducedFilesProps, 'isLoopback' | 'useHostDescription'> = {
    isLoopback: false,
    useHostDescription: selector => selector({ bootId: 'test-boot' as never, version: 'test', cwd: '/workspace', attachedSessions: 1, canOpenPath: false }),
  }
  const file = (path: string, count: number): FileEdits => ({
    path,
    edits: Array.from({ length: count }, (_, index) => ({ seq: index + 2, path, callId: `${path}#${index + 1}` })),
  })

  it('renders only the partial note for a turn whose records are only partly loaded', () => {
    const view = render(
      <ProducedFiles
        matched={{ produced: [], presented: [], edits: [], partial: true }}
        openFile={vi.fn()} revealCall={() => true} sessionId={SID} openDocument={() => false}
        {...capability} t={t}
      />,
    )
    expect(view.container.querySelector('[data-turn-edits-partial]')?.textContent)
      .toBe('本轮较早的记录未加载，文件修改统计不完整')
    expect(view.container.querySelector('[data-turn-edits]')).toBeNull()
  })

  it('keeps the edits collapsed until opened, then lists each file with its numbered edits', () => {
    const revealCall = vi.fn<(callId: string) => boolean>(() => true)
    const openFile = vi.fn<(path: string) => void>()
    const view = render(
      <ProducedFiles
        matched={{ produced: ['src/a.ts', 'src/b.ts'], presented: [], edits: [file('src/a.ts', 3), file('src/b.ts', 1)], partial: false }}
        openFile={openFile} revealCall={revealCall} sessionId={SID} openDocument={() => false}
        {...capability} t={t}
      />,
    )
    const toggle = view.getByRole('button', { name: '编辑 4 次 · 2 个文件' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[data-turn-edits-file]')).toBeNull()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const rows = [...view.container.querySelectorAll<HTMLElement>('[data-turn-edits-file]')]
    expect(rows.map(row => row.getAttribute('data-turn-edits-file'))).toEqual(['src/a.ts', 'src/b.ts'])
    expect(within(rows[0]!).getByText('3 次')).toBeTruthy()
    expect(within(rows[0]!).getAllByRole('button', { name: /定位到 src\/a\.ts 的第 \d 次编辑/ })).toHaveLength(3)

    fireEvent.click(view.getByRole('button', { name: '定位到 src/a.ts 的第 2 次编辑' }))
    expect(revealCall).toHaveBeenCalledExactlyOnceWith('src/a.ts#2')
    expect(view.queryByRole('status')).toBeNull()
    fireEvent.click(within(rows[1]!).getByRole('button', { name: '打开 src/b.ts' }))
    expect(openFile).toHaveBeenCalledExactlyOnceWith('src/b.ts')
  })

  it('reveals files and edits one batch at a time', () => {
    const edits = [...Array.from({ length: FILE_BATCH + 2 }, (_, index) => file(`f${index}.ts`, 1)), file('many.ts', EDIT_BATCH + 3)]
    const view = render(
      <ProducedFiles
        matched={{ produced: [], presented: [], edits, partial: false }}
        openFile={vi.fn()} revealCall={() => true} sessionId={SID} openDocument={() => false}
        {...capability} t={t}
      />,
    )
    fireEvent.click(view.getByRole('button', { name: `编辑 ${FILE_BATCH + EDIT_BATCH + 5} 次 · ${FILE_BATCH + 3} 个文件` }))
    const rows = () => [...view.container.querySelectorAll('[data-turn-edits-file]')]
    expect(rows()).toHaveLength(FILE_BATCH)
    expect(view.getByRole('button', { name: '更多文件（3）' })).toBeTruthy()

    fireEvent.click(view.getByRole('button', { name: '更多文件（3）' }))
    expect(rows()).toHaveLength(FILE_BATCH + 3)
    expect(view.queryByRole('button', { name: /^更多文件/ })).toBeNull()

    const many = rows().at(-1) as HTMLElement
    expect(within(many).getAllByRole('button', { name: /定位到 many\.ts/ })).toHaveLength(EDIT_BATCH)
    fireEvent.click(within(many).getByRole('button', { name: '更多编辑（3）' }))
    expect(within(many).getAllByRole('button', { name: /定位到 many\.ts/ })).toHaveLength(EDIT_BATCH + 3)
    expect(within(many).queryByRole('button', { name: /^更多编辑/ })).toBeNull()
  })

  it('reports an edit the chat view cannot locate and clears the note on the next success', () => {
    const revealCall = vi.fn<(callId: string) => boolean>().mockReturnValueOnce(false).mockReturnValueOnce(true)
    const view = render(
      <TurnEdits edits={[file('a.ts', 2)]} open={vi.fn()} revealCall={revealCall} t={makeTranslate(en)} />,
    )
    fireEvent.click(view.getByRole('button', { name: 'Edits: 2 · Files: 1' }))
    fireEvent.click(view.getByRole('button', { name: 'Locate edit 1 of a.ts' }))
    expect(view.getByRole('status').textContent).toBe('That edit is not in the current view')
    fireEvent.click(view.getByRole('button', { name: 'Locate edit 2 of a.ts' }))
    expect(view.queryByRole('status')).toBeNull()
    expect(revealCall).toHaveBeenNthCalledWith(1, 'a.ts#1')
    expect(revealCall).toHaveBeenNthCalledWith(2, 'a.ts#2')
  })
})

describe('deliverablesFileMentions resolver', () => {
  const label = (path: string) => `打开 ${path}`

  it('resolves exact paths and unique basenames; ambiguity and unknowns stay unresolved', () => {
    const opened: string[] = []
    const resolver = deliverablesFileMentions(
      ['out/index.html', 'a/style.css', 'b/style.css'],
      (path) => { opened.push(path) },
      label,
    )
    // Unique basename resolves to its full path; the full path rides title.
    const byBasename = resolver.resolve('index.html')
    expect(byBasename?.label).toBe('打开 out/index.html')
    expect(byBasename?.title).toBe('out/index.html')
    byBasename?.open()
    expect(opened).toEqual(['out/index.html'])
    // An exact path resolves even when its basename is ambiguous.
    const exact = resolver.resolve('a/style.css')
    expect(exact?.title).toBe('a/style.css')
    // A basename two paths share stays unresolved rather than guessing,
    // and so does a token naming nothing the turn wrote.
    expect(resolver.resolve('style.css')).toBeUndefined()
    expect(resolver.resolve('notes.md')).toBeUndefined()
    expect(basename('a\\b\\c.txt')).toBe('c.txt')
  })
})

describe('package shells', () => {
  it('the invariant companion registers ownership', async () => {
    const registered: string[] = []
    const ctx = new Context()
    ctx.provide('invariants')
    ctx.set('invariants', {
      register: (pkg: string) => { registered.push(pkg); return () => {} },
    } as never)
    const dispose = await applyInvariant(ctx)
    expect(registered).toEqual(['@deepseek-ai/dsh-client-ui-deliverables'])
    expect(dispose).toBeTypeOf('function')
  })
})

describe('plugin registration', () => {
  it('registers the tail entry and fiber disposal removes it', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    await ctx.plugin(ConversationEventRegistry).await()
    // The owning view's child declaration, stood up by a bench root entry.
    ctx.slots.register({
      name: 'root',
      children: { 'conversation.chat.turnTail': { kind: 'chain', scope: 'session' } },
    } as never, () => null)
    const hostDescription = { getSnapshot: () => undefined, subscribe: () => () => {} }
    ctx.provide('connection', {
      api: { settings: {} },
      isLoopback: false,
      hostDescription,
    } as never)
    // ui-theme's Appearance row binds a durable scope through these two.
    ctx.provide('remote', { $on: () => () => {} } as never)
    ctx.provide('settingsScope', { bind: () => stubSettingsScope().scope } as never)
    await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()

    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    const [entry] = ctx.slots.entries('conversation.chat.turnTail')
    expect(entry).toBeDefined()
    const face = entry?.inject?.() as unknown as ProducedFilesInjected
    expect(face).toMatchObject({ isLoopback: false, hooks: { hostDescription } })
    // Without the workbench plugin no document view exists: the face declines
    // and never runs the requester's fallback itself.
    const fallback = vi.fn()
    expect(face.openDocument(SID, 'site/report.html', fallback)).toBe(false)
    expect(fallback).not.toHaveBeenCalled()

    // The prose face is live while the plugin is: a produced turn yields a
    // resolver whose matches open through the owner-supplied opener.
    const opened: string[] = []
    const owner = tailOwner(
      produced([2, 'site/report.html']),
      3,
      (path) => { opened.push(path) },
    )
    const service = (ctx as unknown as { get(name: string): ChatFileMentions | undefined }).get('chatFileMentions')
    const mentions = service?.forClosing(owner)
    mentions?.resolve('report.html')?.open()
    expect(opened).toEqual(['site/report.html'])
    // A declaration-only turn claims the same prose vocabulary over its
    // presented paths.
    const declared = tailOwner(
      { produced: [], presented: [{ seq: 2, index: 0, path: 'final/report.md' }] },
      3,
      (path) => { opened.push(path) },
    )
    service?.forClosing(declared)?.resolve('report.md')?.open()
    expect(opened).toEqual(['site/report.html', 'final/report.md'])
    // A turn that produced nothing yields no vocabulary at all.
    expect(service?.forClosing(tailOwner(undefined, 2))).toBeUndefined()
    // A partly loaded turn owns no complete mention vocabulary.
    expect(service?.forClosing(tailOwner(produced([1, 'a.ts']), 2, () => {}, 1, 'unknown'))).toBeUndefined()

    await fiber.dispose()
    expect(ctx.slots.entries('conversation.chat.turnTail')).toHaveLength(0)
    // Fiber teardown retracts the service: the consumer's ctx.get sees the off state.
    expect((ctx as unknown as { get(name: string): unknown }).get('chatFileMentions')).toBeUndefined()
  })

  it('hands produced-file opens to the composed document view, the Host opener answering a decline', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    await ctx.plugin(ConversationEventRegistry).await()
    ctx.slots.register({
      name: 'root',
      children: { 'conversation.chat.turnTail': { kind: 'chain', scope: 'session' } },
    } as never, () => null)
    const hostDescription = { getSnapshot: () => undefined, subscribe: () => () => {} }
    ctx.provide('connection', { api: { settings: {} }, isLoopback: true, hostDescription } as never)
    ctx.provide('remote', { $on: () => () => {} } as never)
    ctx.provide('settingsScope', { bind: () => stubSettingsScope().scope } as never)
    const documentOpen = vi.fn<ChatDocumentOpener['open']>(() => true)
    ctx.provide('chatDocumentOpener', { open: documentOpen })
    await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    const face = ctx.slots.entries('conversation.chat.turnTail')[0]!.inject?.() as unknown as ProducedFilesInjected
    const fallback = vi.fn()
    expect(face.openDocument(SID, 'deep/a.html', fallback)).toBe(true)
    // The service is read at click time, so composing the workbench in or out
    // takes effect without re-registering the row.
    expect(documentOpen).toHaveBeenCalledWith(SID, 'deep/a.html', fallback)

    // The prose links ride the same route: the mention asks the document view
    // for the closing Session's file and keeps the Host opener for a decline.
    const service = (ctx as unknown as { get(name: string): ChatFileMentions | undefined }).get('chatFileMentions')
    const hostOpen = vi.fn<(path: string) => void>()
    const resolver = service?.forClosing(tailOwner(produced([2, 'site/report.html']), 3, hostOpen))
    resolver?.resolve('report.html')?.open()
    expect(documentOpen).toHaveBeenLastCalledWith(SID, 'site/report.html', expect.any(Function))
    expect(hostOpen).not.toHaveBeenCalled()
    // A file the view took but cannot show comes back to the Host opener.
    documentOpen.mock.calls.at(-1)![2]()
    expect(hostOpen).toHaveBeenCalledOnce()
    expect(hostOpen).toHaveBeenCalledWith('site/report.html')
    hostOpen.mockClear()
    documentOpen.mockReturnValueOnce(false)
    resolver?.resolve('site/report.html')?.open()
    expect(hostOpen).toHaveBeenCalledOnce()
    expect(hostOpen).toHaveBeenCalledWith('site/report.html')

    await fiber.dispose()
  })
})
