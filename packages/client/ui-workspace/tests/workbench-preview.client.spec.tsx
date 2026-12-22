// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createContextMenuBindings } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/trigger.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { TabStrip, WorkbenchPreview } from '../src/client/WorkbenchPreview.tsx'
import type { WorkspaceDocumentProps } from '../src/client/WorkspaceDocument.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

const t: WorkspaceDocumentProps['t'] = makeTranslate(zh, commonZh)
const htmlTab = { id: 'page', path: 'page.html', title: 'page.html', kind: 'html' as const, loading: false, content: '<h1>frame body</h1>' }

function previewProps(overrides: Partial<Parameters<typeof WorkbenchPreview>[0]> = {}) {
  return {
    tab: htmlTab,
    t,
    onClose: vi.fn(),
    ...overrides,
  }
}

const frameKeyDown = (frame: HTMLIFrameElement, key: string, shiftKey = false): boolean => {
  const contentWindow = frame.contentWindow
  if (contentWindow === null) throw new Error('frame content window missing')
  return contentWindow.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, cancelable: true }))
}

describe('WorkbenchPreview frame focus fence', () => {
  it('dismisses on frame Escape, lets Tab follow the browser order, and binds only frames inside the panel', () => {
    const onDismiss = vi.fn()
    const view = render(<WorkbenchPreview {...previewProps({ onDismiss })} />)
    const frame = view.container.querySelector('iframe[title="page.html"]') as HTMLIFrameElement
    fireEvent.load(frame)

    expect(frameKeyDown(frame, 'a')).toBe(true)
    expect(onDismiss).not.toHaveBeenCalled()
    // The document view is no modal: Tab inside the frame follows the
    // browser's own order instead of being cycled inside the panel.
    expect(frameKeyDown(frame, 'Tab')).toBe(true)
    expect(frameKeyDown(frame, 'Tab', true)).toBe(true)
    expect(onDismiss).not.toHaveBeenCalled()

    fireEvent.load(frame)
    expect(frameKeyDown(frame, 'Escape')).toBe(false)
    expect(onDismiss).toHaveBeenCalledOnce()

    // A frame outside the panel is never bound: a late load after a move
    // leaves the frame's keys to the browser.
    document.body.append(frame)
    fireEvent.load(frame)
    expect(frameKeyDown(frame, 'Escape')).toBe(true)

    view.unmount()
    frameKeyDown(frame, 'Escape')
    expect(onDismiss).toHaveBeenCalledOnce()
    frame.remove()
  })

  it('lets a frame\'s Escape through to the browser when no dismiss is handed over', () => {
    // A kept-open document is no preview to dismiss: the frame keeps its own keys.
    const view = render(<WorkbenchPreview {...previewProps()} />)
    const frame = view.container.querySelector('iframe[title="page.html"]') as HTMLIFrameElement
    fireEvent.load(frame)
    // The key is neither prevented nor answered: the frame keeps it.
    expect(frameKeyDown(frame, 'Escape')).toBe(true)
    expect(frame.isConnected).toBe(true)
  })


  it('ignores frame keys of opaque or missing content windows', () => {
    const onDismiss = vi.fn()
    const view = render(<WorkbenchPreview {...previewProps({ onDismiss })} />)
    const frame = view.container.querySelector('iframe[title="page.html"]') as HTMLIFrameElement
    fireEvent.load(frame)
    expect(frameKeyDown(frame, 'Escape')).toBe(false)
    expect(onDismiss).toHaveBeenCalledOnce()
    view.unmount()

    const contentWindowGetter = vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get')
    const binding = render(<WorkbenchPreview {...previewProps({ onDismiss })} />)
    const boundFrame = binding.container.querySelector('iframe[title="page.html"]') as HTMLIFrameElement
    contentWindowGetter.mockReturnValue(null)
    fireEvent.load(boundFrame)

    contentWindowGetter.mockReturnValue({
      addEventListener() { throw new Error('opaque frame') },
    } as unknown as Window)
    fireEvent.load(boundFrame)
    expect(onDismiss).toHaveBeenCalledOnce()
    binding.unmount()
  })


  it('binds pdf frame keys after the object URL resolves', async () => {
    vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:manual'), revokeObjectURL: vi.fn() })
    const onDismiss = vi.fn()
    const pdfTab = {
      id: 'manual', path: 'manual.pdf', title: 'manual.pdf', kind: 'pdf' as const, loading: false,
      dataBase64: 'AA==', mediaType: 'application/pdf',
    }
    const view = render(<WorkbenchPreview {...previewProps({ tab: pdfTab, onDismiss })} />)
    const frame = await waitFor(() => {
      const element = view.container.querySelector('iframe[title="manual.pdf"]') as HTMLIFrameElement
      expect(element.getAttribute('src')).toBe('blob:manual')
      return element
    })
    fireEvent.load(frame)
    expect(frameKeyDown(frame, 'Escape')).toBe(false)
    expect(onDismiss).toHaveBeenCalledOnce()
  })
})

describe('WorkbenchPreview edit eligibility', () => {
  const seat = {
    workspaceId: 'ws', render: () => <div data-editor-occupant>editor</div>,
    isDirty: () => false, onDirtyChange: vi.fn(), onSaved: vi.fn(), onRequestClose: vi.fn(),
  }
  const notes = { id: 'file:notes.md', path: 'notes.md', title: 'notes.md', kind: 'text' as const, loading: false, content: 'x' }

  it('offers the Preview / Edit toggle to a document inside the Workspace and withholds it from an absolute path', () => {
    const inside = render(
      <WorkbenchPreview {...previewProps({ tab: notes, editor: seat, onModeChange: vi.fn() })} />,
    )
    expect(inside.getByRole('button', { name: '编辑' })).toBeTruthy()
    inside.unmount()
    const outside = { ...notes, id: 'file:/elsewhere/notes.md', path: '/elsewhere/notes.md' }
    const readOnly = render(
      <WorkbenchPreview {...previewProps({ tab: outside, editor: seat, onModeChange: vi.fn() })} />,
    )
    expect(readOnly.queryByRole('button', { name: '编辑' })).toBeNull()
    expect(readOnly.container.querySelector('[data-editor-occupant]')).toBeNull()
  })
})

describe('TabStrip', () => {
  const kept = { id: 'file:a.md', path: 'a.md', title: 'a.md', kind: 'markdown' as const, loading: false, pinned: true }
  const preview = { id: 'file:b.md', path: 'b.md', title: 'b.md', kind: 'markdown' as const, loading: false }
  /** The chip around one tab button: it carries the preview mark, the double-click, and the menu gestures. */
  const chipOf = (tab: HTMLElement): HTMLElement => tab.parentElement as HTMLElement

  it('marks a preview chip and leaves a kept-open chip plain, both selecting on click', () => {
    const onSelect = vi.fn()
    const onPin = vi.fn()
    const view = render(<TabStrip tabs={[kept, preview]} activeTabId="file:b.md" t={t} onSelect={onSelect} onPin={onPin} onClose={vi.fn()} />)
    const strip = view.getByRole('tablist', { name: '已打开的工作区文件' })
    const [keptTab, previewTab] = within(strip).getAllByRole('tab')
    expect(chipOf(keptTab!).hasAttribute('data-preview')).toBe(false)
    expect(chipOf(previewTab!).getAttribute('data-preview')).toBe('true')
    expect(previewTab!.getAttribute('aria-selected')).toBe('true')
    // Selecting is one click on either kind of chip.
    fireEvent.click(keptTab!)
    fireEvent.click(previewTab!)
    expect(onSelect.mock.calls).toEqual([['file:a.md'], ['file:b.md']])
    expect(onPin).not.toHaveBeenCalled()
  })

  it('keeps a preview chip open on a double-click, reporting the tab by id', () => {
    const onPin = vi.fn()
    const view = render(<TabStrip tabs={[kept, preview]} activeTabId="file:b.md" t={t} onSelect={vi.fn()} onPin={onPin} onClose={vi.fn()} />)
    const [, previewTab] = within(view.getByRole('tablist')).getAllByRole('tab')
    fireEvent.doubleClick(chipOf(previewTab!))
    expect(onPin).toHaveBeenCalledOnce()
    expect(onPin).toHaveBeenCalledWith('file:b.md')
    fireEvent.doubleClick(chipOf(within(view.getByRole('tablist')).getByRole('tab', { name: 'a.md' })))
    expect(onPin).toHaveBeenLastCalledWith('file:a.md')
  })

  it('binds each chip to the context menu with its tab target under a Session and the menu plugin', () => {
    const opened: { target: unknown; point: { x: number; y: number } }[] = []
    const menu = createContextMenuBindings((target, point) => { opened.push({ target, point }) }, () => true)
    const view = render(
      <TabStrip tabs={[kept, preview]} activeTabId="file:b.md" sessionId={'s-a' as never} menu={menu} t={t} onSelect={vi.fn()} onPin={vi.fn()} onClose={vi.fn()} />,
    )
    const [keptTab, previewTab] = within(view.getByRole('tablist')).getAllByRole('tab')
    // Right-click and the menu key both address the tab, carrying its id,
    // its file, and whether it is still a preview.
    fireEvent.contextMenu(chipOf(keptTab!), { clientX: 10, clientY: 20 })
    expect(opened).toEqual([{
      target: { kind: 'workbenchTab', value: { sessionId: 's-a', tabId: 'file:a.md', path: 'a.md', preview: false } },
      point: { x: 10, y: 20 },
    }])
    fireEvent.keyDown(chipOf(previewTab!), { key: 'ContextMenu' })
    expect(opened[1]?.target).toEqual({
      kind: 'workbenchTab', value: { sessionId: 's-a', tabId: 'file:b.md', path: 'b.md', preview: true },
    })
  })

  it('binds no menu without the plugin\'s bindings, or without a Session to address', () => {
    const opened: { target: unknown }[] = []
    const menu = createContextMenuBindings((target) => { opened.push({ target }) }, () => true)
    const props = { tabs: [kept, preview], activeTabId: 'file:b.md' as string, t, onSelect: vi.fn(), onPin: vi.fn(), onClose: vi.fn() }
    const view = render(<TabStrip {...props} sessionId={'s-a' as never} />)
    const [, previewTab] = within(view.getByRole('tablist')).getAllByRole('tab')
    fireEvent.contextMenu(chipOf(previewTab!), { clientX: 1, clientY: 2 })
    fireEvent.keyDown(chipOf(previewTab!), { key: 'ContextMenu' })
    // With the plugin but no Session, the chip keeps only its clicks.
    view.rerender(<TabStrip {...props} menu={menu} />)
    fireEvent.contextMenu(chipOf(previewTab!), { clientX: 1, clientY: 2 })
    fireEvent.keyDown(chipOf(previewTab!), { key: 'ContextMenu' })
    fireEvent.click(previewTab!)
    expect(opened).toEqual([])
    expect(props.onSelect).toHaveBeenCalledWith('file:b.md')
  })
})

describe('WorkbenchPreview focus management', () => {
  it('focuses its first control on mount and ignores non-Escape keys', async () => {
    const onDismiss = vi.fn()
    const view = render(<WorkbenchPreview {...previewProps({ onDismiss })} />)
    await waitFor(() => { expect(document.activeElement).toBe(view.getByRole('button', { name: '关闭此文件' })) })

    fireEvent.keyDown(window, { key: 'a' })
    expect(onDismiss).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onDismiss).toHaveBeenCalledOnce()
  })

  it('parks focus on the first visible focusable outside the panel at unmount, skipping hidden, inert, and aria-hidden elements', async () => {
    const make = (attributes: Record<string, string>): HTMLButtonElement => {
      const element = document.createElement('button')
      element.type = 'button'
      for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value)
      document.body.append(element)
      return element
    }
    const hidden = make({ hidden: '' })
    const ariaHidden = make({ 'aria-hidden': 'true' })
    const displayNone = make({})
    displayNone.style.display = 'none'
    const inert = make({ inert: '' })
    const visibilityHidden = make({})
    visibilityHidden.style.visibility = 'hidden'
    const reachable = make({})

    const view = render(<WorkbenchPreview {...previewProps()} />)
    await waitFor(() => { expect(view.getByRole('region', { name: '工作区文件预览' })).toBeTruthy() })
    view.unmount()
    expect(document.activeElement).toBe(reachable)
    for (const element of [hidden, ariaHidden, displayNone, inert, visibilityHidden, reachable]) element.remove()
  })

  it('leaves focus alone at unmount while it sits on a mounted element outside the panel', async () => {
    const outside = document.createElement('button')
    outside.type = 'button'
    document.body.append(outside)

    const view = render(<WorkbenchPreview {...previewProps()} />)
    await waitFor(() => { expect(view.getByRole('region', { name: '工作区文件预览' })).toBeTruthy() })
    outside.focus()
    view.unmount()
    expect(document.activeElement).toBe(outside)

    // The same for a document that reports no focused element at all.
    const activeElementDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'activeElement')
    expect(activeElementDescriptor).toBeDefined()
    Object.defineProperty(document, 'activeElement', { ...activeElementDescriptor!, get: () => null, configurable: true })
    const second = render(<WorkbenchPreview {...previewProps()} />)
    delete (document as { activeElement?: unknown }).activeElement
    await waitFor(() => { expect(second.getByRole('region', { name: '工作区文件预览' })).toBeTruthy() })
    second.unmount()
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('owns no Escape while the directory stands in for the document', async () => {
    const onDismiss = vi.fn()
    const view = render(<WorkbenchPreview {...previewProps({ onDismiss, hidden: true })} />)
    // Hidden, the surface is out of the accessibility tree and of the key
    // route alike.
    expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull()
    expect(view.container.querySelector('[data-preview-host]')?.hasAttribute('hidden')).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onDismiss).not.toHaveBeenCalled()
  })
})

describe('WorkbenchPreview encoding surface', () => {
  const gbkTab = {
    id: 'file:a/legacy.txt', path: 'a/legacy.txt', title: 'legacy.txt', kind: 'code' as const, loading: false,
    content: '第一行\n', encoding: 'gb18030', encodingSource: 'host' as const, bom: false, eol: 'LF' as const,
  }

  it('shows a text encoding label with BOM and eol facts, not only color', () => {
    const view = render(<WorkbenchPreview {...previewProps({ tab: gbkTab })} />)
    expect(view.getByText(/gb18030/)).toBeTruthy()
    expect(view.getByText(/LF/)).toBeTruthy()
  })

  it('appends the BOM fact to the encoding label only for a BOM file', () => {
    const view = render(<WorkbenchPreview {...previewProps({ tab: gbkTab })} />)
    expect(view.queryByText(/BOM/)).toBeNull()
    view.rerender(
      <WorkbenchPreview {...previewProps({ tab: { ...gbkTab, encoding: 'utf-8', bom: true } })} />,
    )
    expect(view.getByText(/utf-8 · BOM · LF/)).toBeTruthy()
  })

  it('offers reopen-with-encoding and forwards the selected encoding', () => {
    const onReopenEncoding = vi.fn()
    const view = render(
      <WorkbenchPreview
        {...previewProps({ tab: gbkTab })}
        onReopenEncoding={onReopenEncoding}
      />,
    )
    const select = view.getByRole('combobox', { name: '以指定编码重新打开' }) as HTMLSelectElement
    expect(select.value).toBe('')
    fireEvent.change(select, { target: { value: 'big5' } })
    expect(onReopenEncoding).toHaveBeenCalledWith('a/legacy.txt', 'big5')
    fireEvent.change(select, { target: { value: '' } })
    expect(onReopenEncoding).toHaveBeenLastCalledWith('a/legacy.txt', undefined)
  })

  it('keeps the explicit selection marked after reopening explicitly', () => {
    const explicitTab = { ...gbkTab, encoding: 'big5', encodingSource: 'explicit' as const }
    const view = render(
      <WorkbenchPreview
        {...previewProps({ tab: explicitTab })}
        onReopenEncoding={vi.fn()}
      />,
    )
    const select = view.getByRole('combobox', { name: '以指定编码重新打开' }) as HTMLSelectElement
    expect(select.value).toBe('big5')
  })

  it('hides the selector when no reopen callback is provided', () => {
    const view = render(<WorkbenchPreview {...previewProps({ tab: gbkTab })} />)
    expect(view.queryByRole('combobox')).toBeNull()
  })
})

describe('WorkbenchPreview YAML front matter', () => {
  const markdownTab = (content: string) => ({
    id: 'file:SKILL.md', path: 'SKILL.md', title: 'SKILL.md', kind: 'markdown' as const, loading: false, content,
  })
  const skill = [
    '---',
    'name: skill-creator',
    'description: >-',
    '  Create new skills, and improve',
    '  existing ones.',
    'metadata:',
    '  version: 2.1.0',
    '  author: Ada',
    'allowed-tools:',
    '  - Read',
    '  - Grep',
    '---',
    '# Skill Creator',
    '',
    'A skill for creating new skills.',
    '',
  ].join('\n')

  it('renders leading YAML front matter as a key/value table above the Markdown body', () => {
    const view = render(<WorkbenchPreview {...previewProps({ tab: markdownTab(skill) })} />)
    // The outer table is the one holding the top-level keys; nested values are tables of their own.
    const frontMatter = view.getByRole('rowheader', { name: 'name' }).closest('table') as HTMLTableElement
    expect(within(frontMatter).getAllByRole('rowheader').map(header => header.textContent)).toEqual([
      'name', 'description', 'metadata', 'allowed-tools',
    ])
    const name = within(frontMatter).getByRole('rowheader', { name: 'name' })
    expect(name.nextElementSibling?.textContent).toBe('skill-creator')
    expect(within(frontMatter).getByRole('rowheader', { name: 'description' }).nextElementSibling?.textContent)
      .toBe('Create new skills, and improve existing ones.')

    // A nested map is a table with its keys as the header row; a list is one row of cells.
    const metadata = within(frontMatter).getByRole('rowheader', { name: 'metadata' }).nextElementSibling as HTMLElement
    const metadataTable = within(metadata).getByRole('table')
    expect(within(metadataTable).getAllByRole('columnheader').map(header => header.textContent)).toEqual(['version', 'author'])
    expect(within(metadataTable).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['2.1.0', 'Ada'])
    const tools = within(frontMatter).getByRole('rowheader', { name: 'allowed-tools' }).nextElementSibling as HTMLElement
    expect(within(tools).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['Read', 'Grep'])

    // The body follows the table, and nothing of the block reaches the Markdown renderer.
    const heading = view.getByRole('heading', { level: 1, name: 'Skill Creator' })
    expect(frontMatter.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(view.queryByRole('separator')).toBeNull()
    expect(view.queryByRole('heading', { level: 2 })).toBeNull()
  })

  it('renders lists and nested maps as nested tables and scalars as their text', () => {
    const content = [
      '---',
      'version: 2',
      'draft: false',
      'release:',
      'readme: |',
      '  line one',
      '  line two',
      'authors:',
      '  - name: Ada',
      '    role: author',
      '  - name: Grace',
      'matrix: [[a, b], [c]]',
      'tags: []',
      'notes: {}',
      '---',
      '# Body',
    ].join('\n')
    const view = render(<WorkbenchPreview {...previewProps({ tab: markdownTab(content) })} />)
    const frontMatter = view.getByRole('rowheader', { name: 'version' }).closest('table') as HTMLElement
    const cell = (key: string): HTMLElement => within(frontMatter).getByRole('rowheader', { name: key }).nextElementSibling as HTMLElement
    const innerTable = (of: HTMLElement): HTMLElement => of.querySelector('table') as HTMLElement
    const headers = (table: HTMLElement) => [...table.querySelectorAll<HTMLElement>(':scope > thead > tr > th')].map(th => th.textContent)
    const cells = (table: HTMLElement) => [...table.querySelectorAll<HTMLElement>(':scope > tbody > tr > td')]

    expect(cell('version').textContent).toBe('2')
    expect(cell('draft').textContent).toBe('false')
    expect(cell('release').textContent).toBe('')
    // A literal block scalar keeps the line breaks its author wrote.
    expect(cell('readme').textContent).toBe('line one\nline two\n')
    expect(headers(innerTable(cell('tags')))).toEqual([])
    expect(cells(innerTable(cell('tags')))).toEqual([])
    expect(headers(innerTable(cell('notes')))).toEqual([])
    expect(cells(innerTable(cell('notes')))).toEqual([])

    // A list of maps is one row whose cells each hold a map table; a map
    // with fewer keys than its sibling keeps its own shape.
    const authors = cells(innerTable(cell('authors'))).map(innerTable)
    expect(authors.map(headers)).toEqual([['name', 'role'], ['name']])
    expect(authors.map(author => cells(author).map(td => td.textContent))).toEqual([['Ada', 'author'], ['Grace']])
    const matrix = cells(innerTable(cell('matrix'))).map(innerTable)
    expect(matrix.map(row => cells(row).map(td => td.textContent))).toEqual([['a', 'b'], ['c']])
    expect(view.getByRole('heading', { level: 1, name: 'Body' })).toBeTruthy()
  })

  it('leaves a document without a mapping front matter to the Markdown renderer', () => {
    for (const content of [
      '---\nSome prose under a rule\n---\nmore prose\n',
      '---\nname: one\nname: two\n---\n# Duplicate keys\n',
      '---\n- one\n- two\n---\n# A sequence\n',
      '---\nname: unterminated\n# No closing delimiter\n',
      '\n---\nname: after-a-blank-line\n---\n# Indented block\n',
      'Intro\n\n---\n\nname: not-at-the-top\n',
    ]) {
      const view = render(<WorkbenchPreview {...previewProps({ tab: markdownTab(content) })} />)
      expect(view.queryByRole('table')).toBeNull()
      view.unmount()
    }
  })
})
