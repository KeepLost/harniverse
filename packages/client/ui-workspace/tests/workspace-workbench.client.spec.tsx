// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import type {
  SessionId, SessionListState, WorkspaceFileEntry, WorkspaceFileWatch, WorkspaceFileWatchFrame,
  WorkspaceId, WorkspaceListState, WorkspaceView,
} from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createContextMenuBindings } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/trigger.ts'
import type { ContextMenuBindings, UseContextMenu } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import {
  ChangesPanel, DirectoryChildren, globPatterns, SearchPanel, WorkspaceWorkbench,
} from '../src/client/WorkspaceWorkbench.tsx'
import { CsvTable, DiffPreview, FilePreview, TabStrip, WorkbenchPreview } from '../src/client/WorkbenchPreview.tsx'
import { parseCsvPreview, previewType } from '../src/client/preview-kind.ts'
import { WorkspaceWorkbenchButton } from '../src/client/WorkspaceWorkbenchButton.tsx'
import type {
  WorkbenchDocumentRequest, WorkbenchRenameRequest, WorkbenchTabActionRequest, WorkspaceWorkbenchProps,
} from '../src/client/contract/slots.ts'
import { zh } from '../src/client/locales.ts'
import { createWorkspaceWorkbenchStore, type WorkbenchCommitFiles, type WorkbenchTab } from '../src/client/stores.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const t: WorkspaceWorkbenchProps['t'] = makeTranslate(zh, commonZh)
const sid = (value: string) => value as SessionId
const wid = (value: string) => value as WorkspaceId

/** A column at least the split width wide: the directory shows beside the document. */
const WIDE_WIDTH = 760
/** A column below the split width: the directory or the document, never both. */
const NARROW_WIDTH = 400

/** SnapshotSelectorHook stub over a fixed capability value. */
const capabilityHook = (enabled: boolean) => <S,>(select: (capable: boolean) => S): S => select(enabled)

/** One programmable watch subscription's pending frames and wake callback. */
interface WatchQueue {
  frames: WorkspaceFileWatchFrame[]
  error: unknown
  done: boolean
  wake: (() => void) | undefined
}

/** Programmable watch subscription: the case pushes frames or fails the stream. */
class WatchChannel {
  /** Every opened subscription's abort signal, in open order. */
  readonly signals: AbortSignal[] = []
  private readonly queues: WatchQueue[] = []
  /** When set, every opened subscription fails with it on its first pull. */
  autoFail: unknown

  /** The watchFiles face member the workbench consumes. */
  readonly watch: WorkspaceFileWatch = (_workspaceId, _path, signal) => {
    const entry: WatchQueue = { frames: [], error: undefined, done: false, wake: undefined }
    this.signals.push(signal)
    this.queues.push(entry)
    if (this.autoFail !== undefined) {
      entry.error = this.autoFail
      entry.done = true
    }
    signal.addEventListener('abort', () => {
      entry.done = true
      entry.wake?.()
    }, { once: true })
    return this.streamOf(entry)
  }

  /** Push one frame to the most recently opened subscription. */
  emit(frame: WorkspaceFileWatchFrame): void {
    const entry = this.queues.at(-1)
    if (entry === undefined) throw new Error('no open watch subscription')
    entry.frames.push(frame)
    entry.wake?.()
  }

  /** Fail the most recently opened subscription. */
  fail(error: unknown): void {
    const entry = this.queues.at(-1)
    if (entry === undefined) throw new Error('no open watch subscription')
    entry.error = error
    entry.done = true
    entry.wake?.()
  }

  private async *streamOf(entry: WatchQueue): AsyncGenerator<WorkspaceFileWatchFrame> {
    while (true) {
      const next = entry.frames.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      if (entry.done) {
        if (entry.error !== undefined) throw entry.error
        return
      }
      await new Promise<void>((resolve) => { entry.wake = resolve })
      entry.wake = undefined
    }
  }
}

function workspace(id: string, sessionId: string): WorkspaceView {
  return {
    workspaceId: wid(id), path: `/projects/${id}`, title: id.toUpperCase(), sessionIds: [sid(sessionId)],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

/** A rootless linear-history commit whose hash encodes its index. */
function historyCommit(index: number) {
  return {
    hash: String(index).padStart(40, '0'), shortHash: String(index).padStart(7, '0'),
    authorName: 'A', authorEmail: 'a@example.invalid', authoredAt: '2026-10-14T08:00:00.000Z',
    subject: `c${String(index)}`, parents: [], refs: [],
  }
}

/**
 * Record every strip `scrollTo` as [left, inline `scroll-behavior`]: `auto`
 * marks the one-shot jump, empty the stylesheet's glide. The stub applies the
 * offset to `scrollLeft` as a browser would, so a later visibility check reads
 * it back.
 */
function stubStripScrollTo(): { writes: (readonly [number | undefined, string])[]; restore: () => void } {
  const writes: (readonly [number | undefined, string])[] = []
  Object.defineProperty(Element.prototype, 'scrollTo', {
    configurable: true,
    writable: true,
    value(this: Element, options: ScrollToOptions) {
      writes.push([options.left, (this as HTMLElement).style.scrollBehavior])
      this.scrollLeft = options.left ?? 0
    },
  })
  return { writes, restore: () => { Reflect.deleteProperty(Element.prototype, 'scrollTo') } }
}

/**
 * Lay the strip out synthetically: the strip window spans 300px over 900px of
 * chips, each 140 wide at 150px intervals, so the third chip onward sits past
 * the right edge. `afterEach`'s `vi.restoreAllMocks()` restores the accessors.
 */
function stubStripGeometry(): void {
  const chipIndex = (element: HTMLElement): number => Number(element.id.slice('workspace-workbench-tab-'.length))
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('role') === 'tablist' ? 300 : 0
  })
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('role') === 'tablist' ? 900 : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('role') === 'tab' ? chipIndex(this) * 150 : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('role') === 'tab' ? 140 : 0
  })
}

/** Six text tabs whose ids double as their chip positions under the stub above. */
function stripTabs() {
  return ['0', '1', '2', '3', '4', '5'].map(id => (
    { id, path: `f${id}.txt`, title: `F${id}`, kind: 'text' as const, loading: false }
  ))
}

type Services = Pick<WorkspaceWorkbenchProps,
  | 'listFiles' | 'searchFiles' | 'readFile' | 'readBinaryFile'
  | 'gitStatus' | 'gitCommits' | 'gitDiff' | 'gitCommitFiles' | 'gitCommitDiff'
  | 'createFile' | 'createDirectory' | 'renameEntry'
  | 'closeWorkbench' | 'openPath'>

type MountOptions = {
  current?: SessionId | undefined
  workspaces?: WorkspaceView[]
  baselinesReady?: boolean
  drawer?: boolean
  /** Whether the frame shows the workbench column (it keeps the entry mounted, inert, while closed). */
  open?: boolean
  /** Rendered column width in px; wide enough by default to show the directory beside the document. */
  width?: number
  section?: string
  store?: ReturnType<ReturnType<typeof createWorkspaceWorkbenchStore>['create']>
  initialSessions?: Record<string, { updatedAt?: number; running?: boolean }>
  canOpenPath?: boolean
  watchFiles?: WorkspaceFileWatch
  renderSlot?: WorkspaceWorkbenchProps['renderSlot']
  /** Whether the preview-document hole has an occupant (the editor plugin, in the shipped composition). */
  previewDocumentOccupied?: boolean
  /** Programmable factory renderer for the shared menu button. */
  renderFactorySlot?: WorkspaceWorkbenchProps['renderFactorySlot']
  /** The context-menu plugin's gesture bindings; absent leaves the rows without a menu. */
  menu?: ContextMenuBindings
  /** Whether the context-menu plugin's root seat is absent altogether, as in a composition without it. */
  withoutContextMenu?: boolean
  /** A rename request already waiting for the tree when it mounts. */
  pendingRename?: WorkbenchRenameRequest
  /** A document request already waiting for the tree when it mounts. */
  pendingDocument?: WorkbenchDocumentRequest
  /** A tab action already waiting for the workbench when it mounts. */
  pendingTabAction?: WorkbenchTabActionRequest
}

/** The mounted workbench plus the frame-side handles its entries report through. */
type MountedWorkbench = ReturnType<typeof mountWorkbench>

function mountWorkbench(overrides: Partial<Services> = {}, options: MountOptions = {}) {
  let current = 'current' in options ? options.current : sid('s-a')
  let section = options.section ?? 'files'
  const sections: string[] = []
  let open = options.open ?? true
  let width = options.width ?? WIDE_WIDTH
  let renameRequest: WorkbenchRenameRequest | null = options.pendingRename ?? null
  const clearRenameRequest = vi.fn(() => { renameRequest = null })
  let documentRequest: WorkbenchDocumentRequest | null = options.pendingDocument ?? null
  const clearDocumentRequest = vi.fn(() => { documentRequest = null })
  let tabActionRequest: WorkbenchTabActionRequest | null = options.pendingTabAction ?? null
  const clearTabActionRequest = vi.fn(() => { tabActionRequest = null })
  // The entry reports the column's open fact; the apply world's document
  // opener and the header button read it.
  const setWorkbenchOpen = vi.fn<(open: boolean) => void>()
  const workspaces = options.workspaces ?? [workspace('a', 's-a'), workspace('b', 's-b')]
  const sessions: SessionListState['byId'] = {
    [sid('s-a')]: { id: sid('s-a'), displayTitle: 'A', cwd: '/projects/a', running: false, blank: false, updatedAt: 1 },
    [sid('s-b')]: { id: sid('s-b'), displayTitle: 'B', cwd: '/projects/b', running: false, blank: false, updatedAt: 1 },
  }
  const instance = options.store ?? createWorkspaceWorkbenchStore().create()
  for (const [sessionId, patch] of Object.entries(options.initialSessions ?? {})) {
    const summary = sessions[sid(sessionId)]
    if (summary !== undefined) sessions[sid(sessionId)] = { ...summary, ...patch }
  }
  const canOpenPath = capabilityHook(options.canOpenPath ?? false)
  const bindings = options.menu
  const menuHook: UseContextMenu = bindings === undefined ? () => ({ getTriggerProps: () => ({}) }) : () => bindings
  const services: Services = {
    listFiles: vi.fn(async (_workspaceId: WorkspaceId, path?: string, _signal?: AbortSignal) => ({ path: path ?? '', entries: [], truncated: false })),
    searchFiles: vi.fn(async (
      _workspaceId: WorkspaceId, _query: string, _filters, _signal?: AbortSignal,
    ) => ({ entries: [], truncated: false })),
    readFile: vi.fn(async (_workspaceId: WorkspaceId, path: string, _opts?: { encoding?: string }, _signal?: AbortSignal) => ({ path, content: '', bytes: 0, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const })),
    readBinaryFile: vi.fn(async (_workspaceId: WorkspaceId, path: string, _signal?: AbortSignal) => ({ path, dataBase64: '', mediaType: 'image/png', bytes: 0 })),
    gitStatus: vi.fn(async () => ({ branch: null, upstream: null, ahead: null, behind: null, entries: [], truncated: false })),
    gitCommits: vi.fn(async (_workspaceId: WorkspaceId, _limit?: number, _signal?: AbortSignal) => ({ commits: [], truncated: false })),
    gitDiff: vi.fn(async (_workspaceId: WorkspaceId, _path?: string, _staged?: boolean, _signal?: AbortSignal) => ({ diff: '', truncated: false })),
    gitCommitFiles: vi.fn(async () => ({ files: [], truncated: false })),
    gitCommitDiff: vi.fn(async () => ({ diff: '', truncated: false })),
    createFile: vi.fn(async () => ({ ok: true as const, value: { created: true as const } })),
    createDirectory: vi.fn(async () => ({ ok: true as const, value: { created: true as const } })),
    renameEntry: vi.fn(async () => ({ ok: true as const, value: { renamed: true as const } })),
    closeWorkbench: vi.fn(),
    openPath: vi.fn(async (_path: string) => {}),
    ...overrides,
  }
  const workspaceState = (): WorkspaceListState => ({
    items: workspaces, archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
    baselinesReady: options.baselinesReady ?? true, recentWorkspaceId: workspaces[0]?.workspaceId,
  })
  const sessionState = (): SessionListState => ({
    ids: [sid('s-a'), sid('s-b')],
    byId: sessions,
    current, phase: 'ready', subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined, selectionSeq: 0,
  })
  function selectSection(next: string): void {
    section = next
    sections.push(next)
    view.rerender(element())
  }
  // The frame hands the entry its column facts and the seats the shell
  // binds; the document is the entry's own pane, so nothing else mounts.
  const element = () => (
    <WorkspaceWorkbench
      {...services}
      open={open}
      width={width}
      useSessions={selector => selector(sessionState())}
      useWorkspaces={selector => selector(workspaceState())}
      useContextMenu={options.withoutContextMenu === true ? undefined as unknown as UseContextMenu : menuHook}
      useStore={bindSnapshotSelector(instance)}
      actions={instance.actions}
      drawer={options.drawer ?? false}
      section={section}
      select={selectSection}
      request={undefined}
      renderSlot={options.renderSlot ?? (() => null)}
      renderFactorySlot={options.renderFactorySlot ?? (() => null)}
      useRenameRequest={selector => selector(renameRequest)}
      clearRenameRequest={clearRenameRequest}
      useDocumentRequest={selector => selector(documentRequest)}
      clearDocumentRequest={clearDocumentRequest}
      useTabActionRequest={selector => selector(tabActionRequest)}
      clearTabActionRequest={clearTabActionRequest}
      setWorkbenchOpen={setWorkbenchOpen}
      t={t}
      useCanOpenPath={canOpenPath}
      usePreviewDocumentOccupied={selector => selector(options.previewDocumentOccupied ?? true)}
      {...(options.watchFiles === undefined ? {} : { watchFiles: options.watchFiles })}
    />
  )
  const view = render(element())
  const rerender = (): void => { view.rerender(element()) }
  return {
    ...view,
    instance,
    services,
    setWorkbenchOpen,
    section: () => section,
    sections,
    selectSection,
    /** The entry menu's rename request, as the apply world would raise it. */
    requestRename(path: string, kind: 'file' | 'directory' = 'file') { renameRequest = { path, kind }; rerender() },
    clearRenameRequest,
    /** The document opener's request, as the apply world would raise it. */
    requestDocument(request: WorkbenchDocumentRequest) { documentRequest = request; rerender() },
    clearDocumentRequest,
    /** The tab menu's action, as the apply world would raise it. */
    requestTabAction(request: WorkbenchTabActionRequest) { tabActionRequest = request; rerender() },
    clearTabActionRequest,
    switchSession(next: string) { current = sid(next); rerender() },
    setDrawer(next: boolean) { options.drawer = next; rerender() },
    setWidth(next: number) { width = next; rerender() },
    setOpen(next: boolean) { open = next; rerender() },
    mutateSession(sessionId: string, patch: { updatedAt?: number; running?: boolean }) {
      const summary = sessions[sid(sessionId)]
      if (summary === undefined) throw new Error(`unknown session ${sessionId}`)
      sessions[sid(sessionId)] = { ...summary, ...patch }
      rerender()
    },
    bumpActivity(sessionId: string, updatedAt: number) { this.mutateSession(sessionId, { updatedAt }) },
    flipRunning(sessionId: string, running: boolean) { this.mutateSession(sessionId, { running }) },
  }
}

describe('workbench presentation units', () => {
  it('opens the workbench from the localized Session-header utility, pressed while the column shows', () => {
    const openWorkbench = vi.fn()
    // The header hole is session-scoped; the button reads none of the Session seats.
    const button = (open: boolean) => {
      type Props = Parameters<typeof WorkspaceWorkbenchButton>[0]
      const props = { openWorkbench, useWorkbenchOpen: capabilityHook(open), t } as unknown as Props
      return <WorkspaceWorkbenchButton {...props} />
    }
    const view = render(button(false))
    const control = view.getByRole('button', { name: '打开工作区工作台' })
    expect(control.getAttribute('aria-pressed')).toBe('false')
    expect(control.getAttribute('title')).toBe('打开工作区工作台')
    fireEvent.click(control)
    expect(openWorkbench).toHaveBeenCalledOnce()
    // The pressed state follows the column, not the click.
    view.rerender(button(true))
    expect(view.getByRole('button', { name: '打开工作区工作台' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('renders directory loading, errors, nested empty folders, unsupported entries, and truncation', () => {
    const onToggle = vi.fn()
    const onOpen = vi.fn()
    const onOpenExternal = vi.fn()
    const base = {
      path: '', depth: 0, activePath: 'NOTICE', t, onToggle, onOpen, onOpenExternal, onPin: vi.fn(),
      onCreateSubmit: vi.fn(), onCreateCancel: vi.fn(),
      expanded: { src: true }, canOpenPath: false,
    }
    const listing = { '': { entries: [], truncated: false, loading: false } }
    const createDraft = { directoryPath: '', mode: 'file' as const, busy: false }
    const draftView = render(<DirectoryChildren {...base} directories={listing} createDraft={createDraft} />)
    const draftInput = draftView.getByRole('textbox', { name: '新文件名' })
    fireEvent.change(draftInput, { target: { value: 'notes.md' } })
    // React delegates blur through a bubbling focusout; a plain blur never
    // reaches the root listener.
    fireEvent(draftInput, new FocusEvent('focusout', { bubbles: true }))
    expect(base.onCreateSubmit).toHaveBeenCalledWith('notes.md')
    fireEvent.change(draftInput, { target: { value: ' ' } })
    fireEvent.keyDown(draftInput, { key: 'Enter' })
    expect(base.onCreateCancel).toHaveBeenCalledOnce()
    draftView.rerender(<DirectoryChildren {...base} directories={listing} createDraft={{ ...createDraft, busy: true }} />)
    fireEvent.change(draftInput, { target: { value: 'x.md' } })
    fireEvent.keyDown(draftInput, { key: 'Enter' })
    expect(base.onCreateSubmit).toHaveBeenCalledOnce()
    draftView.rerender(<DirectoryChildren {...base} directories={listing} createDraft={createDraft} />)
    fireEvent.keyDown(draftInput, { key: 'a' })
    expect(base.onCreateCancel).toHaveBeenCalledOnce()
    fireEvent.keyDown(draftInput, { key: 'Escape' })
    expect(base.onCreateCancel).toHaveBeenCalledTimes(2)
    // A blur after the cancel does not submit: the input already stood down.
    fireEvent(draftInput, new FocusEvent('focusout', { bubbles: true }))
    expect(base.onCreateSubmit).toHaveBeenCalledOnce()
    draftView.unmount()
    const view = render(<DirectoryChildren {...base} directories={{ '': { entries: [], truncated: false, loading: true } }} />)
    expect(view.getByText('正在读取目录…')).toBeTruthy()
    view.rerender(<DirectoryChildren {...base} directories={{ '': { entries: [], truncated: false, loading: false, error: 'directory failed' } }} />)
    expect(view.getByText('directory failed')).toBeTruthy()
    view.rerender(<DirectoryChildren {...base} directories={{
      '': {
        entries: [
          { name: 'src', path: 'src', kind: 'directory' },
          { name: 'linked', path: 'linked', kind: 'symlink' },
          { name: 'NOTICE', path: 'NOTICE', kind: 'file' },
        ],
        truncated: true,
        loading: false,
      },
      src: { entries: [], truncated: false, loading: false },
    }} />)
    expect(view.getByText('此目录为空')).toBeTruthy()
    expect(view.getByText('目录内容已达到显示上限')).toBeTruthy()
    expect(view.getByTitle('符号链接和特殊文件不可预览')).toBeTruthy()
    const directory = view.getByRole('button', { name: /src/ })
    const activeFile = view.getByRole('button', { name: /NOTICE/ })
    expect(directory.getAttribute('aria-expanded')).toBe('true')
    expect(activeFile.getAttribute('aria-current')).toBe('page')
    expect(view.queryByRole('button', { name: '在默认应用中打开“NOTICE”' })).toBeNull()
    expect(view.queryByRole('button', { name: '在文件管理器中打开“src”' })).toBeNull()
    fireEvent.click(directory)
    fireEvent.click(activeFile)
    expect(onToggle).toHaveBeenCalledWith('src')
    expect(onOpen).toHaveBeenCalledWith({ name: 'NOTICE', path: 'NOTICE', kind: 'file' })
    expect(onOpenExternal).not.toHaveBeenCalled()
    // A double-click on a file row asks to keep its document open; a
    // directory row carries no such gesture.
    fireEvent.doubleClick(activeFile)
    fireEvent.doubleClick(directory)
    expect(base.onPin).toHaveBeenCalledOnce()
    expect(base.onPin).toHaveBeenCalledWith({ name: 'NOTICE', path: 'NOTICE', kind: 'file' })

    view.rerender(<DirectoryChildren {...base} canOpenPath directories={{
      '': { entries: [{ name: 'NOTICE', path: 'NOTICE', kind: 'file' }], truncated: false, loading: false },
    }} />)
    const openExternal = view.getByRole('button', { name: '在默认应用中打开“NOTICE”' })
    fireEvent.click(openExternal)
    expect(onOpenExternal).toHaveBeenCalledWith({ name: 'NOTICE', path: 'NOTICE', kind: 'file' })
    // A directory row opens in the file manager instead of an application.
    view.rerender(<DirectoryChildren {...base} canOpenPath directories={{
      '': { entries: [{ name: 'src', path: 'src', kind: 'directory' }], truncated: false, loading: false },
    }} />)
    fireEvent.click(view.getByRole('button', { name: '在文件管理器中打开“src”' }))
    expect(onOpenExternal).toHaveBeenCalledWith({ name: 'src', path: 'src', kind: 'directory' })
  })

  it('renders and drives search result, empty, error, loading, and truncation states', () => {
    const onQuery = vi.fn()
    const onInclude = vi.fn()
    const onExclude = vi.fn()
    const onToggleFilters = vi.fn()
    const onOpen = vi.fn()
    const common = {
      query: 'x', include: '', exclude: '', filtersOpen: false, entries: [], loading: true, truncated: false,
      t, onQuery, onInclude, onExclude, onToggleFilters, onOpen,
    }
    const view = render(<SearchPanel {...common} />)
    expect(view.getByText('正在搜索…')).toBeTruthy()
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'next' } })
    expect(onQuery).toHaveBeenCalledWith('next')
    fireEvent.click(view.getByRole('button', { name: '筛选范围' }))
    expect(onToggleFilters).toHaveBeenCalledOnce()
    view.rerender(<SearchPanel {...common} include="*.py" filtersOpen loading={false} />)
    fireEvent.change(view.getByLabelText('包含文件'), { target: { value: '*.ts' } })
    fireEvent.change(view.getByLabelText('排除文件'), { target: { value: 'dist/' } })
    expect(onInclude).toHaveBeenCalledWith('*.ts')
    expect(onExclude).toHaveBeenCalledWith('dist/')
    expect(view.getByRole('button', { name: '已筛选范围' }).getAttribute('data-active')).not.toBeNull()
    view.rerender(<SearchPanel {...common} loading={false} />)
    expect(view.getByText('没有匹配文件')).toBeTruthy()
    const entry: WorkspaceFileEntry = { name: 'x.ts', path: 'src/x.ts', kind: 'file' }
    view.rerender(<SearchPanel {...common} entries={[entry]} loading={false} truncated error="search failed" />)
    expect(view.getByText('search failed')).toBeTruthy()
    expect(view.getByText('搜索已达到上限，部分匹配文件可能未显示；请缩小搜索范围')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: /src\/x\.ts/ }))
    expect(onOpen).toHaveBeenCalledWith(entry)
  })

  it('renders and drives worktree, staged, untracked, empty, error, and truncated Git states', () => {
    const onArea = vi.fn()
    const onRefresh = vi.fn()
    const onOpenDiff = vi.fn()
    const onOpenFile = vi.fn()
    const common = {
      commits: [], commitFiles: {}, expandedCommits: {}, loading: false, truncated: false, historyTruncated: false, t, onArea, onRefresh,
      onOpenDiff, onOpenFile, onToggleCommit: vi.fn(), onOpenCommitDiff: vi.fn(), onLoadMore: vi.fn(),
      upstream: null, ahead: null, behind: null,
    }
    const modified = { path: 'tracked.ts', indexStatus: 'M', worktreeStatus: 'M' }
    const untracked = { path: 'new.ts', indexStatus: '?', worktreeStatus: '?' }
    const view = render(<ChangesPanel {...common} area="worktree" branch={null} statusEntries={[modified, untracked]} />)
    expect(view.getByText('Git 变更')).toBeTruthy()
    expect(view.getByRole('button', { name: '工作区' }).getAttribute('aria-pressed')).toBe('true')
    expect(view.getByRole('button', { name: '暂存区' }).getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(view.getByRole('button', { name: '工作区' }))
    fireEvent.click(view.getByRole('button', { name: '暂存区' }))
    fireEvent.click(view.getByRole('button', { name: '刷新 Git 变更' }))
    fireEvent.click(view.getByRole('button', { name: /tracked\.ts/ }))
    fireEvent.click(view.getByRole('button', { name: /new\.ts/ }))
    expect(onArea.mock.calls).toEqual([['worktree'], ['staged']])
    expect(onRefresh).toHaveBeenCalledOnce()
    expect(onOpenDiff).toHaveBeenCalledWith(modified)
    expect(onOpenFile).toHaveBeenCalledWith({ name: 'new.ts', path: 'new.ts', kind: 'file' })

    view.rerender(<ChangesPanel {...common} area="staged" branch="dev" statusEntries={[modified]} error="git failed" truncated upstream="origin/dev" ahead={2} behind={1} />)
    expect(view.getByText('分支 dev')).toBeTruthy()
    expect(view.getByText('↑2 ↓1')).toBeTruthy()
    expect(view.getByText('git failed')).toBeTruthy()
    expect(view.getByText('Git 结果已达到显示上限')).toBeTruthy()
    view.rerender(<ChangesPanel {...common} area="worktree" branch={null} statusEntries={[]} />)
    expect(view.getByText('没有变更')).toBeTruthy()
    // Behind-only divergence still reports, and an in-sync upstream stays silent.
    view.rerender(<ChangesPanel {...common} area="worktree" branch="dev" statusEntries={[]} upstream="origin/dev" ahead={0} behind={3} />)
    expect(view.getByText('↑0 ↓3')).toBeTruthy()
    view.rerender(<ChangesPanel {...common} area="worktree" branch="dev" statusEntries={[]} upstream="origin/dev" ahead={0} behind={0} />)
    expect(view.queryByText(/↑/)).toBeNull()
  })

  it('offers history paging until the hard cap and keeps completed history quiet', () => {
    const onLoadMore = vi.fn()
    const common = {
      area: 'worktree' as const, branch: 'dev', upstream: null, ahead: null, behind: null,
      statusEntries: [], commits: Array.from({ length: 50 }, (_, index) => historyCommit(index)),
      commitFiles: {}, expandedCommits: {}, loading: false, truncated: false, historyTruncated: true,
      t, onArea: vi.fn(), onRefresh: vi.fn(), onOpenDiff: vi.fn(), onOpenFile: vi.fn(),
      onToggleCommit: vi.fn(), onOpenCommitDiff: vi.fn(), onLoadMore,
    }
    const view = render(<ChangesPanel {...common} />)
    fireEvent.click(view.getByRole('button', { name: '加载更多历史' }))
    // One page beyond the 50 loaded commits.
    expect(onLoadMore).toHaveBeenCalledWith(100)
    view.rerender(<ChangesPanel {...common} loading />)
    expect(view.getByRole('button', { name: '加载更多历史' }).hasAttribute('disabled')).toBe(true)
    // At the window cap the control yields to the plain cap note.
    view.rerender(<ChangesPanel {...common} commits={Array.from({ length: 500 }, (_, index) => historyCommit(index))} />)
    expect(view.queryByRole('button', { name: '加载更多历史' })).toBeNull()
    expect(view.getByText('Git 结果已达到显示上限')).toBeTruthy()
    // A complete history renders neither the control nor the note.
    view.rerender(<ChangesPanel {...common} historyTruncated={false} />)
    expect(view.queryByRole('button', { name: '加载更多历史' })).toBeNull()
    expect(view.queryByText('Git 结果已达到显示上限')).toBeNull()
  })

  it('renders every graph connector geometry across a branching history', () => {
    const H = (letter: string): string => letter.repeat(40)
    const chain = (name: string, parents: string[]) => ({
      hash: H(name), shortHash: name.repeat(7), authorName: 'A', authorEmail: 'a@example.invalid',
      authoredAt: '2026-10-12T08:00:00.000Z', subject: name, parents: parents.map(H), refs: [],
    })
    // Covers straight pass-throughs, S-curve lane compaction, convergence
    // arcs, and merge-parent connectors: a first-parent line, a merge that
    // opens lanes between flowing lanes, and a fork that converges again.
    const commits = [
      chain('a', ['m', 'd']),
      chain('c', ['e']),
      chain('m', ['b', 'f']),
      chain('b', ['g']),
      chain('f', ['g']),
      chain('g', []),
    ]
    const view = render(
      <ChangesPanel
        area="worktree" branch="dev" upstream={null} ahead={null} behind={null} statusEntries={[]}
        commits={commits} commitFiles={{}} expandedCommits={{ [H('m')]: true }} loading={false} truncated={false} t={t}
        onArea={vi.fn()} onRefresh={vi.fn()} onOpenDiff={vi.fn()} onOpenFile={vi.fn()}
        onToggleCommit={vi.fn()} onOpenCommitDiff={vi.fn()} historyTruncated={false} onLoadMore={vi.fn()}
      />,
    )
    expect(view.container.querySelectorAll('svg path').length).toBeGreaterThan(0)
    for (const name of ['a', 'c', 'm', 'b', 'f', 'g']) expect(view.getByText(name, { exact: true })).toBeTruthy()
    // The expanded merge's lane gutter keeps every lane flowing with exactly
    // the first-parent lane emphasized.
    const gutterPaths = view.container.querySelectorAll('svg[preserveAspectRatio="none"] path')
    expect(gutterPaths).toHaveLength(4)
    expect(gutterPaths.length - view.container.querySelectorAll('svg[preserveAspectRatio="none"] path[data-emphasized]').length).toBe(3)
  })

  it('expands history commits, lists their changed files, and opens read-only commit diffs', () => {
    const onToggleCommit = vi.fn()
    const onOpenCommitDiff = vi.fn()
    const commit = {
      hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', shortHash: 'aaaaaaa', authorName: 'Ada',
      authorEmail: 'ada@example.invalid', authoredAt: '2026-10-12T08:00:00.000Z', subject: 'Add feature',
      parents: ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
      refs: [
        { kind: 'head' as const, name: 'HEAD', current: true },
        { kind: 'local' as const, name: 'dev', current: true },
        { kind: 'remote' as const, name: 'origin/dev', current: false },
        { kind: 'tag' as const, name: 'v1.0', current: false },
      ],
    }
    const view = render(
      <ChangesPanel
        area="worktree" branch="dev" upstream={null} ahead={null} behind={null} statusEntries={[]}
        commits={[commit]} commitFiles={{}} expandedCommits={{}} loading={false} truncated={false} t={t}
        onArea={vi.fn()} onRefresh={vi.fn()} onOpenDiff={vi.fn()} onOpenFile={vi.fn()}
        onToggleCommit={onToggleCommit} onOpenCommitDiff={onOpenCommitDiff} historyTruncated={false} onLoadMore={vi.fn()}
      />,
    )
    const row = view.getByRole('button', { name: /aaaaaaa/ })
    expect(row.getAttribute('aria-expanded')).toBe('false')
    expect(view.getByText('Add feature')).toBeTruthy()
    expect(view.getByText('HEAD')).toBeTruthy()
    expect(view.getByText('dev')).toBeTruthy()
    expect(view.getByText('origin/dev')).toBeTruthy()
    expect(view.getByText('v1.0')).toBeTruthy()
    fireEvent.click(row)
    expect(onToggleCommit).toHaveBeenCalledWith(commit.hash)

    const renamed = { path: 'renamed.ts', previousPath: 'old.ts', status: 'R' as const }
    view.rerender(
      <ChangesPanel
        area="worktree" branch="dev" upstream={null} ahead={null} behind={null} statusEntries={[]}
        commits={[commit]}
        commitFiles={{ [commit.hash]: { files: [renamed, { path: 'added.ts', status: 'A' as const }], truncated: true, loading: false } }}
        expandedCommits={{ [commit.hash]: true }} loading={false} truncated={false} t={t}
        onArea={vi.fn()} onRefresh={vi.fn()} onOpenDiff={vi.fn()} onOpenFile={vi.fn()}
        onToggleCommit={onToggleCommit} onOpenCommitDiff={onOpenCommitDiff} historyTruncated={false} onLoadMore={vi.fn()}
      />,
    )
    expect(view.getByText('<ada@example.invalid>')).toBeTruthy()
    expect(view.getByText(commit.hash)).toBeTruthy()
    expect(view.getByText('old.ts')).toBeTruthy()
    expect(view.getByText('变更文件已达到显示上限')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: /renamed\.ts/ }))
    expect(onOpenCommitDiff).toHaveBeenCalledWith(commit, renamed)

    // Loading, failed, and empty file listings each render their own state.
    const expanded = (files: Record<string, WorkbenchCommitFiles>) => (
      <ChangesPanel
        area="worktree" branch="dev" upstream={null} ahead={null} behind={null} statusEntries={[]}
        commits={[commit]} commitFiles={files} expandedCommits={{ [commit.hash]: true }} loading={false}
        truncated={false} t={t} onArea={vi.fn()} onRefresh={vi.fn()} onOpenDiff={vi.fn()} onOpenFile={vi.fn()}
        onToggleCommit={onToggleCommit} onOpenCommitDiff={onOpenCommitDiff} historyTruncated={false} onLoadMore={vi.fn()}
      />
    )
    view.rerender(expanded({}))
    expect(view.getByText('正在读取提交变更…')).toBeTruthy()
    view.rerender(expanded({ [commit.hash]: { files: [], truncated: false, loading: true } }))
    expect(view.getByText('正在读取提交变更…')).toBeTruthy()
    view.rerender(expanded({ [commit.hash]: { files: [], truncated: false, loading: false, error: 'listing failed' } }))
    expect(view.getByText('listing failed')).toBeTruthy()
    view.rerender(expanded({ [commit.hash]: { files: [], truncated: false, loading: false } }))
    expect(view.getByText('该提交没有变更文件')).toBeTruthy()
  })

  it('renders bounded CSV and TSV tables and all unified-diff line roles', () => {
    const csv = render(<CsvTable content={'a,b\n1,2'} family="csv" t={t} />)
    expect(csv.getByRole('table')).toBeTruthy()
    expect(csv.getByText('1')).toBeTruthy()
    csv.rerender(<CsvTable content="" family="csv" t={t} />)
    expect(csv.getByText('CSV 文件为空')).toBeTruthy()
    csv.rerender(<CsvTable content={Array.from({ length: 101 }, (_, index) => String(index)).join('\n')} family="csv" t={t} />)
    expect(csv.getByText(/前 100 行/)).toBeTruthy()
    csv.unmount()

    const tsv = render(<CsvTable content={'a\tb\n1\t2'} family="tsv" t={t} />)
    expect(tsv.getByRole('table')).toBeTruthy()
    expect(tsv.getByText('2')).toBeTruthy()
    tsv.rerender(<CsvTable content="" family="tsv" t={t} />)
    expect(tsv.getByText('TSV 文件为空')).toBeTruthy()
    tsv.rerender(<CsvTable content={Array.from({ length: 101 }, (_, index) => String(index)).join('\n')} family="tsv" t={t} />)
    expect(tsv.getByText(/前 100 行/)).toBeTruthy()
    tsv.unmount()

    const diff = render(<DiffPreview content={'--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n same'} />)
    expect(diff.container.querySelector('[data-kind="header"]')).toBeTruthy()
    expect(diff.container.querySelector('[data-kind="range"]')).toBeTruthy()
    expect(diff.container.querySelector('[data-kind="delete"]')).toBeTruthy()
    expect(diff.container.querySelector('[data-kind="add"]')).toBeTruthy()
  })

  it('drives tab selection and restores focus after closing while showing loading state', async () => {
    const onSelect = vi.fn()
    const onPin = vi.fn()
    const onClose = vi.fn()
    const tabs = [
      { id: 'a', path: 'a', title: 'A', kind: 'text' as const, loading: true },
      { id: 'b', path: 'b', title: 'B', kind: 'text' as const, loading: false },
    ]
    const view = render(<TabStrip tabs={tabs} activeTabId="a" t={t} onSelect={onSelect} onPin={onPin} onClose={onClose} />)
    expect(screen.getByLabelText('读取中')).toBeTruthy()
    const firstTab = screen.getByRole('tab', { name: /A/ })
    const secondTab = screen.getByRole('tab', { name: 'B' })
    expect(firstTab.getAttribute('aria-controls')).toBe('workspace-workbench-panel')
    fireEvent.keyDown(firstTab, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(secondTab)
    fireEvent.keyDown(secondTab, { key: 'ArrowLeft' })
    fireEvent.keyDown(firstTab, { key: 'End' })
    fireEvent.keyDown(secondTab, { key: 'Home' })
    fireEvent.keyDown(firstTab, { key: 'Escape' })
    fireEvent.click(secondTab)
    const close = screen.getByRole('button', { name: '关闭 A' })
    close.focus()
    fireEvent.click(close)
    view.rerender(<TabStrip tabs={[tabs[1]!]} activeTabId="b" t={t} onSelect={onSelect} onPin={onPin} onClose={onClose} />)
    await waitFor(() => { expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'B' })) })
    expect(onSelect).toHaveBeenCalledWith('b')
    expect(onClose).toHaveBeenCalledWith('a')

    const inactive = render(
      <TabStrip
        tabs={[tabs[0]!, tabs[1]!, { id: 'c', path: 'c', title: 'C', kind: 'text', loading: false }]}
        activeTabId="a"
        t={t}
        onSelect={onSelect}
        onPin={onPin}
        onClose={onClose}
      />,
    )
    fireEvent.click(screen.getAllByRole('button', { name: '关闭 B' }).at(-1)!)
    inactive.rerender(
      <TabStrip
        tabs={[tabs[0]!, { id: 'c', path: 'c', title: 'C', kind: 'text', loading: false }]}
        activeTabId="a"
        t={t}
        onSelect={onSelect}
        onPin={onPin}
        onClose={onClose}
      />,
    )
    await waitFor(() => { expect(document.activeElement).toBe(inactive.getByRole('tab', { name: /^A/ })) })
    inactive.unmount()

    const finalClose = screen.getByRole('button', { name: '关闭 B' })
    finalClose.focus()
    fireEvent.click(finalClose)
    view.rerender(<TabStrip tabs={[]} activeTabId={null} t={t} onSelect={onSelect} onPin={onPin} onClose={onClose} />)
    await waitFor(() => { expect(document.activeElement).toBe(screen.getByRole('tablist')) })
    expect(onClose).toHaveBeenCalledWith('b')
  })

  it('scrolls the strip toward the active chip on selection change', () => {
    const { writes, restore } = stubStripScrollTo()
    try {
      stubStripGeometry()
      const tabs = stripTabs()
      const view = render(<TabStrip tabs={tabs} activeTabId="0" t={t} onSelect={vi.fn()} onPin={vi.fn()} onClose={vi.fn()} />)
      // The active chip already sits at the strip's start; a fresh mount moves nothing.
      expect(writes).toEqual([])
      view.rerender(<TabStrip tabs={tabs} activeTabId="4" t={t} onSelect={vi.fn()} onPin={vi.fn()} onClose={vi.fn()} />)
      // The chip at 600..740 clears the 8px inset past the 300px window: glide (no inline override).
      expect(writes).toEqual([[448, '']])
      view.rerender(<TabStrip tabs={tabs} activeTabId="1" t={t} onSelect={vi.fn()} onPin={vi.fn()} onClose={vi.fn()} />)
      // Back to a chip left of the window the glide opened: glide to its left edge.
      expect(writes.slice(1)).toEqual([[142, '']])
    } finally {
      restore()
    }
  })

  it('jumps a newly mounted strip to the active chip and glides later selections', () => {
    const { writes, restore } = stubStripScrollTo()
    try {
      stubStripGeometry()
      const tabs = stripTabs()
      // A freshly mounted strip never glides in from the row's start.
      const view = render(<TabStrip tabs={tabs} activeTabId="4" t={t} onSelect={vi.fn()} onPin={vi.fn()} onClose={vi.fn()} />)
      expect(writes).toEqual([[448, 'auto']])
      view.rerender(<TabStrip tabs={tabs} activeTabId="1" t={t} onSelect={vi.fn()} onPin={vi.fn()} onClose={vi.fn()} />)
      expect(writes.slice(1)).toEqual([[142, '']])
      view.unmount()
      // A remounted strip is fresh again: it jumps rather than glides.
      render(<TabStrip tabs={tabs} activeTabId="4" t={t} onSelect={vi.fn()} onPin={vi.fn()} onClose={vi.fn()} />)
      expect(writes.slice(2)).toEqual([[448, 'auto']])
    } finally {
      restore()
    }
  })

  it('moves nothing on a fresh mount whose chip already sits fully inside the window', () => {
    const { writes, restore } = stubStripScrollTo()
    try {
      stubStripGeometry()
      const tabs = stripTabs()
      // Chip 1 (150..290) clears the 8px insets of the 300px window: in view, no write.
      render(<TabStrip tabs={tabs} activeTabId="1" t={t} onSelect={vi.fn()} onPin={vi.fn()} onClose={vi.fn()} />)
      expect(writes).toEqual([])
    } finally {
      restore()
    }
  })

  it('moves nothing while no tab is selected', () => {
    const { writes, restore } = stubStripScrollTo()
    try {
      stubStripGeometry()
      const tabs = stripTabs()
      render(<TabStrip tabs={tabs} activeTabId="none-of-them" t={t} onSelect={vi.fn()} onPin={vi.fn()} onClose={vi.fn()} />)
      expect(writes).toEqual([])
    } finally {
      restore()
    }
  })

  it('dispatches every preview renderer and its loading, error, unavailable, and notice chrome', async () => {
    let objectId = 0
    const createObjectURL = vi.fn(() => `blob:${String(++objectId)}`)
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    const onClose = vi.fn()
    const tab = (kind: WorkbenchTab['kind'], content?: string) => ({
      id: kind, path: `${kind}.file`, title: kind, kind, loading: false, ...(content === undefined ? {} : { content }),
    })
    const view = render(<FilePreview tab={tab('markdown')} t={t} onClose={onClose} />)
    view.rerender(<FilePreview tab={{ ...tab('text'), loading: true }} t={t} onClose={onClose} />)
    expect(view.getByText(/正在读取 text/)).toBeTruthy()
    view.rerender(<FilePreview tab={{ ...tab('text'), error: 'read failed' }} t={t} onClose={onClose} />)
    expect(view.getByText('read failed')).toBeTruthy()
    view.rerender(<FilePreview tab={tab('text')} t={t} onClose={onClose} />)
    expect(view.getByText('无法生成此文件的预览')).toBeTruthy()

    view.rerender(<FilePreview tab={tab('html', '<h1>HTML</h1>')} t={t} onClose={onClose} />)
    expect(view.getByTitle('html').getAttribute('sandbox')).toBe('allow-same-origin')
    view.rerender(<FilePreview tab={{ ...tab('code', 'const x = 1'), language: 'typescript' }} t={t} onClose={onClose} />)
    expect(view.container.querySelector('pre')?.textContent).toBe('const x = 1')
    view.rerender(<FilePreview tab={{ ...tab('text', 'plain'), bytes: 5, truncated: true }} t={t} onClose={onClose} />)
    expect(view.getByText('plain')).toBeTruthy()
    expect(view.getByText('5 B')).toBeTruthy()
    expect(view.getByText(/文本预览上限/)).toBeTruthy()
    // The header's close button closes the showing document's tab.
    fireEvent.click(view.getByRole('button', { name: '关闭此文件' }))
    expect(onClose).toHaveBeenCalledOnce()
    view.rerender(<FilePreview tab={tab('csv', 'a,b\n1,2')} t={t} onClose={onClose} />)
    expect(view.getByRole('table')).toBeTruthy()
    view.rerender(<FilePreview tab={tab('tsv', 'a\tb\n1\t2')} t={t} onClose={onClose} />)
    expect(view.getByRole('table')).toBeTruthy()
    view.rerender(<FilePreview tab={tab('diff', '@@ -1 +1 @@\n-old\n+new')} t={t} onClose={onClose} />)
    expect(view.getByText('+new')).toBeTruthy()
    view.rerender(<FilePreview tab={tab('markdown', '# Markdown')} t={t} onClose={onClose} />)
    expect(view.getByRole('heading', { name: 'Markdown' })).toBeTruthy()

    view.rerender(<FilePreview tab={{ ...tab('image'), dataBase64: 'AA==', mediaType: 'image/png' }} t={t} onClose={onClose} />)
    await waitFor(() => { expect(view.getByRole('img').getAttribute('src')).toBe('blob:1') })
    view.rerender(<FilePreview tab={{ ...tab('image'), id: 'image-a', dataBase64: 'AA==', mediaType: 'image/png' }} t={t} onClose={onClose} />)
    await waitFor(() => { expect(view.getByRole('img').getAttribute('src')).toBe('blob:2') })
    view.rerender(<FilePreview tab={{ ...tab('image'), id: 'image-b', dataBase64: 'AA==', mediaType: 'image/png' }} t={t} onClose={onClose} />)
    await waitFor(() => { expect(view.getByRole('img').getAttribute('src')).toBe('blob:3') })
    view.rerender(<FilePreview tab={{ ...tab('pdf'), dataBase64: 'AA==', mediaType: 'application/pdf' }} t={t} onClose={onClose} />)
    await waitFor(() => { expect(view.getByTitle('pdf').getAttribute('src')).toBe('blob:4') })
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:1')
    view.rerender(<FilePreview tab={{ ...tab('image'), dataBase64: '%%%', mediaType: 'image/png' }} t={t} onClose={onClose} />)
    await waitFor(() => { expect(view.getByText('无法生成此文件的预览')).toBeTruthy() })
  })

  it('opens the previewed file externally and hides the action on read failure or a missing callback', () => {
    const onOpenExternal = vi.fn()
    const tab = { id: 'readme', path: 'README.md', title: 'README.md', kind: 'text' as const, loading: false, content: 'body' }
    // The action depends only on the path, so it stays available while the
    // content is still streaming in (a settled golden must not depend on it).
    const loading = render(<FilePreview tab={{ ...tab, loading: true }} t={t} onClose={vi.fn()} onOpenExternal={onOpenExternal} />)
    expect(loading.getByRole('button', { name: '在默认应用中打开此文件' })).toBeTruthy()
    const view = loading
    view.rerender(<FilePreview tab={{ ...tab, error: 'read failed' }} t={t} onClose={vi.fn()} onOpenExternal={onOpenExternal} />)
    expect(view.queryByRole('button', { name: '在默认应用中打开此文件' })).toBeNull()
    view.rerender(<FilePreview tab={tab} t={t} onClose={vi.fn()} />)
    expect(view.queryByRole('button', { name: '在默认应用中打开此文件' })).toBeNull()
    view.rerender(<FilePreview tab={tab} t={t} onClose={vi.fn()} onOpenExternal={onOpenExternal} />)
    fireEvent.click(view.getByRole('button', { name: '在默认应用中打开此文件' }))
    expect(onOpenExternal).toHaveBeenCalledOnce()
  })

  it('manages preview entry focus, dismisses only it on Escape, and restores focus', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const onDismiss = vi.fn()
    const outerEscape = vi.fn()
    const onOuterKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') outerEscape()
    }
    document.addEventListener('keydown', onOuterKeyDown)
    const tab = { id: 'readme', path: 'README.md', title: 'README.md', kind: 'text' as const, loading: false, content: 'body' }
    const surface = (dismiss: () => void) => <WorkbenchPreview tab={tab} t={t} onClose={vi.fn()} onDismiss={dismiss} />
    const view = render(surface(onDismiss))
    const preview = view.getByRole('region', { name: '工作区文件预览' })
    expect(preview.getAttribute('aria-modal')).toBeNull()
    // The surface is new to the document: focus lands on its first control.
    const first = view.getByRole('button', { name: '关闭此文件' })
    await waitFor(() => { expect(document.activeElement).toBe(first) })
    const latestDismiss = vi.fn()
    view.rerender(surface(latestDismiss))
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    // The dismiss handed over at the key press answers, and the key goes no further.
    expect(latestDismiss).toHaveBeenCalledOnce()
    expect(onDismiss).not.toHaveBeenCalled()
    expect(outerEscape).not.toHaveBeenCalled()
    // Leaving the surface unmounts it: focus returns to the element that
    // held it before the document opened.
    view.unmount()
    await waitFor(() => { expect(document.activeElement).toBe(opener) })
    document.removeEventListener('keydown', onOuterKeyDown)
    opener.remove()
  })

  it('focuses the document surface, never the tab row, when it mounts for an already-open document', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const tabs = [
      { id: 'first', path: 'first.md', title: 'first.md', kind: 'text' as const, loading: false, content: 'one' },
      { id: 'second', path: 'second.md', title: 'second.md', kind: 'text' as const, loading: false, content: 'two' },
    ]
    render(
      <>
        <TabStrip tabs={tabs} activeTabId="second" t={t} onSelect={vi.fn()} onPin={vi.fn()} onClose={vi.fn()} />
        <WorkbenchPreview tab={tabs[1]!} t={t} onClose={vi.fn()} onDismiss={vi.fn()} />
      </>,
    )
    const preview = screen.getByRole('region', { name: '工作区文件预览' })
    await waitFor(() => { expect(preview.contains(document.activeElement)).toBe(true) })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '关闭此文件' }))
    expect(document.activeElement).not.toBe(screen.getByRole('tab', { name: 'second.md' }))
    opener.remove()
  })
})

describe('workspace preview helpers', () => {
  it('splits glob fields only at top-level commas', () => {
    expect(globPatterns('*.{ts,tsx}, [a,b].py, src/**, ,')).toEqual(['*.{ts,tsx}', '[a,b].py', 'src/**'])
    expect(globPatterns('stray}, {open,nested')).toEqual(['stray}', '{open,nested'])
    expect(globPatterns('')).toEqual([])
  })

  it('classifies every shipped preview family', () => {
    expect(previewType('README.md')).toEqual({ kind: 'markdown' })
    expect(previewType('page.html')).toEqual({ kind: 'html' })
    expect(previewType('data.csv')).toEqual({ kind: 'csv' })
    expect(previewType('table.tsv')).toEqual({ kind: 'tsv' })
    expect(previewType('source.tsx')).toEqual({ kind: 'code', language: 'tsx' })
    expect(previewType('pixel.png')).toEqual({ kind: 'image' })
    expect(previewType('manual.pdf')).toEqual({ kind: 'pdf' })
    expect(previewType('NOTICE')).toEqual({ kind: 'text' })
  })

  it('classifies prototype-key filenames as plain text, not code', () => {
    expect(previewType('notes.constructor')).toEqual({ kind: 'text' })
    expect(previewType('__proto__')).toEqual({ kind: 'text' })
    expect(previewType('schema.toString')).toEqual({ kind: 'text' })
    expect(previewType('X.CONSTRUCTOR')).toEqual({ kind: 'text' })
  })

  it('parses quoted CSV cells and reports row or column clipping', () => {
    expect(parseCsvPreview('name,note\nalpha,"one, two"\nbeta,"a ""quote"""')).toEqual({
      rows: [['name', 'note'], ['alpha', 'one, two'], ['beta', 'a "quote"']],
      truncated: false,
    })
    expect(parseCsvPreview('a,b,c\n1,2,3\n4,5,6', 2, 2)).toEqual({
      rows: [['a', 'b'], ['1', '2']],
      truncated: true,
    })
    expect(parseCsvPreview('a\nb\n', 2)).toEqual({ rows: [['a'], ['b']], truncated: false })
    expect(parseCsvPreview('a,')).toEqual({ rows: [['a', '']], truncated: false })
    expect(parseCsvPreview('a\r\nb')).toEqual({ rows: [['a'], ['b']], truncated: false })
  })

  it('parses TSV with the tab delimiter beside the CSV arm', () => {
    expect(parseCsvPreview('name\tnote\nalpha\t"one\ttwo"', undefined, undefined, '\t')).toEqual({
      rows: [['name', 'note'], ['alpha', 'one\ttwo']],
      truncated: false,
    })
    // Commas stay ordinary characters inside TSV fields.
    expect(parseCsvPreview('a,b\tc', undefined, undefined, '\t')).toEqual({ rows: [['a,b', 'c']], truncated: false })
    // Tabs stay ordinary characters inside CSV fields.
    expect(parseCsvPreview('a\tb,c')).toEqual({ rows: [['a\tb', 'c']], truncated: false })
    expect(parseCsvPreview('a\tb\tc', 1, 2, '\t')).toEqual({ rows: [['a', 'b']], truncated: true })
    expect(parseCsvPreview('a\r\nb', undefined, undefined, '\t')).toEqual({ rows: [['a'], ['b']], truncated: false })
  })
})

describe('WorkspaceWorkbench', () => {
  it('renders the no-Workspace state, closes from it, and does not inspect an unrelated recent Workspace', async () => {
    const empty = mountWorkbench({}, { workspaces: [] })
    expect(empty.getByText('当前会话没有关联工作区')).toBeTruthy()
    fireEvent.click(empty.getByRole('button', { name: '关闭工作区工作台' }))
    expect(empty.services.closeWorkbench).toHaveBeenCalledOnce()
    empty.unmount()

    const listFiles = vi.fn(async () => ({ path: '', entries: [], truncated: false }))
    mountWorkbench({ listFiles }, { current: undefined, workspaces: [workspace('recent', 'none')], baselinesReady: false })
    await act(async () => { await Promise.resolve() })
    expect(listFiles).not.toHaveBeenCalled()
    expect(screen.getByText('当前会话没有关联工作区')).toBeTruthy()
  })

  it('prefers explicit Session membership over an earlier cwd match', async () => {
    const cwdMatch = { ...workspace('cwd-match', 'none'), path: '/projects/a' }
    const member = workspace('member', 's-a')
    const listFiles = vi.fn(async () => ({ path: '', entries: [], truncated: false }))

    mountWorkbench({ listFiles }, { workspaces: [cwdMatch, member] })

    await waitFor(() => { expect(listFiles).toHaveBeenCalledWith(wid('member'), undefined, expect.any(AbortSignal)) })
    expect(screen.getByText('MEMBER')).toBeTruthy()
  })

  it('uses cwd matching while explicit Session accounting is absent', async () => {
    const cwdMatch = { ...workspace('cwd-match', 'none'), path: '/projects/a' }
    const listFiles = vi.fn(async () => ({ path: '', entries: [], truncated: false }))

    mountWorkbench({ listFiles }, { workspaces: [cwdMatch] })

    await waitFor(() => { expect(listFiles).toHaveBeenCalledWith(wid('cwd-match'), undefined, expect.any(AbortSignal)) })
    expect(screen.getByText('CWD-MATCH')).toBeTruthy()
  })

  it('surfaces directory, text, binary, search, Git, and diff request failures and retries failed tabs', async () => {
    const text: WorkspaceFileEntry = { name: 'bad.txt', path: 'bad.txt', kind: 'file' }
    const image: WorkspaceFileEntry = { name: 'bad.png', path: 'bad.png', kind: 'file' }
    const listFiles = vi.fn()
      .mockRejectedValueOnce('root failed')
      .mockResolvedValue({ path: '', entries: [text, image], truncated: false })
    const readFile = vi.fn().mockRejectedValueOnce(new Error('text failed')).mockResolvedValue({
      path: 'bad.txt', content: 'recovered', bytes: 9, truncated: false,
    })
    const readBinaryFile = vi.fn().mockRejectedValue(new Error('binary failed'))
    const searchFiles = vi.fn().mockRejectedValue('search failed')
    const gitStatus = vi.fn().mockRejectedValue(new Error('git failed'))
    const gitCommits = vi.fn(async () => ({ commits: [], truncated: false }))
    const gitDiff = vi.fn().mockRejectedValue(new Error('diff failed'))
    const view = mountWorkbench({ listFiles, readFile, readBinaryFile, searchFiles, gitStatus, gitCommits, gitDiff })

    expect(await view.findByText('root failed')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: '刷新文件树' }))
    fireEvent.click(await view.findByRole('button', { name: /^TXTbad\.txt$/ }))
    expect(await view.findByText('text failed')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: /^TXTbad\.txt$/ }))
    expect(await view.findByText('recovered')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: /^PNGbad\.png$/ }))
    expect(await view.findByText('binary failed')).toBeTruthy()

    fireEvent.click(view.getByRole('tab', { name: '搜索' }))
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'bad' } })
    expect(await view.findByText('search failed')).toBeTruthy()
    searchFiles.mockImplementationOnce((
      _workspaceId: WorkspaceId, _query: string, _filters: Parameters<Services['searchFiles']>[2], signal?: AbortSignal,
    ) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => { reject(new Error('cancelled search')) }, { once: true })
    }))
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'cancel' } })
    await waitFor(() => { expect(searchFiles).toHaveBeenCalledTimes(2) })
    fireEvent.change(view.getByRole('searchbox'), { target: { value: '   ' } })
    await act(async () => { await Promise.resolve() })
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'brief' } })
    fireEvent.change(view.getByRole('searchbox'), { target: { value: '' } })

    fireEvent.click(view.getByRole('tab', { name: '变更' }))
    expect(await view.findByText('git failed')).toBeTruthy()
    gitCommits.mockRejectedValueOnce(new Error('history failed'))
    gitStatus.mockResolvedValueOnce({
      branch: 'dev', entries: [{ path: 'bad.txt', indexStatus: ' ', worktreeStatus: 'M' }], truncated: false,
    })
    fireEvent.click(view.getByRole('button', { name: '刷新 Git 变更' }))
    expect(await view.findByText('history failed')).toBeTruthy()
    gitStatus.mockResolvedValueOnce({
      branch: 'dev', entries: [{ path: 'bad.txt', indexStatus: ' ', worktreeStatus: 'M' }], truncated: false,
    })
    fireEvent.click(view.getByRole('button', { name: '刷新 Git 变更' }))
    fireEvent.click(await view.findByRole('button', { name: /M.*bad\.txt/ }))
    expect(await view.findByText('diff failed')).toBeTruthy()
  })

  it('grows the history window by one page per load-more request', async () => {
    const gitStatus = vi.fn(async () => ({
      branch: 'dev', upstream: null, ahead: null, behind: null, entries: [], truncated: false,
    }))
    const gitCommits = vi.fn(async (_workspaceId: WorkspaceId, limit?: number) => ({
      commits: Array.from({ length: limit ?? 50 }, (_, index) => historyCommit(index)),
      truncated: true,
    }))
    const view = mountWorkbench({ gitStatus, gitCommits })
    fireEvent.click(view.getByRole('tab', { name: '变更' }))
    expect(await view.findByText('c49')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: '加载更多历史' }))
    await waitFor(() => { expect(gitCommits).toHaveBeenLastCalledWith(expect.anything(), 100, expect.anything()) })
    expect(await view.findByText('c99')).toBeTruthy()
    // A refresh re-requests the loaded depth instead of shrinking to page one.
    fireEvent.click(view.getByRole('button', { name: '刷新 Git 变更' }))
    await waitFor(() => { expect(gitCommits).toHaveBeenLastCalledWith(expect.anything(), 100, expect.anything()) })
    expect(gitCommits).toHaveBeenCalledTimes(3)
  })

  it('loads the root automatically and drives files, search, and Git diff previews', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const nested: WorkspaceFileEntry = { name: 'main.ts', path: 'src/main.ts', kind: 'file' }
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({
      path: path ?? '',
      entries: path === 'src'
        ? [nested]
        : [{ name: 'src', path: 'src', kind: 'directory' as const }, readme],
      truncated: path === undefined,
    }))
    const searchFiles = vi.fn(async () => ({ entries: [nested], truncated: true }))
    const readFile = vi.fn(async (_workspaceId: WorkspaceId, path: string, _opts?: { encoding?: string }) => ({
      path,
      content: path.endsWith('.md') ? '# Workbench title' : 'export const ready = true',
      bytes: 42,
      truncated: path.endsWith('.md'),
      encoding: 'utf-8',
      encodingSource: 'utf8' as const,
      bom: false,
      eol: 'LF' as const,
    }))
    const gitStatus = vi.fn(async () => ({
      branch: 'dev',
      upstream: 'origin/dev',
      ahead: 1,
      behind: 0,
      entries: [
        { path: 'src/main.ts', indexStatus: 'M', worktreeStatus: 'M' },
        { path: 'new.ts', indexStatus: '?', worktreeStatus: '?' },
      ],
      truncated: true,
    }))
    const gitCommits = vi.fn(async () => ({
      commits: [{
        hash: 'abcdef', shortHash: 'abcdef', authorName: 'A', authorEmail: 'a@example.invalid',
        authoredAt: '2026-08-28T00:00:00Z', subject: 'initial', parents: [], refs: [],
      }],
      truncated: false,
    }))
    const gitDiff = vi.fn(async (
      _workspaceId: WorkspaceId, _path?: string, _staged?: boolean, _signal?: AbortSignal,
    ) => ({ diff: '@@ -1 +1 @@\n-old\n+new\n', truncated: false }))
    const mounted = mountWorkbench({ listFiles, searchFiles, readFile, gitStatus, gitCommits, gitDiff })

    await waitFor(() => { expect(listFiles).toHaveBeenCalledWith(wid('a'), undefined, expect.any(AbortSignal)) })
    const sectionTabs = screen.getAllByRole('tab').slice(0, 3)
    expect(sectionTabs.map(tab => tab.textContent)).toEqual(['文件', '变更', '搜索'])
    expect(screen.getByRole('tab', { name: '文件' }).getAttribute('aria-selected')).toBe('true')
    const readmeReads = (): number => readFile.mock.calls.filter(call => call[1] === 'README.md').length
    fireEvent.click(screen.getByRole('button', { name: /^MDREADME\.md$/ }))
    expect(await screen.findByRole('heading', { name: 'Workbench title' })).toBeTruthy()
    expect(readFile).toHaveBeenCalledWith(wid('a'), 'README.md', undefined, expect.any(AbortSignal))
    // A double-click keeps the tab, so the documents opened below join its
    // row instead of taking the preview tab's place.
    fireEvent.doubleClick(screen.getByRole('button', { name: /^MDREADME\.md$/ }))
    // Re-clicking an open file is the tree's re-open gesture: the read
    // repeats silently so outside writes surface.
    expect(readmeReads()).toBe(2)
    fireEvent.click(screen.getByRole('button', { name: /^MDREADME\.md$/ }))
    await waitFor(() => { expect(readmeReads()).toBe(3) })
    // The tree refresh button re-reads every open file tab as well.
    fireEvent.click(screen.getByRole('button', { name: '刷新文件树' }))
    await waitFor(() => { expect(readmeReads()).toBe(4) })

    fireEvent.click(await screen.findByRole('button', { name: /src/ }))
    await waitFor(() => { expect(listFiles).toHaveBeenCalledWith(wid('a'), 'src', expect.any(AbortSignal)) })
    expect(screen.getByRole('button', { name: /main\.ts/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /src/ }))

    fireEvent.click(screen.getByRole('tab', { name: '搜索' }))
    expect(screen.getByRole('tab', { name: '搜索' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索工作区文件' }), { target: { value: 'main' } })
    await waitFor(() => {
      expect(searchFiles).toHaveBeenCalledWith(
        wid('a'), 'main', { include: [], exclude: [] }, expect.any(AbortSignal),
      )
    })
    fireEvent.click(screen.getByRole('button', { name: '筛选范围' }))
    fireEvent.change(screen.getByLabelText('包含文件'), { target: { value: '*.{ts,tsx}, src/**' } })
    fireEvent.change(screen.getByLabelText('排除文件'), { target: { value: 'dist/' } })
    await waitFor(() => {
      expect(searchFiles).toHaveBeenLastCalledWith(
        wid('a'), 'main', { include: ['*.{ts,tsx}', 'src/**'], exclude: ['dist/'] }, expect.any(AbortSignal),
      )
    })
    // Opening a hit reveals the document: the Files section takes over from
    // the search that found it.
    fireEvent.click(await screen.findByRole('button', { name: /src\/main\.ts/ }))
    await waitFor(() => { expect(readFile).toHaveBeenCalledWith(wid('a'), 'src/main.ts', undefined, expect.any(AbortSignal)) })
    expect(mounted.getByRole('tab', { name: '文件' }).getAttribute('aria-selected')).toBe('true')
    expect(mounted.container.querySelector('pre')?.textContent).toBe('export const ready = true')
    fireEvent.click(screen.getByRole('tab', { name: 'README.md' }))
    fireEvent.click(screen.getByRole('button', { name: '关闭 main.ts' }))

    fireEvent.click(screen.getByRole('tab', { name: '变更' }))
    await waitFor(() => { expect(gitStatus).toHaveBeenCalledWith(wid('a'), expect.any(AbortSignal)) })
    expect(await screen.findByText('initial')).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: /M.*src\/main\.ts/ }))
    await waitFor(() => { expect(gitDiff).toHaveBeenCalledWith(wid('a'), 'src/main.ts', false, expect.any(AbortSignal)) })
    // A diff opens as a document: the Files section shows it and the Git
    // panel leaves with its section.
    expect(await screen.findByText('+new')).toBeTruthy()
    expect(screen.queryByText('initial')).toBeNull()
    expect(screen.getByRole('tab', { name: '文件' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByRole('tab', { name: '变更' }))
    fireEvent.click(screen.getByRole('button', { name: '刷新 Git 变更' }))
    fireEvent.click(await screen.findByRole('button', { name: /\?.*new\.ts/ }))
    await waitFor(() => { expect(readFile).toHaveBeenCalledWith(wid('a'), 'new.ts', undefined, expect.any(AbortSignal)) })
    fireEvent.click(screen.getByRole('tab', { name: '变更' }))
    fireEvent.click(screen.getByRole('button', { name: '暂存区' }))
    fireEvent.click(await screen.findByRole('button', { name: /M.*src\/main\.ts/ }))
    await waitFor(() => { expect(gitDiff).toHaveBeenCalledWith(wid('a'), 'src/main.ts', true, expect.any(AbortSignal)) })
    fireEvent.click(screen.getByRole('tab', { name: '变更' }))
    fireEvent.click(screen.getByRole('button', { name: /M.*src\/main\.ts/ }))
    expect(gitDiff.mock.calls.filter(call => call[2] === true)).toHaveLength(1)
    // The settled diff was selected and revealed again, not refetched.
    expect(screen.getByRole('tab', { name: '文件' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByRole('tab', { name: '变更' }))
    fireEvent.click(screen.getByRole('button', { name: '工作区' }))
    fireEvent.click(screen.getByRole('tab', { name: '文件' }))
    // The tree refresh re-reads the open file tab but never the immutable
    // diff tab sharing the strip.
    fireEvent.click(screen.getByRole('button', { name: '刷新文件树' }))
    await waitFor(() => { expect(readmeReads()).toBe(5) })
    expect(gitDiff).toHaveBeenCalledTimes(2)
  })

  it('creates and revokes object URLs for bounded binary previews', async () => {
    const createObjectURL = vi.fn(() => 'blob:pixel')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    const pixel: WorkspaceFileEntry = { name: 'pixel.png', path: 'pixel.png', kind: 'file' }
    mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [pixel], truncated: false })),
      readBinaryFile: vi.fn(async (_workspaceId: WorkspaceId, path: string) => ({
        path, dataBase64: 'AAEC', mediaType: 'image/png', bytes: 3,
      })),
    })

    fireEvent.click(await screen.findByRole('button', { name: /pixel\.png/ }))
    const image = await screen.findByRole('img', { name: 'pixel.png' })
    expect(image.getAttribute('src')).toBe('blob:pixel')
    expect(createObjectURL).toHaveBeenCalledOnce()

    // Closing the last tab closes the document: the rendered bytes leave
    // with the surface and release their object URL.
    fireEvent.click(screen.getByRole('button', { name: '关闭 pixel.png' }))
    await waitFor(() => { expect(screen.queryByRole('region', { name: '工作区文件预览' })).toBeNull() })
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:pixel')
  })


  it('opens the document inside a drawer-form column in the directory\'s place, never stepping the drawer aside', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const readFile = vi.fn(async () => ({ path: 'README.md', content: 'drawer body', bytes: 11, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const }))
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })),
      readFile,
    }, { drawer: true, width: NARROW_WIDTH })

    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    expect(await within(region).findByText('drawer body')).toBeTruthy()
    // The document is the column's own pane, shown where the directory was:
    // the drawer stays up over it.
    expect(view.getByLabelText('工作区工作台').contains(region)).toBe(true)
    expect(view.queryByRole('button', { name: /^MDREADME\.md$/ })).toBeNull()
    expect(view.services.closeWorkbench).not.toHaveBeenCalled()
    // Re-clicking the tree row is the re-open gesture: the tab is reused and
    // re-read. The directory toggle brings the row back first.
    fireEvent.click(view.getByRole('button', { name: '工作区目录' }))
    fireEvent.click(view.getByRole('button', { name: /^MDREADME\.md$/ }))
    expect(readFile).toHaveBeenCalledTimes(2)
    expect(view.getByRole('button', { name: '工作区目录' }).getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(view.getByRole('button', { name: '关闭此文件' }))
    expect(view.instance.getSnapshot().byWorkspace.a).toMatchObject({ tabs: [], activeTabId: null })
    // With no document left, the directory is what the section shows.
    await waitFor(() => { expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull() })
    expect(await view.findByRole('button', { name: /^MDREADME\.md$/ })).toBeTruthy()
    expect(view.getByRole('button', { name: '工作区目录' }).getAttribute('aria-pressed')).toBe('true')
    // The retained listing opens the document again on the next row click.
    fireEvent.click(view.getByRole('button', { name: /^MDREADME\.md$/ }))
    expect(await view.findByRole('region', { name: '工作区文件预览' })).toBeTruthy()
  })

  it('renders the opened document beside the directory inside the workbench, so another row switches files', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const notes: WorkspaceFileEntry = { name: 'notes.md', path: 'notes.md', kind: 'file' }
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme, notes], truncated: false })),
      readFile: vi.fn(async (_workspaceId: WorkspaceId, path: string) => ({
        path, content: `body of ${path}`, bytes: 12, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const,
      })),
    })

    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    // One document surface exists, and it is a pane of the workbench column
    // showing beside the directory rather than in place of it.
    expect(view.container.querySelectorAll('[data-preview-host]')).toHaveLength(1)
    expect(view.getByLabelText('工作区工作台').contains(region)).toBe(true)
    expect(view.getByRole('button', { name: /^MDREADME\.md$/ })).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: /^MDnotes\.md$/ }))
    await waitFor(() => { expect(view.instance.getSnapshot().byWorkspace.a?.activeTabId).toBe('file:notes.md') })
    expect(await within(region).findByText('body of notes.md')).toBeTruthy()
    // The tree marks the document the surface shows.
    expect(view.getByRole('button', { name: /^MDnotes\.md$/ }).getAttribute('aria-current')).toBe('page')
  })


  it('toggles the workspace directory from the Files toolbar beside a wide document', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })),
      readFile: vi.fn(async () => ({ path: 'README.md', content: 'body', bytes: 4, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const })),
    })
    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    const toggle = view.getByRole('button', { name: '工作区目录' })
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    // A wide column keeps the document and folds the directory away.
    await waitFor(() => { expect(view.queryByRole('button', { name: /^MDREADME\.md$/ })).toBeNull() })
    expect(view.getByRole('region', { name: '工作区文件预览' })).toBe(region)
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(view.getByRole('button', { name: /^MDREADME\.md$/ })).toBeTruthy()
  })

  it('keeps the open document\'s tab while the workbench shows a contributed section, and shows the document again on return', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const renderSlot = ((key: string) => (
      key === 'workbench.section.panel' ? <div data-contributed-panel>contributed body</div> : null
    )) as unknown as WorkspaceWorkbenchProps['renderSlot']
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })),
      readFile: vi.fn(async () => ({ path: 'README.md', content: 'body', bytes: 4, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const })),
    }, { renderSlot })

    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    await view.findByRole('region', { name: '工作区文件预览' })
    // The document surface is the Files section's own: a contributed section
    // fills the column in its place, and the tab row leaves with it.
    act(() => { view.selectSection('browser') })
    expect(view.container.querySelector('[data-contributed-panel]')).toBeTruthy()
    expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull()
    expect(view.queryByRole('tab', { name: 'README.md' })).toBeNull()
    // Back in Files the open document shows again, untouched.
    act(() => { view.selectSection('files') })
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    expect(await within(region).findByText('body')).toBeTruthy()
    expect(view.instance.getSnapshot().byWorkspace.a).toMatchObject({ tabs: [{ id: 'file:README.md' }], activeTabId: 'file:README.md' })
  })


  it('closes the document\'s tab from its header and keeps each Workspace\'s open documents apart', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const readFile = vi.fn(async () => ({ path: 'README.md', content: 'body', bytes: 4, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const }))
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })),
      readFile,
    })

    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    await view.findByRole('region', { name: '工作区文件预览' })
    fireEvent.click(view.getByRole('button', { name: '关闭此文件' }))
    // The header's close closes the tab itself; with no document left the
    // surface leaves the section to the directory.
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs).toEqual([])
    expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull()

    // The next row click opens the document again: a fresh read, one tab.
    fireEvent.click(view.getByRole('button', { name: /^MDREADME\.md$/ }))
    expect(await view.findByText('body')).toBeTruthy()
    expect(readFile).toHaveBeenCalledTimes(2)
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs).toHaveLength(1)

    // A Workspace switch shows the other account's documents (none) while
    // the previous account keeps its open tab.
    act(() => { view.switchSession('s-b') })
    expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull()
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs).toHaveLength(1)
    expect(view.instance.getSnapshot().byWorkspace.b?.tabs).toHaveLength(0)
  })


  it('retains failed Git sibling requests under the Workspace cancellation fence', async () => {
    const historySignals: AbortSignal[] = []
    const gitStatus = vi.fn().mockRejectedValue(new Error('status failed'))
    const gitCommits = vi.fn((
      _workspaceId: WorkspaceId, _limit?: number, signal?: AbortSignal,
    ) => new Promise<{ commits: []; truncated: false }>((_resolve, reject) => {
      if (signal !== undefined) historySignals.push(signal)
      signal?.addEventListener('abort', () => { reject(new Error('history cancelled')) }, { once: true })
    }))
    const view = mountWorkbench({ gitStatus, gitCommits })

    fireEvent.click(view.getByRole('tab', { name: '变更' }))
    await waitFor(() => { expect(historySignals.length).toBeGreaterThanOrEqual(1) })
    expect(view.queryByText('status failed')).toBeNull()

    // The section selection is frame-global, so the switched-to Workspace
    // starts its own Git request while the prior generation's is cancelled.
    act(() => { view.switchSession('s-b') })
    expect(historySignals[0]?.aborted).toBe(true)
    await act(async () => { await Promise.resolve() })
    expect(view.queryByText('status failed')).toBeNull()
  })

  it('aborts the prior Workspace generation and reloads interrupted directories on return', async () => {
    let firstSignal: AbortSignal | undefined
    let resolveFirst: ((value: { path: string; entries: WorkspaceFileEntry[]; truncated: boolean }) => void) | undefined
    let aCalls = 0
    const listFiles = vi.fn((workspaceId: WorkspaceId, _path?: string, signal?: AbortSignal) => {
      if (workspaceId === wid('a') && aCalls++ === 0) {
        firstSignal = signal
        return new Promise<{ path: string; entries: WorkspaceFileEntry[]; truncated: boolean }>((resolve) => { resolveFirst = resolve })
      }
      return Promise.resolve({ path: '', entries: [], truncated: false })
    })
    const view = mountWorkbench({ listFiles })
    await waitFor(() => { expect(firstSignal).toBeDefined() })

    act(() => { view.switchSession('s-b') })
    expect(firstSignal?.aborted).toBe(true)
    act(() => { resolveFirst?.({ path: '', entries: [{ name: 'late.txt', path: 'late.txt', kind: 'file' }], truncated: false }) })
    await act(async () => { await Promise.resolve() })
    expect(view.instance.getSnapshot().byWorkspace.a?.directories['']?.entries).toEqual([])

    act(() => { view.switchSession('s-a') })
    await waitFor(() => {
      expect(listFiles.mock.calls.filter(call => call[0] === wid('a'))).toHaveLength(2)
    })
    expect(view.instance.getSnapshot().byWorkspace.a?.directories['']?.loading).toBe(false)
  })

  it('aborts a superseded directory refresh and ignores its stale result', async () => {
    let firstSignal: AbortSignal | undefined
    let resolveFirst: ((value: { path: string; entries: WorkspaceFileEntry[]; truncated: boolean }) => void) | undefined
    const listFiles = vi.fn((_workspaceId: WorkspaceId, _path?: string, signal?: AbortSignal) => {
      if (firstSignal === undefined) {
        firstSignal = signal
        return new Promise<{ path: string; entries: WorkspaceFileEntry[]; truncated: boolean }>((resolve) => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve({
        path: '', entries: [{ name: 'fresh.txt', path: 'fresh.txt', kind: 'file' as const }], truncated: false,
      })
    })
    const view = mountWorkbench({ listFiles })
    await waitFor(() => { expect(firstSignal).toBeDefined() })

    fireEvent.click(view.getByRole('button', { name: '刷新文件树' }))

    expect(firstSignal?.aborted).toBe(true)
    expect(await view.findByRole('button', { name: /^TXTfresh\.txt$/ })).toBeTruthy()
    act(() => {
      resolveFirst?.({
        path: '', entries: [{ name: 'stale.txt', path: 'stale.txt', kind: 'file' }], truncated: false,
      })
    })
    await act(async () => { await Promise.resolve() })
    expect(view.queryByRole('button', { name: /^TXTstale\.txt$/ })).toBeNull()
  })

  it('creates files and folders inline in the targeted directory and surfaces exists failures', async () => {
    const created: string[] = []
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({
      path: path ?? '',
      entries: path === 'docs'
        ? [{ name: 'guide.md', path: 'docs/guide.md', kind: 'file' as const }]
        : path === 'notes'
          ? [{ name: 'todo.md', path: 'notes/todo.md', kind: 'file' as const }]
          : [
            { name: 'docs', path: 'docs', kind: 'directory' as const },
            { name: 'notes', path: 'notes', kind: 'directory' as const },
            { name: 'README.md', path: 'README.md', kind: 'file' as const },
          ],
      truncated: false,
    }))
    const createFile = vi.fn(async (_workspaceId: WorkspaceId, path: string) => {
      created.push(path)
      return path === 'README.md'
        ? { ok: false as const, error: { code: 'exists' as const, message: 'entry exists', details: {} } }
        : { ok: true as const, value: { created: true as const } }
    })
    const createDirectory = vi.fn(async () => ({ ok: true as const, value: { created: true as const } }))
    const view = mountWorkbench({ listFiles, createFile, createDirectory })
    expect(await view.findByRole('button', { name: /^MDREADME\.md$/ })).toBeTruthy()

    fireEvent.click(view.getByRole('button', { name: '新建文件' }))
    const input = view.getByRole('textbox', { name: '新文件名' })
    fireEvent.change(input, { target: { value: 'notes/todo.md' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => { expect(createFile).toHaveBeenCalledWith(wid('a'), 'notes/todo.md') })
    await waitFor(() => { expect(listFiles).toHaveBeenCalledWith(wid('a'), 'notes', expect.anything()) })
    expect(view.instance.getSnapshot().byWorkspace.a?.expandedDirectories.notes).toBe(true)
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs.some(tab => tab.id === 'file:notes/todo.md')).toBe(true)

    fireEvent.click(view.getByRole('button', { name: '新建文件' }))
    const failing = view.getByRole('textbox', { name: '新文件名' })
    fireEvent.change(failing, { target: { value: 'README.md' } })
    fireEvent.keyDown(failing, { key: 'Enter' })
    expect(await view.findByText('同名文件或文件夹已存在')).toBeTruthy()
    fireEvent.keyDown(view.getByRole('textbox', { name: '新文件名' }), { key: 'Escape' })
    expect(view.queryByRole('textbox', { name: '新文件名' })).toBeNull()

    fireEvent.click(view.getByRole('button', { name: /^docs/ }))
    fireEvent.click(view.getByRole('button', { name: '新建文件夹' }))
    fireEvent.change(view.getByRole('textbox', { name: '新文件夹名' }), { target: { value: 'sub' } })
    fireEvent.keyDown(view.getByRole('textbox', { name: '新文件夹名' }), { key: 'Enter' })
    await waitFor(() => { expect(createDirectory).toHaveBeenCalledWith(wid('a'), 'docs/sub') })
    // Opening a nested file retargets creation at its parent directory.
    fireEvent.click(view.getByRole('button', { name: /^MDtodo\.md$/ }))
    fireEvent.click(view.getByRole('button', { name: '新建文件' }))
    fireEvent.change(view.getByRole('textbox', { name: '新文件名' }), { target: { value: 'deep.md' } })
    fireEvent.keyDown(view.getByRole('textbox', { name: '新文件名' }), { key: 'Enter' })
    await waitFor(() => { expect(createFile).toHaveBeenCalledWith(wid('a'), 'notes/deep.md') })
    expect(created).toEqual(['notes/todo.md', 'README.md', 'notes/deep.md'])
  })

  it('ignores late create replies after the draft stood down and maps non-exists codes', async () => {
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, _path?: string) => ({
      path: _path ?? '',
      entries: [{ name: 'README.md', path: 'README.md', kind: 'file' as const }],
      truncated: false,
    }))
    type CreateOutcome =
      | { ok: true; value: { created: true } }
      | { ok: false; error: { code: string; message: string; details: object } }
    const resolvers: Array<(value: CreateOutcome) => void> = []
    const createFile = vi.fn(async (_workspaceId: WorkspaceId, _path: string) => {
      return await new Promise<CreateOutcome>((resolve) => {
        resolvers.push(resolve)
      })
    })
    const view = mountWorkbench({ listFiles, createFile })
    expect(await view.findByRole('button', { name: /^MDREADME\.md$/ })).toBeTruthy()

    // A cancelled draft ignores the late success: the input stays gone.
    fireEvent.click(view.getByRole('button', { name: '新建文件' }))
    fireEvent.change(view.getByRole('textbox', { name: '新文件名' }), { target: { value: 'a.md' } })
    fireEvent.keyDown(view.getByRole('textbox', { name: '新文件名' }), { key: 'Enter' })
    fireEvent.keyDown(view.getByRole('textbox', { name: '新文件名' }), { key: 'Escape' })
    await act(async () => { (resolvers[0] as (value: CreateOutcome) => void)({ ok: true, value: { created: true } }) })
    expect(view.queryByRole('textbox', { name: '新文件名' })).toBeNull()

    // A non-exists failure code surfaces the wire message.
    fireEvent.click(view.getByRole('button', { name: '新建文件' }))
    fireEvent.change(view.getByRole('textbox', { name: '新文件名' }), { target: { value: 'b.md' } })
    fireEvent.keyDown(view.getByRole('textbox', { name: '新文件名' }), { key: 'Enter' })
    await act(async () => {
      ;(resolvers[1] as (value: CreateOutcome) => void)({ ok: false, error: { code: 'io', message: 'disk failed', details: {} } })
    })
    expect(view.getByText('disk failed')).toBeTruthy()

    // A late exists failure after standing down leaves the draft closed.
    fireEvent.keyDown(view.getByRole('textbox', { name: '新文件名' }), { key: 'Escape' })
    fireEvent.click(view.getByRole('button', { name: '新建文件' }))
    fireEvent.change(view.getByRole('textbox', { name: '新文件名' }), { target: { value: 'c.md' } })
    fireEvent.keyDown(view.getByRole('textbox', { name: '新文件名' }), { key: 'Enter' })
    fireEvent.keyDown(view.getByRole('textbox', { name: '新文件名' }), { key: 'Escape' })
    await act(async () => {
      ;(resolvers[2] as (value: CreateOutcome) => void)({ ok: false, error: { code: 'exists', message: 'entry exists', details: {} } })
    })
    expect(view.queryByText('同名文件或文件夹已存在')).toBeNull()
    expect(view.queryByRole('textbox', { name: '新文件名' })).toBeNull()
  })

  it('collapses every expanded directory back to the root', async () => {
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({
      path: path ?? '',
      entries: path === 'docs'
        ? [{ name: 'nested', path: 'docs/nested', kind: 'directory' as const }]
        : [{ name: 'docs', path: 'docs', kind: 'directory' as const }],
      truncated: false,
    }))
    const view = mountWorkbench({ listFiles })
    fireEvent.click(await view.findByRole('button', { name: /^docs/ }))
    await view.findByRole('button', { name: /^nested/ })
    expect(view.getByRole('button', { name: /^docs/ }).getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(view.getByRole('button', { name: '折叠全部文件夹' }))
    expect(view.getByRole('button', { name: /^docs/ }).getAttribute('aria-expanded')).toBe('false')
    expect(view.queryByRole('button', { name: /^nested/ })).toBeNull()
    expect(view.instance.getSnapshot().byWorkspace.a?.expandedDirectories).toEqual({ '': true })
  })

  it('expands a history commit through the workbench and opens its file diff read-only', async () => {
    const commit = {
      hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', shortHash: 'aaaaaaa', authorName: 'Ada',
      authorEmail: 'ada@example.invalid', authoredAt: '2026-10-12T08:00:00.000Z', subject: 'Add feature',
      parents: [], refs: [{ kind: 'local' as const, name: 'dev', current: true }],
    }
    const gitStatus = vi.fn(async () => ({ branch: 'dev', upstream: null, ahead: null, behind: null, entries: [], truncated: false }))
    const gitCommits = vi.fn(async () => ({ commits: [commit], truncated: false }))
    const gitCommitFiles = vi.fn(async () => ({ files: [{ path: 'main.ts', status: 'M' as const }], truncated: false }))
    const gitCommitDiff = vi.fn(async () => ({ diff: '@@ -1 +1 @@\n-old\n+new\n', truncated: false }))
    const view = mountWorkbench({ gitStatus, gitCommits, gitCommitFiles, gitCommitDiff })
    fireEvent.click(view.getByRole('tab', { name: '变更' }))
    const row = await view.findByRole('button', { name: /aaaaaaa/ })
    expect(row.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(row)
    await waitFor(() => { expect(gitCommitFiles).toHaveBeenCalledWith(wid('a'), commit.hash, expect.anything()) })
    fireEvent.click(await view.findByRole('button', { name: /main\.ts/ }))
    await waitFor(() => { expect(gitCommitDiff).toHaveBeenCalledWith(wid('a'), commit.hash, 'main.ts', expect.anything()) })
    const diffTab = view.instance.getSnapshot().byWorkspace.a?.tabs.find(tab => tab.id === `diff:commit:${commit.hash}:main.ts`)
    expect(diffTab).toMatchObject({ kind: 'diff', loading: false, content: '@@ -1 +1 @@\n-old\n+new\n' })
    expect(diffTab?.title).toBe('main.ts · aaaaaaa')
    // Opening the diff revealed it in the Files section; back in Changes, a
    // second file click selects the settled tab instead of refetching.
    expect(view.getByRole('tab', { name: '文件' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(view.getByRole('tab', { name: '变更' }))
    fireEvent.click(view.getByRole('button', { name: 'Mmain.ts' }))
    await waitFor(() => { expect(view.instance.getSnapshot().byWorkspace.a?.activeTabId).toBe(`diff:commit:${commit.hash}:main.ts`) })
    expect(gitCommitDiff).toHaveBeenCalledOnce()
    // Collapse and re-expand: the loaded file list is reused, not refetched.
    fireEvent.click(view.getByRole('tab', { name: '变更' }))
    const historyRow = view.getByRole('button', { name: /aaaaaaa/ })
    fireEvent.click(historyRow)
    expect(historyRow.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(historyRow)
    expect(historyRow.getAttribute('aria-expanded')).toBe('true')
    await waitFor(() => { expect(view.getByRole('button', { name: 'Mmain.ts' })).toBeTruthy() })
    expect(gitCommitFiles).toHaveBeenCalledOnce()
  })

  it('surfaces a failed commit diff on its read-only tab', async () => {
    const commit = {
      hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', shortHash: 'aaaaaaa', authorName: 'Ada',
      authorEmail: 'ada@example.invalid', authoredAt: '2026-10-12T08:00:00.000Z', subject: 'Add feature',
      parents: [], refs: [],
    }
    const gitStatus = vi.fn(async () => ({ branch: 'dev', upstream: null, ahead: null, behind: null, entries: [], truncated: false }))
    const gitCommits = vi.fn(async () => ({ commits: [commit], truncated: false }))
    const gitCommitFiles = vi.fn(async () => ({ files: [{ path: 'main.ts', status: 'M' as const }], truncated: false }))
    const gitCommitDiff = vi.fn(async () => { throw new Error('diff unavailable') })
    const view = mountWorkbench({ gitStatus, gitCommits, gitCommitFiles, gitCommitDiff })
    fireEvent.click(view.getByRole('tab', { name: '变更' }))
    fireEvent.click(await view.findByRole('button', { name: /aaaaaaa/ }))
    fireEvent.click(await view.findByRole('button', { name: /main\.ts/ }))
    const tab = await waitFor(() => {
      const found = view.instance.getSnapshot().byWorkspace.a?.tabs.find(t => t.id === `diff:commit:${commit.hash}:main.ts`)
      if (found === undefined || found.loading) throw new Error('pending')
      return found
    })
    expect(tab.error).toBe('diff unavailable')
  })

  it('surfaces a failed changed-file listing inside the commit row', async () => {
    const commit = {
      hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', shortHash: 'aaaaaaa', authorName: 'Ada',
      authorEmail: 'ada@example.invalid', authoredAt: '2026-10-12T08:00:00.000Z', subject: 'Add feature',
      parents: [], refs: [],
    }
    const gitStatus = vi.fn(async () => ({ branch: 'dev', upstream: null, ahead: null, behind: null, entries: [], truncated: false }))
    const gitCommits = vi.fn(async () => ({ commits: [commit], truncated: false }))
    const gitCommitFiles = vi.fn(async () => { throw new Error('listing unavailable') })
    const view = mountWorkbench({ gitStatus, gitCommits, gitCommitFiles })
    fireEvent.click(view.getByRole('tab', { name: '变更' }))
    fireEvent.click(await view.findByRole('button', { name: /aaaaaaa/ }))
    expect(await view.findByText('listing unavailable')).toBeTruthy()
    expect(view.queryByRole('button', { name: /main\.ts/ })).toBeNull()
  })

  it('ignores the filter toggle while a filter is pinned and keeps the fields open', () => {
    const onToggleFilters = vi.fn()
    const view = render(
      <SearchPanel
        query="x" include="*.py" exclude="" filtersOpen={false} entries={[]} loading={false} truncated={false}
        t={t} onQuery={vi.fn()} onInclude={vi.fn()} onExclude={vi.fn()} onToggleFilters={onToggleFilters} onOpen={vi.fn()}
      />,
    )
    const toggle = view.getByRole('button', { name: '已筛选范围' })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(toggle)
    expect(onToggleFilters).not.toHaveBeenCalled()
    expect(view.getByLabelText('包含文件')).toBeTruthy()
    expect(view.queryByRole('button', { name: '筛选范围' })).toBeNull()
  })

  it('drives the section tabs with ArrowLeft, ArrowRight, Home, and End', async () => {
    const view = mountWorkbench({}, { section: 'search' })
    await view.findByRole('searchbox')
    const tablistElement = view.getByRole('tab', { name: '文件' }).closest('[role="tablist"]')
    expect(tablistElement).not.toBeNull()
    const tablist = tablistElement as HTMLElement
    const tabs = () => within(tablist).getAllByRole('tab')
    const files = tabs()[0]!
    const changes = tabs()[1]!
    const search = tabs()[2]!

    search.focus()
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(document.activeElement).toBe(search)
    expect(view.section()).toBe('search')

    // Right from the last tab wraps around to the first.
    fireEvent.keyDown(search, { key: 'ArrowRight' })
    expect(view.section()).toBe('files')
    expect(document.activeElement).toBe(files)
    expect(files.getAttribute('aria-selected')).toBe('true')
    expect(search.getAttribute('aria-selected')).toBe('false')

    act(() => { view.selectSection('changes') })
    changes.focus()
    fireEvent.keyDown(changes, { key: 'Home' })
    expect(view.section()).toBe('files')
    expect(files.getAttribute('aria-selected')).toBe('true')
    expect(changes.getAttribute('aria-selected')).toBe('false')

    act(() => { view.selectSection('search') })
    search.focus()
    fireEvent.keyDown(search, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(changes)
    expect(changes.getAttribute('aria-selected')).toBe('true')
    expect(view.section()).toBe('changes')

    fireEvent.keyDown(changes, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(search)
    expect(search.getAttribute('aria-selected')).toBe('true')
    expect(view.section()).toBe('search')

    fireEvent.keyDown(search, { key: 'End' })
    expect(document.activeElement).toBe(search)
    expect(view.section()).toBe('search')

    // A keydown that reaches the list itself (focus on the container, not a
    // tab) is a no-op: no crash, no selection change.
    fireEvent.keyDown(tablist, { key: 'ArrowRight' })
    expect(view.section()).toBe('search')
  })

  // BUG (src/client/WorkbenchPreview.tsx:602-613, the document surface's
  // unmount cleanup, with the restore target captured at :575-577; triggered
  // by the Files-only mount at src/client/WorkspaceWorkbench.tsx:1477 and
  // :1591): leaving the Files section unmounts the document surface, and
  // its cleanup moves focus off the section tab the keyboard just
  // activated — back to the element focused when the surface mounted, or
  // else to the first focusable outside the panel (the header's close
  // button). Expected: focus stays on the activated section tab (ARIA
  // tabs), as it does between the other sections. Unskip once the cleanup
  // leaves focus alone when it already sits outside the panel.
  it('keeps focus on the section tab the arrow key activates while the open document stays mounted', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const view = mountWorkbench({ listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })) })
    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    const tablist = view.getByRole('tab', { name: '文件' }).closest('[role="tablist"]') as HTMLElement
    const [files, changes] = within(tablist).getAllByRole('tab')
    files!.focus()
    fireEvent.keyDown(files!, { key: 'ArrowRight' })
    expect(view.section()).toBe('changes')
    expect(document.activeElement).toBe(changes)

    // The document keeps its place, hidden, and comes back with its section.
    expect(region.isConnected).toBe(true)
    expect(region.closest('[hidden]')).not.toBeNull()
    expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull()
    fireEvent.keyDown(changes!, { key: 'ArrowLeft' })
    expect(view.section()).toBe('files')
    expect(document.activeElement).toBe(files)
    expect(view.getByRole('region', { name: '工作区文件预览' })).toBe(region)
  })

  it('renders a contributed section panel once: the directory card keeps no hidden copy', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })),
    }, { renderSlot: ((key: string) => (key === 'workbench.section.panel' ? <div data-contributed-panel="" /> : null)) as never })
    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    await view.findByRole('region', { name: '工作区文件预览' })
    // The Files body stays mounted while the terminal shows; its panel hole
    // stays empty so the terminal exists once.
    act(() => { view.selectSection('terminal') })
    expect(view.container.querySelectorAll('[data-contributed-panel]')).toHaveLength(1)
    act(() => { view.selectSection('files') })
    expect(view.container.querySelectorAll('[data-contributed-panel]')).toHaveLength(1)
  })

  it('selects and closes tabs through the toolbar, which stays up while tabs remain', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const notes: WorkspaceFileEntry = { name: 'notes.md', path: 'notes.md', kind: 'file' }
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme, notes], truncated: false })),
      readFile: vi.fn(async (_workspaceId: WorkspaceId, path: string) => ({
        path, content: `body of ${path}`, bytes: 12, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const,
      })),
    })

    // The first document is kept open, so the second joins its row.
    fireEvent.doubleClick(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    fireEvent.click(view.getByRole('button', { name: /^MDnotes\.md$/ }))
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    expect(view.instance.getSnapshot().byWorkspace.a?.activeTabId).toBe('file:notes.md')

    fireEvent.click(view.getByRole('tab', { name: 'README.md' }))
    expect(view.instance.getSnapshot().byWorkspace.a?.activeTabId).toBe('file:README.md')

    fireEvent.click(view.getByRole('button', { name: '关闭 notes.md' }))
    const account = view.instance.getSnapshot().byWorkspace.a
    expect(account?.tabs.map(tab => tab.id)).toEqual(['file:README.md'])
    expect(account?.activeTabId).toBe('file:README.md')
    expect(view.getByRole('region', { name: '工作区文件预览' })).toBe(region)
  })
})

describe('WorkspaceWorkbench Files section', () => {
  const file = (name: string): WorkspaceFileEntry => ({ name, path: name, kind: 'file' })
  const body = (path: string) => ({
    path, content: `body of ${path}`, bytes: 12, truncated: false,
    encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const,
  })
  /** A wide column over a root listing of Markdown files, each reading its own body. */
  const mountFiles = (names: string[], options: MountOptions = {}) => mountWorkbench({
    listFiles: vi.fn(async () => ({ path: '', entries: names.map(file), truncated: false })),
    readFile: vi.fn(async (_workspaceId: WorkspaceId, path: string) => body(path)),
  }, options)
  /** The row of a root file in the directory listing (the file-type glyph leads its name), once the listing landed. */
  const row = (view: MountedWorkbench, name: string): Promise<HTMLElement> => (
    view.findByRole('button', { name: new RegExp(`^MD${name.replace('.', '\\.')}$`) })
  )
  const strip = (view: MountedWorkbench) => view.getByRole('tablist', { name: '已打开的工作区文件' })
  const chip = (view: MountedWorkbench, name: string) => within(strip(view)).getByRole('tab', { name })
  /** Open one file from its tree row and wait for its document to land. */
  const open = async (view: MountedWorkbench, name: string): Promise<void> => {
    fireEvent.click(await row(view, name))
    await view.findByText(`body of ${name}`)
  }
  /** The chip around one tab button: it carries the preview mark and the menu and double-click gestures. */
  const chipOf = (tab: HTMLElement): HTMLElement => tab.parentElement as HTMLElement
  const tabIds = (view: MountedWorkbench) => view.instance.getSnapshot().byWorkspace.a?.tabs.map(tab => tab.id)
  const pins = (view: MountedWorkbench) => view.instance.getSnapshot().byWorkspace.a?.tabs.map(tab => tab.pinned === true)

  it('leads the Files section with one toolbar row: the directory toggle, the open documents, then the section tools', async () => {
    const view = mountFiles(['README.md'])
    fireEvent.click(await row(view, 'README.md'))
    const toggle = view.getByRole('button', { name: '工作区目录' })
    const tabStrip = strip(view)
    const tools = ['新建文件', '新建文件夹', '刷新文件树', '折叠全部文件夹'].map(name => view.getByRole('button', { name }))
    // The toggle precedes the tablist and the tablist precedes every tool,
    // all on one row; the tools close the row as one group.
    expect(toggle.compareDocumentPosition(tabStrip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    for (const tool of tools) {
      expect(tabStrip.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING, tool.getAttribute('aria-label') ?? undefined).toBeTruthy()
    }
    expect(toggle.parentElement).toBe(tabStrip.parentElement)
    expect(new Set(tools.map(tool => tool.parentElement)).size).toBe(1)
    expect(tools[0]!.parentElement!.parentElement).toBe(tabStrip.parentElement)
  })

  it('splits the Files body by the column width: a wide column carries the split, a narrow one does not', async () => {
    const view = mountFiles(['README.md'], { width: NARROW_WIDTH })
    await row(view, 'README.md')
    expect(view.container.querySelector('[data-split]')).toBeNull()
    act(() => { view.setWidth(559) })
    expect(view.container.querySelector('[data-split]')).toBeNull()
    act(() => { view.setWidth(560) })
    expect(view.container.querySelector('[data-split]')).not.toBeNull()
    act(() => { view.setWidth(WIDE_WIDTH) })
    expect(view.container.querySelector('[data-split]')).not.toBeNull()
  })

  it('swaps the directory for the document in a narrow column, on open and on the directory toggle', async () => {
    const view = mountFiles(['README.md'], { width: NARROW_WIDTH, drawer: true })
    const readme = await row(view, 'README.md')
    // No document is open: the directory is what the section shows.
    expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull()
    const toggle = view.getByRole('button', { name: '工作区目录' })
    expect(toggle.getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(readme)
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    expect(await within(region).findByText('body of README.md')).toBeTruthy()
    // The document shows inside the workbench column, in the directory's place.
    expect(view.getByLabelText('工作区工作台').contains(region)).toBe(true)
    expect(view.queryByRole('button', { name: /^MDREADME\.md$/ })).toBeNull()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')

    // The toggle brings the directory back over the document; the tab row
    // stays up either way.
    fireEvent.click(toggle)
    expect(await row(view, 'README.md')).toBeTruthy()
    expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull()
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(chip(view, 'README.md')).toBeTruthy()
    fireEvent.click(toggle)
    expect(await view.findByRole('region', { name: '工作区文件预览' })).toBeTruthy()
    expect(view.queryByRole('button', { name: /^MDREADME\.md$/ })).toBeNull()

    // Closing the last document leaves the directory as the only pane.
    fireEvent.click(view.getByRole('button', { name: '关闭此文件' }))
    await waitFor(() => { expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull() })
    expect(await row(view, 'README.md')).toBeTruthy()
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(view.instance.getSnapshot().byWorkspace.a).toMatchObject({ tabs: [], showTree: true })
  })

  it('hands focus to the row of a closed document whenever the directory shows it', async () => {
    // A wide column keeps the directory beside the documents.
    const wide = mountFiles(['README.md'])
    await open(wide, 'README.md')
    const closeChip = wide.getByRole('button', { name: '关闭 README.md' })
    closeChip.focus()
    fireEvent.click(closeChip)
    expect(tabIds(wide)).toEqual([])
    expect(document.activeElement).toBe(await row(wide, 'README.md'))
    wide.unmount()

    // A narrow column swaps the directory back in for the last document, and
    // the row takes the focus then.
    const narrow = mountFiles(['README.md', 'notes.md'], { width: NARROW_WIDTH, drawer: true })
    await open(narrow, 'README.md')
    const headerClose = narrow.getByRole('button', { name: '关闭此文件' })
    headerClose.focus()
    fireEvent.click(headerClose)
    expect(tabIds(narrow)).toEqual([])
    expect(document.activeElement).toBe(await row(narrow, 'README.md'))

    // Another document still showing keeps the directory away: there is no
    // row to take the focus, and it stays where the close left it.
    fireEvent.doubleClick(await row(narrow, 'README.md'))
    fireEvent.click(narrow.getByRole('button', { name: '工作区目录' }))
    await open(narrow, 'notes.md')
    const closeNotes = narrow.getByRole('button', { name: '关闭 notes.md' })
    closeNotes.focus()
    fireEvent.click(closeNotes)
    expect(tabIds(narrow)).toEqual(['file:README.md'])
    expect(narrow.queryByRole('button', { name: /^MDnotes\.md$/ })).toBeNull()
    expect(document.activeElement?.closest('[data-workbench-focus-path]')).toBeNull()
  })

  it('lets a newly opened document take the preview tab\'s place, unless a double-click kept that tab open', async () => {
    const view = mountFiles(['README.md', 'notes.md', 'guide.md'])
    await open(view, 'README.md')
    // A fresh tab is a preview: the chip says so, and the next document
    // opened takes its place.
    expect(chipOf(chip(view, 'README.md')).getAttribute('data-preview')).toBe('true')
    await open(view, 'notes.md')
    expect(view.queryByRole('tab', { name: 'README.md' })).toBeNull()
    expect(chipOf(chip(view, 'notes.md')).getAttribute('data-preview')).toBe('true')
    expect(tabIds(view)).toEqual(['file:notes.md'])
    await open(view, 'guide.md')
    expect(tabIds(view)).toEqual(['file:guide.md'])

    // A double-click on the chip keeps the tab: its title is no longer a
    // preview's, and the next document joins the row.
    fireEvent.doubleClick(chipOf(chip(view, 'guide.md')))
    expect(chipOf(chip(view, 'guide.md')).hasAttribute('data-preview')).toBe(false)
    await open(view, 'README.md')
    expect(tabIds(view)).toEqual(['file:guide.md', 'file:README.md'])
    expect(pins(view)).toEqual([true, false])

    // A double-click on a tree row opens the file kept open from the start.
    fireEvent.doubleClick(await row(view, 'notes.md'))
    await view.findByText('body of notes.md')
    expect(tabIds(view)).toEqual(['file:guide.md', 'file:README.md', 'file:notes.md'])
    expect(pins(view)).toEqual([true, false, true])
  })

  it('confirms before closing a tab with unsaved edits, and closes a clean tab without a question', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const view = mountFiles(['README.md', 'notes.md'])
    fireEvent.doubleClick(await row(view, 'README.md'))
    fireEvent.click(await row(view, 'notes.md'))
    act(() => { view.instance.actions.setDocumentDirty(wid('a'), 'file:notes.md', true) })

    fireEvent.click(view.getByRole('button', { name: '关闭 notes.md' }))
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('notes.md'))
    expect(tabIds(view)).toEqual(['file:README.md', 'file:notes.md'])
    confirmSpy.mockReturnValue(true)
    fireEvent.click(view.getByRole('button', { name: '关闭 notes.md' }))
    expect(tabIds(view)).toEqual(['file:README.md'])

    confirmSpy.mockClear()
    fireEvent.click(view.getByRole('button', { name: '关闭 README.md' }))
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(tabIds(view)).toEqual([])
  })

  it('applies the tab menu\'s keep-open and close requests, skipping unsaved documents on the bulk closes', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const view = mountFiles(['a.md', 'b.md', 'c.md', 'd.md'])
    fireEvent.click(await row(view, 'a.md'))
    // The other three open kept, each on a double-click, so the row holds all four.
    for (const name of ['b.md', 'c.md', 'd.md']) fireEvent.doubleClick(await row(view, name))
    expect(tabIds(view)).toEqual(['file:a.md', 'file:b.md', 'file:c.md', 'file:d.md'])
    expect(pins(view)).toEqual([false, true, true, true])
    act(() => { view.instance.actions.setDocumentDirty(wid('a'), 'file:b.md', true) })

    view.requestTabAction({ tabId: 'file:a.md', action: 'pin' })
    expect(pins(view)).toEqual([true, true, true, true])
    expect(view.clearTabActionRequest).toHaveBeenCalledOnce()

    view.requestTabAction({ tabId: 'file:c.md', action: 'closeToTheRight' })
    expect(tabIds(view)).toEqual(['file:a.md', 'file:b.md', 'file:c.md'])
    // The bulk closes leave the unsaved document alone and ask nothing.
    view.requestTabAction({ tabId: 'file:c.md', action: 'closeOthers' })
    expect(tabIds(view)).toEqual(['file:b.md', 'file:c.md'])
    expect(confirmSpy).not.toHaveBeenCalled()

    // The explicit close confirms a dirty document and keeps it on cancel.
    view.requestTabAction({ tabId: 'file:b.md', action: 'close' })
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('b.md'))
    expect(tabIds(view)).toEqual(['file:b.md', 'file:c.md'])
    confirmSpy.mockReturnValue(true)
    view.requestTabAction({ tabId: 'file:b.md', action: 'close' })
    expect(tabIds(view)).toEqual(['file:c.md'])

    // A request naming no open tab changes nothing and is still withdrawn.
    confirmSpy.mockClear()
    view.requestTabAction({ tabId: 'file:gone.md', action: 'closeToTheRight' })
    expect(tabIds(view)).toEqual(['file:c.md'])
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(view.clearTabActionRequest).toHaveBeenCalledTimes(6)
  })

  it('takes a tab action that was already waiting when the workbench mounted', async () => {
    const store = createWorkspaceWorkbenchStore().create()
    store.actions.openTab(wid('a'), { id: 'file:README.md', path: 'README.md', title: 'README.md', kind: 'markdown', loading: false, content: '# Kept' })
    const view = mountFiles([], { store, pendingTabAction: { tabId: 'file:README.md', action: 'pin' } })
    expect(view.clearTabActionRequest).toHaveBeenCalledOnce()
    expect(pins(view)).toEqual([true])
    expect(chipOf(chip(view, 'README.md')).hasAttribute('data-preview')).toBe(false)
  })

  it('dismisses a preview document on Escape, and leaves a kept-open document\'s Escape to the shell', async () => {
    const outerEscape = vi.fn()
    const onOuterKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') outerEscape()
    }
    document.addEventListener('keydown', onOuterKeyDown)
    const view = mountFiles(['README.md', 'notes.md'])
    fireEvent.click(await row(view, 'README.md'))
    await view.findByText('body of README.md')
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    expect(tabIds(view)).toEqual([])
    expect(outerEscape).not.toHaveBeenCalled()

    // A document kept open is no preview to dismiss: the key goes on to the shell.
    fireEvent.doubleClick(await row(view, 'notes.md'))
    await view.findByText('body of notes.md')
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    expect(tabIds(view)).toEqual(['file:notes.md'])
    expect(outerEscape).toHaveBeenCalledOnce()
    document.removeEventListener('keydown', onOuterKeyDown)
  })

  it('closes the active document from the document header, leaving the kept-open tab beside it', async () => {
    const view = mountFiles(['README.md', 'notes.md'])
    fireEvent.doubleClick(await row(view, 'README.md'))
    fireEvent.click(await row(view, 'notes.md'))
    expect(view.instance.getSnapshot().byWorkspace.a?.activeTabId).toBe('file:notes.md')

    fireEvent.click(view.getByRole('button', { name: '关闭此文件' }))
    expect(tabIds(view)).toEqual(['file:README.md'])
    expect(view.instance.getSnapshot().byWorkspace.a?.activeTabId).toBe('file:README.md')
    expect(await view.findByText('body of README.md')).toBeTruthy()
  })

  it('binds document chips to the context menu under the tab target kind, carrying the tab, its file, and its preview fact', async () => {
    const opened: { target: unknown }[] = []
    const menu = createContextMenuBindings((target) => { opened.push({ target }) }, () => true)
    const view = mountFiles(['README.md', 'notes.md'], { menu })
    fireEvent.doubleClick(await row(view, 'README.md'))
    fireEvent.click(await row(view, 'notes.md'))
    const [kept, preview] = within(strip(view)).getAllByRole('tab')
    // Right-click and the menu key both address the chip.
    fireEvent.contextMenu(chipOf(kept!), { clientX: 10, clientY: 20 })
    fireEvent.keyDown(chipOf(preview!), { key: 'ContextMenu' })
    expect(opened).toEqual([
      { target: { kind: 'workbenchTab', value: { sessionId: 's-a', tabId: 'file:README.md', path: 'README.md', preview: false } } },
      { target: { kind: 'workbenchTab', value: { sessionId: 's-a', tabId: 'file:notes.md', path: 'notes.md', preview: true } } },
    ])
  })

  it('leaves the document chips without any menu binding when the context-menu plugin is absent', async () => {
    const view = mountFiles(['README.md'], { withoutContextMenu: true })
    await open(view, 'README.md')
    const [tab] = within(strip(view)).getAllByRole('tab')
    fireEvent.contextMenu(chipOf(tab!), { clientX: 1, clientY: 2 })
    fireEvent.keyDown(chipOf(tab!), { key: 'ContextMenu' })
    // Without the plugin the chip keeps only its click and its double-click.
    fireEvent.doubleClick(chipOf(tab!))
    expect(pins(view)).toEqual([true])
    expect(view.getByRole('tab', { name: 'README.md' })).toBeTruthy()
  })
})

describe('workbench file menu and inline rename', () => {
  const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
  const docs: WorkspaceFileEntry = { name: 'docs', path: 'docs', kind: 'directory' }
  const readResult = (path: string) => ({ path, content: 'body', bytes: 4, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const })
  const fileTarget = { kind: 'file', value: { sessionId: sid('s-a'), path: 'README.md' } }

  it('binds file and directory rows to the context menu through right-click and the menu key, each under its own target kind', async () => {
    const opened: { target: unknown; point: { x: number; y: number } }[] = []
    const menu = createContextMenuBindings((target, point) => { opened.push({ target, point }) }, () => true)
    const linked: WorkspaceFileEntry = { name: 'linked', path: 'linked', kind: 'symlink' }
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme, docs, linked], truncated: false })),
    }, { menu })
    const row = await view.findByRole('button', { name: /^MDREADME\.md$/ })
    fireEvent.contextMenu(row, { clientX: 10, clientY: 20 })
    expect(opened).toEqual([{ target: fileTarget, point: { x: 10, y: 20 } }])
    fireEvent.keyDown(row, { key: 'F10', shiftKey: true })
    expect(opened).toHaveLength(2)
    expect(opened[1]?.target).toEqual(fileTarget)
    // A directory row addresses the directory family, so its menu carries
    // the folder actions.
    const directoryTarget = { kind: 'directory', value: { sessionId: sid('s-a'), path: 'docs' } }
    fireEvent.contextMenu(view.getByRole('button', { name: 'docs' }), { clientX: 30, clientY: 40 })
    expect(opened[2]).toEqual({ target: directoryTarget, point: { x: 30, y: 40 } })
    fireEvent.keyDown(view.getByRole('button', { name: 'docs' }), { key: 'ContextMenu' })
    expect(opened[3]?.target).toEqual(directoryTarget)
    // An unsupported entry is not a tree row and binds nothing.
    fireEvent.contextMenu(view.getByText('linked'), { clientX: 50, clientY: 60 })
    expect(opened).toHaveLength(4)
  })

  it('renders rows without any menu binding when the context-menu plugin is absent', async () => {
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme, docs], truncated: false })),
    }, { withoutContextMenu: true })
    const row = await view.findByRole('button', { name: /^MDREADME\.md$/ })
    fireEvent.contextMenu(row, { clientX: 1, clientY: 2 })
    fireEvent.keyDown(row, { key: 'ContextMenu' })
    expect(view.container.querySelector('[data-menu-button]')).toBeNull()
    expect(view.getByRole('button', { name: /^MDREADME\.md$/ })).toBeTruthy()
  })

  it('seats the shared menu button beside the open-external action with the file target and a name-bearing label', async () => {
    const seats: { name: string; props: { target: unknown; label: string; className?: string } }[] = []
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme, docs], truncated: false })),
    }, {
      renderFactorySlot: ((name: string, props: { target: unknown; label: string; className?: string }) => {
        seats.push({ name, props })
        return <button data-menu-button aria-label={props.label} />
      }) as never,
    })
    await view.findByRole('button', { name: /^MDREADME\.md$/ })
    expect(seats).toHaveLength(2)
    expect(seats[0]?.name).toBe('contextMenu.button')
    expect(seats[0]?.props.target).toEqual(fileTarget)
    expect(seats[0]?.props.label).toBe('“README.md”的文件操作')
    expect(typeof seats[0]?.props.className).toBe('string')
    const row = view.getByRole('button', { name: /^MDREADME\.md$/ })
    expect(row.parentElement?.querySelector('[data-menu-button]')).toBeTruthy()
    // The directory row seats the same button under its own target and a
    // folder label.
    expect(seats[1]?.name).toBe('contextMenu.button')
    expect(seats[1]?.props.target).toEqual({ kind: 'directory', value: { sessionId: sid('s-a'), path: 'docs' } })
    expect(seats[1]?.props.label).toBe('“docs”的文件夹操作')
    expect(view.getByRole('button', { name: 'docs' }).parentElement?.querySelector('[data-menu-button]')).toBeTruthy()
    // Without the plugin's seat the rows keep only their click.
    const bare = mountWorkbench({ listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })) })
    fireEvent.contextMenu(await bare.findByRole('button', { name: /^MDREADME\.md$/ }), { clientX: 1, clientY: 2 })
    expect(bare.container.querySelector('[data-menu-button]')).toBeNull()
  })

  it('renames the file inline: the request selects the name, Enter commits, the tab re-keys, the listings refresh, and focus lands on the renamed row', async () => {
    let name = 'README.md'
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({
      path: path ?? '', entries: path === undefined || path === '' ? [{ ...readme, name, path: name }] : [], truncated: false,
    }))
    const readFile = vi.fn(async (_workspaceId: WorkspaceId, path: string) => readResult(path))
    const renameEntry = vi.fn(async (_workspaceId: WorkspaceId, _oldPath: string, newPath: string) => {
      name = newPath.split('/').pop() ?? newPath
      return { ok: true as const, value: { renamed: true as const } }
    })
    const view = mountWorkbench({ listFiles, readFile, renameEntry })
    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    listFiles.mockClear()

    view.requestRename('README.md')
    const input = await view.findByRole('textbox', { name: '输入“README.md”的新名称' }) as HTMLInputElement
    expect(input.value).toBe('README.md')
    // The name is selected up to its extension, the way explorers rename.
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 6])
    expect(view.clearRenameRequest).toHaveBeenCalledOnce()
    expect(view.queryByRole('button', { name: /^MDREADME\.md$/ })).toBeNull()

    fireEvent.change(input, { target: { value: 'GUIDE.md' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => { expect(renameEntry).toHaveBeenCalledWith(wid('a'), 'README.md', 'GUIDE.md') })
    const renamedRow = await view.findByRole('button', { name: /^MDGUIDE\.md$/ })
    expect(view.queryByRole('textbox', { name: '输入“README.md”的新名称' })).toBeNull()
    expect(view.instance.getSnapshot().byWorkspace.a).toMatchObject({
      tabs: [{ id: 'file:GUIDE.md', path: 'GUIDE.md', title: 'GUIDE.md' }], activeTabId: 'file:GUIDE.md',
    })
    // The open document's tab follows the file, and both listings refresh.
    expect(await view.findByRole('tab', { name: 'GUIDE.md' })).toBeTruthy()
    expect(view.queryByRole('tab', { name: 'README.md' })).toBeNull()
    expect(listFiles).toHaveBeenCalledWith(wid('a'), undefined, expect.any(AbortSignal))
    await waitFor(() => { expect(document.activeElement).toBe(renamedRow) })
  })

  it('moves a file along a relative path and expands the destination chain', async () => {
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({
      path: path ?? '', entries: path === 'docs' ? [{ ...readme, name: 'Guide.md', path: 'docs/Guide.md' }] : path === undefined || path === '' ? [readme, docs] : [], truncated: false,
    }))
    const renameEntry = vi.fn(async () => ({ ok: true as const, value: { renamed: true as const } }))
    const view = mountWorkbench({ listFiles, renameEntry })
    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    listFiles.mockClear()
    view.requestRename('README.md')
    const input = await view.findByRole('textbox', { name: '输入“README.md”的新名称' })
    fireEvent.change(input, { target: { value: 'docs/Guide.md' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => { expect(renameEntry).toHaveBeenCalledWith(wid('a'), 'README.md', 'docs/Guide.md') })
    expect(view.instance.getSnapshot().byWorkspace.a?.expandedDirectories).toMatchObject({ '': true, docs: true })
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs[0]).toMatchObject({ id: 'file:docs/Guide.md', path: 'docs/Guide.md', title: 'Guide.md' })
    // The source and the destination directories both relist.
    await waitFor(() => {
      const paths = listFiles.mock.calls.map(call => call[1] ?? '')
      expect(paths).toContain('docs')
      expect(paths).toContain('')
    })
    await waitFor(() => { expect(document.activeElement).toBe(view.getByRole('button', { name: /^MDGuide\.md$/ })) })
  })

  it('surfaces an exists refusal under the input and lets Escape cancel without a second attempt', async () => {
    const renameEntry = vi.fn(async () => ({ ok: false as const, error: { code: 'exists', message: 'workspace entry "taken.md" already exists', details: {} } }))
    const view = mountWorkbench({ listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })), renameEntry })
    await view.findByRole('button', { name: /^MDREADME\.md$/ })
    view.requestRename('README.md')
    const input = await view.findByRole('textbox', { name: '输入“README.md”的新名称' })
    fireEvent.change(input, { target: { value: 'taken.md' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect((await view.findByRole('alert')).textContent).toBe('同名文件或文件夹已存在')
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs ?? []).toEqual([])
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(view.queryByRole('textbox', { name: '输入“README.md”的新名称' })).toBeNull()
    expect(view.queryByRole('alert')).toBeNull()
    expect(view.getByRole('button', { name: /^MDREADME\.md$/ })).toBeTruthy()
    expect(renameEntry).toHaveBeenCalledOnce()
  })

  it('refuses to rename a document with unsaved edits and keeps its path', async () => {
    const renameEntry = vi.fn(async () => ({ ok: true as const, value: { renamed: true as const } }))
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })),
      readFile: vi.fn(async (_workspaceId: WorkspaceId, path: string) => readResult(path)),
      renameEntry,
    })
    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    act(() => { view.instance.actions.setDocumentDirty(wid('a'), 'file:README.md', true) })
    view.requestRename('README.md')
    expect((await view.findByRole('alert')).textContent).toBe('「README.md」有未保存的修改，请先保存或放弃修改后再重命名')
    fireEvent.keyDown(view.getByRole('textbox', { name: '输入“README.md”的新名称' }), { key: 'Escape' })
    expect(renameEntry).not.toHaveBeenCalled()
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs[0]).toMatchObject({ id: 'file:README.md' })
  })

  it('renames a directory inline: the whole name is selected, Enter commits, the open tabs, expansions, and listings follow, and focus lands on the renamed row', async () => {
    let name = 'docs'
    const guide = (directory: string): WorkspaceFileEntry => ({ name: 'guide.md', path: `${directory}/guide.md`, kind: 'file' })
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({
      path: path ?? '',
      entries: path === name ? [guide(name)] : path === undefined || path === '' ? [readme, { ...docs, name, path: name }] : [],
      truncated: false,
    }))
    const readFile = vi.fn(async (_workspaceId: WorkspaceId, path: string) => readResult(path))
    const renameEntry = vi.fn(async (_workspaceId: WorkspaceId, _oldPath: string, newPath: string) => {
      name = newPath.split('/').pop() ?? newPath
      return { ok: true as const, value: { renamed: true as const } }
    })
    const view = mountWorkbench({ listFiles, readFile, renameEntry })
    fireEvent.click(await view.findByRole('button', { name: 'docs' }))
    fireEvent.click(await view.findByRole('button', { name: /^MDguide\.md$/ }))
    await view.findByRole('tab', { name: 'guide.md' })
    listFiles.mockClear()

    view.requestRename('docs', 'directory')
    const input = await view.findByRole('textbox', { name: '输入“docs”的新名称' }) as HTMLInputElement
    // A directory has no extension to keep: the whole name is selected.
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 4])
    expect(view.queryByRole('button', { name: 'docs' })).toBeNull()
    // The expanded directory keeps its children listed under the input.
    expect(view.getByRole('button', { name: /^MDguide\.md$/ })).toBeTruthy()

    fireEvent.change(input, { target: { value: 'manual' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => { expect(renameEntry).toHaveBeenCalledWith(wid('a'), 'docs', 'manual') })
    const renamedRow = await view.findByRole('button', { name: 'manual' })
    expect(view.queryByRole('textbox', { name: '输入“docs”的新名称' })).toBeNull()
    expect(view.instance.getSnapshot().byWorkspace.a).toMatchObject({
      tabs: [{ id: 'file:manual/guide.md', path: 'manual/guide.md', title: 'guide.md' }], activeTabId: 'file:manual/guide.md',
      expandedDirectories: { '': true, manual: true },
    })
    expect(await view.findByRole('tab', { name: 'guide.md' })).toBeTruthy()
    // The listing the directory left, and the moved directory's own listing
    // under its new name, both relist.
    await waitFor(() => {
      const paths = listFiles.mock.calls.map(call => call[1] ?? '')
      expect(paths).toContain('')
      expect(paths).toContain('manual')
    })
    expect(listFiles.mock.calls.map(call => call[1] ?? '')).not.toContain('docs')
    await waitFor(() => { expect(document.activeElement).toBe(renamedRow) })
  })

  it('moves a directory along a relative path, expands the destination chain, and relists its listed subtree', async () => {
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({
      path: path ?? '',
      entries: path === 'docs/images'
        ? [{ name: 'logo.png', path: 'docs/images/logo.png', kind: 'file' as const }]
        : path === 'docs'
          ? [{ name: 'images', path: 'docs/images', kind: 'directory' as const }]
          : path === undefined || path === '' ? [docs, { name: 'assets', path: 'assets', kind: 'directory' as const }] : [],
      truncated: false,
    }))
    const renameEntry = vi.fn(async () => ({ ok: true as const, value: { renamed: true as const } }))
    const view = mountWorkbench({ listFiles, renameEntry })
    fireEvent.click(await view.findByRole('button', { name: 'docs' }))
    fireEvent.click(await view.findByRole('button', { name: 'images' }))
    await view.findByRole('button', { name: /^PNGlogo\.png$/ })
    listFiles.mockClear()
    view.requestRename('docs', 'directory')
    const input = await view.findByRole('textbox', { name: '输入“docs”的新名称' })
    fireEvent.change(input, { target: { value: 'assets/v2/docs' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => { expect(renameEntry).toHaveBeenCalledWith(wid('a'), 'docs', 'assets/v2/docs') })
    await waitFor(() => {
      // The directory's own expansion and its children's follow it, and the
      // destination chain opens onto it.
      expect(view.instance.getSnapshot().byWorkspace.a?.expandedDirectories).toEqual({
        '': true, assets: true, 'assets/v2': true, 'assets/v2/docs': true, 'assets/v2/docs/images': true,
      })
      // Both listings the move touches, and the moved directory's own
      // listings under their new paths, re-read.
      const paths = listFiles.mock.calls.map(call => call[1] ?? '')
      expect(paths).toContain('assets')
      expect(paths).toContain('assets/v2/docs')
      expect(paths).toContain('assets/v2/docs/images')
    })
  })

  it('refuses to rename a directory while a document below it has unsaved edits, and only then', async () => {
    const renameEntry = vi.fn(async () => ({ ok: true as const, value: { renamed: true as const } }))
    const view = mountWorkbench({
      listFiles: vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({
        path: path ?? '',
        entries: path === 'docs' ? [{ ...readme, name: 'guide.md', path: 'docs/guide.md' }] : path === undefined || path === '' ? [docs] : [],
        truncated: false,
      })),
      readFile: vi.fn(async (_workspaceId: WorkspaceId, path: string) => readResult(path)),
      renameEntry,
    })
    fireEvent.click(await view.findByRole('button', { name: 'docs' }))
    fireEvent.click(await view.findByRole('button', { name: /^MDguide\.md$/ }))
    act(() => { view.instance.actions.setDocumentDirty(wid('a'), 'file:docs/guide.md', true) })
    view.requestRename('docs', 'directory')
    expect((await view.findByRole('alert')).textContent).toBe('「docs」里有未保存的修改，请先保存或放弃修改后再重命名')
    fireEvent.keyDown(view.getByRole('textbox', { name: '输入“docs”的新名称' }), { key: 'Escape' })
    expect(renameEntry).not.toHaveBeenCalled()
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs[0]).toMatchObject({ id: 'file:docs/guide.md' })
    // A dirty document elsewhere in the tree does not block the directory.
    act(() => {
      view.instance.actions.setDocumentDirty(wid('a'), 'file:docs/guide.md', false)
      view.instance.actions.setDocumentDirty(wid('a'), 'file:docs-old/note.md', true)
    })
    view.requestRename('docs', 'directory')
    await view.findByRole('textbox', { name: '输入“docs”的新名称' })
    expect(view.queryByRole('alert')).toBeNull()
  })

  it('surfaces an exists refusal under the directory input and leaves the tree as it was', async () => {
    const renameEntry = vi.fn(async () => ({ ok: false as const, error: { code: 'exists', message: 'workspace entry "taken" already exists', details: {} } }))
    const view = mountWorkbench({ listFiles: vi.fn(async () => ({ path: '', entries: [docs], truncated: false })), renameEntry })
    await view.findByRole('button', { name: 'docs' })
    view.requestRename('docs', 'directory')
    const input = await view.findByRole('textbox', { name: '输入“docs”的新名称' })
    fireEvent.change(input, { target: { value: 'taken' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect((await view.findByRole('alert')).textContent).toBe('同名文件或文件夹已存在')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(view.getByRole('button', { name: 'docs' })).toBeTruthy()
    expect(view.queryByRole('alert')).toBeNull()
    expect(renameEntry).toHaveBeenCalledOnce()
  })

  it('takes a rename request that was already waiting when the tree mounted', async () => {
    const renameEntry = vi.fn(async () => ({ ok: true as const, value: { renamed: true as const } }))
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })),
      renameEntry,
    }, { pendingRename: { path: 'README.md', kind: 'file' } })
    const input = await view.findByRole('textbox', { name: '输入“README.md”的新名称' })
    expect(view.clearRenameRequest).toHaveBeenCalledOnce()
    fireEvent.change(input, { target: { value: 'GUIDE.md' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => { expect(renameEntry).toHaveBeenCalledWith(wid('a'), 'README.md', 'GUIDE.md') })
  })

  it('cancels on Escape and on an unchanged blur without calling the Remote', async () => {
    const renameEntry = vi.fn(async () => ({ ok: true as const, value: { renamed: true as const } }))
    const view = mountWorkbench({ listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })), renameEntry })
    await view.findByRole('button', { name: /^MDREADME\.md$/ })
    view.requestRename('README.md')
    let input = await view.findByRole('textbox', { name: '输入“README.md”的新名称' })
    fireEvent.change(input, { target: { value: 'draft.md' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(view.queryByRole('textbox', { name: '输入“README.md”的新名称' })).toBeNull()
    view.requestRename('README.md')
    input = await view.findByRole('textbox', { name: '输入“README.md”的新名称' })
    fireEvent.blur(input)
    expect(view.queryByRole('textbox', { name: '输入“README.md”的新名称' })).toBeNull()
    expect(renameEntry).not.toHaveBeenCalled()
    // A changed blur commits instead.
    view.requestRename('README.md')
    input = await view.findByRole('textbox', { name: '输入“README.md”的新名称' })
    fireEvent.change(input, { target: { value: 'blurred.md' } })
    fireEvent.blur(input)
    await waitFor(() => { expect(renameEntry).toHaveBeenCalledWith(wid('a'), 'README.md', 'blurred.md') })
  })
})

describe('DirectoryChildren inline rename input', () => {
  it('does not commit a cancelled draft that blurs afterwards', async () => {
    const entry: WorkspaceFileEntry = { name: 'notes.md', path: 'notes.md', kind: 'file' }
    const onRenameSubmit = vi.fn()
    const view = render(
      <DirectoryChildren
        path=""
        depth={0}
        directories={{ '': { entries: [entry], truncated: false, loading: false } }}
        expanded={{}}
        activePath={undefined}
        canOpenPath={false}
        renameDraft={{ path: 'notes.md', kind: 'file', busy: false }}
        t={t}
        onToggle={vi.fn()}
        onOpen={vi.fn()}
        onPin={vi.fn()}
        onOpenExternal={vi.fn()}
        onCreateSubmit={vi.fn()}
        onCreateCancel={vi.fn()}
        onRenameSubmit={onRenameSubmit}
        onRenameCancel={vi.fn()}
      />,
    )
    const input = view.getByRole('textbox', { name: '输入“notes.md”的新名称' })
    fireEvent.change(input, { target: { value: 'renamed.md' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    fireEvent.blur(input)
    expect(onRenameSubmit).not.toHaveBeenCalled()
  })
})

describe('workbench inline rename edge cases', () => {
  const file = (path: string): WorkspaceFileEntry => ({ name: path.split('/').pop() ?? path, path, kind: 'file' })
  const dir = (path: string): WorkspaceFileEntry => ({ name: path.split('/').pop() ?? path, path, kind: 'directory' })

  it('selects the whole name of a file without an extension and cancels an emptied value on blur', async () => {
    const makefile = file('Makefile')
    const renameEntry = vi.fn(async () => ({ ok: true as const, value: { renamed: true as const } }))
    const view = mountWorkbench({ listFiles: vi.fn(async () => ({ path: '', entries: [makefile], truncated: false })), renameEntry })
    await view.findByRole('button', { name: /^TXTMakefile$/ })
    view.requestRename('Makefile')
    const input = await view.findByRole('textbox', { name: '输入“Makefile”的新名称' }) as HTMLInputElement
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 8])
    // Any other key edits the draft instead of settling it.
    fireEvent.keyDown(input, { key: 'a' })
    expect(view.getByRole('textbox', { name: '输入“Makefile”的新名称' })).toBeTruthy()
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.blur(input)
    expect(view.queryByRole('textbox')).toBeNull()
    expect(renameEntry).not.toHaveBeenCalled()
  })

  it('commits once while the rename is in flight, and relists Git beside the tree', async () => {
    const pending = Promise.withResolvers<{ ok: true; value: { renamed: true } }>()
    const renameEntry = vi.fn(() => pending.promise)
    const gitStatus = vi.fn(async () => ({ branch: 'main', upstream: null, ahead: null, behind: null, entries: [], truncated: false }))
    const gitCommits = vi.fn(async () => ({ commits: [], truncated: false }))
    const view = mountWorkbench({ listFiles: vi.fn(async () => ({ path: '', entries: [file('a.ts')], truncated: false })), renameEntry, gitStatus, gitCommits })
    await view.findByRole('button', { name: /^TSa\.ts$/ })
    fireEvent.click(view.getByRole('tab', { name: '变更' }))
    await waitFor(() => { expect(gitStatus).toHaveBeenCalledOnce() })
    fireEvent.click(view.getByRole('tab', { name: '文件' }))
    view.requestRename('a.ts')
    const input = await view.findByRole('textbox', { name: '输入“a.ts”的新名称' })
    fireEvent.change(input, { target: { value: 'b.ts' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(view.getByRole('textbox', { name: '输入“a.ts”的新名称' }), { key: 'Enter' })
    expect(renameEntry).toHaveBeenCalledOnce()
    pending.resolve({ ok: true, value: { renamed: true } })
    // A move changes the Git status list, so the Git view refreshes with it.
    await waitFor(() => { expect(gitStatus).toHaveBeenCalledTimes(2) })
    expect(gitCommits).toHaveBeenCalledTimes(2)
  })

  it('renames a nested file inside its own directory', async () => {
    let name = 'guide.md'
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({
      path: path ?? '',
      entries: path === 'docs' ? [{ ...file('guide.md'), name, path: `docs/${name}` }] : path === undefined || path === '' ? [dir('docs')] : [],
      truncated: false,
    }))
    const renameEntry = vi.fn(async (_workspaceId: WorkspaceId, _oldPath: string, newPath: string) => {
      name = newPath.split('/').pop() ?? newPath
      return { ok: true as const, value: { renamed: true as const } }
    })
    const view = mountWorkbench({ listFiles, renameEntry })
    fireEvent.click(await view.findByRole('button', { name: 'docs' }))
    await view.findByRole('button', { name: /^MDguide\.md$/ })
    view.requestRename('docs/guide.md')
    const input = await view.findByRole('textbox', { name: '输入“guide.md”的新名称' })
    fireEvent.change(input, { target: { value: 'manual.md' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => { expect(renameEntry).toHaveBeenCalledWith(wid('a'), 'docs/guide.md', 'docs/manual.md') })
    await view.findByRole('button', { name: /^MDmanual\.md$/ })
  })

  it('moves a file into a deeper new chain and expands every level of it', async () => {
    const renameEntry = vi.fn(async () => ({ ok: true as const, value: { renamed: true as const } }))
    const view = mountWorkbench({ listFiles: vi.fn(async () => ({ path: '', entries: [file('a.ts')], truncated: false })), renameEntry })
    await view.findByRole('button', { name: /^TSa\.ts$/ })
    view.requestRename('a.ts')
    const input = await view.findByRole('textbox', { name: '输入“a.ts”的新名称' })
    fireEvent.change(input, { target: { value: 'lib/deep/nested/a.ts' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(view.instance.getSnapshot().byWorkspace.a?.expandedDirectories).toMatchObject({ '': true, lib: true, 'lib/deep': true, 'lib/deep/nested': true })
    })
  })

  it('shows a Host refusal other than exists verbatim under the input', async () => {
    const renameEntry = vi.fn(async () => ({ ok: false as const, error: { code: 'io', message: 'disk gone', details: {} } }))
    const view = mountWorkbench({ listFiles: vi.fn(async () => ({ path: '', entries: [file('a.ts')], truncated: false })), renameEntry })
    await view.findByRole('button', { name: /^TSa\.ts$/ })
    view.requestRename('a.ts')
    const input = await view.findByRole('textbox', { name: '输入“a.ts”的新名称' })
    fireEvent.change(input, { target: { value: 'b.ts' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect((await view.findByRole('alert')).textContent).toBe('disk gone')
  })

  it('ignores a reply that lands after the operator moved on to another file', async () => {
    type Reply = { ok: boolean; error?: { code: string; message: string; details: {} }; value?: { renamed: true } }
    const first = Promise.withResolvers<Reply>()
    const second = Promise.withResolvers<Reply>()
    const renameEntry = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
    const view = mountWorkbench({ listFiles: vi.fn(async () => ({ path: '', entries: [file('a.ts'), file('b.ts')], truncated: false })), renameEntry })
    await view.findByRole('button', { name: /^TSa\.ts$/ })
    view.requestRename('a.ts')
    fireEvent.change(view.getByRole('textbox', { name: '输入“a.ts”的新名称' }), { target: { value: 'c.ts' } })
    fireEvent.keyDown(view.getByRole('textbox', { name: '输入“a.ts”的新名称' }), { key: 'Enter' })
    // The first rename is still in flight when the operator cancels and
    // starts another; its late failure belongs to a draft that is gone.
    fireEvent.keyDown(view.getByRole('textbox', { name: '输入“a.ts”的新名称' }), { key: 'Escape' })
    view.requestRename('b.ts')
    first.resolve({ ok: false, error: { code: 'exists', message: 'taken', details: {} } })
    await Promise.resolve()
    expect(view.queryByRole('alert')).toBeNull()
    expect(view.getByRole('textbox', { name: '输入“b.ts”的新名称' })).toBeTruthy()
    // A late success still landed on disk: the account follows the file even
    // though the draft moved on.
    fireEvent.change(view.getByRole('textbox', { name: '输入“b.ts”的新名称' }), { target: { value: 'd.ts' } })
    fireEvent.keyDown(view.getByRole('textbox', { name: '输入“b.ts”的新名称' }), { key: 'Enter' })
    fireEvent.keyDown(view.getByRole('textbox', { name: '输入“b.ts”的新名称' }), { key: 'Escape' })
    second.resolve({ ok: true, value: { renamed: true } })
    await Promise.resolve()
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs).toEqual([])
    expect(view.queryByRole('textbox')).toBeNull()
    expect(view.queryByRole('alert')).toBeNull()
  })
})

describe('workbench session-activity revalidation', () => {
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  const file = (name: string): WorkspaceFileEntry => ({ name, path: name, kind: 'file' })

  it('revalidates loaded directories and git after same-workspace session activity', async () => {
    const listFiles = vi.fn()
      .mockResolvedValueOnce({ path: '', entries: [file('stale.ts')], truncated: false })
      .mockResolvedValue({ path: '', entries: [file('fresh.ts')], truncated: false })
    const gitStatus = vi.fn()
      .mockResolvedValueOnce({ branch: 'main', entries: [], truncated: false })
      .mockResolvedValue({ branch: 'main', entries: [{ path: 'fresh.ts', indexStatus: '?', worktreeStatus: '?' }], truncated: false })
    const gitCommits = vi.fn(async () => ({ commits: [], truncated: false }))
    const view = mountWorkbench({ listFiles, gitStatus, gitCommits })

    await waitFor(() => { expect(view.getByRole('button', { name: /stale\.ts/ })).toBeTruthy() })
    fireEvent.click(view.getByRole('tab', { name: '变更' }))
    await waitFor(() => { expect(gitStatus).toHaveBeenCalledTimes(1) })
    // First data landing stamps the activity watermark; identical activity
    // must not revalidate even after the debounce window passes.
    await sleep(650)
    expect(listFiles).toHaveBeenCalledTimes(1)
    expect(gitStatus).toHaveBeenCalledTimes(1)

    // A new session event in this workspace's cwd revalidates BOTH surfaces
    // and swaps in the new data without a manual refresh gesture.
    view.bumpActivity('s-a', 100)
    await waitFor(() => { expect(listFiles).toHaveBeenCalledTimes(2) }, { timeout: 2_000 })
    await waitFor(() => { expect(gitStatus).toHaveBeenCalledTimes(2) }, { timeout: 2_000 })
    // The hidden Files directory (mounted across sections) holds the other
    // row of that name.
    await waitFor(() => { expect(view.getAllByText('fresh.ts').length).toBeGreaterThan(1) })
    fireEvent.click(view.getByRole('tab', { name: '文件' }))
    await waitFor(() => { expect(view.getByRole('button', { name: /fresh\.ts/ })).toBeTruthy() })
    expect(view.queryByRole('button', { name: /stale\.ts/ })).toBeNull()
    view.unmount()
  }, 10_000)

  it('collapses bursts of activity into one debounced revalidation', async () => {
    const listFiles = vi.fn(async () => ({ path: '', entries: [], truncated: false }))
    const view = mountWorkbench({ listFiles })
    await waitFor(() => { expect(listFiles).toHaveBeenCalledTimes(1) })
    await sleep(650)

    view.bumpActivity('s-a', 100)
    await sleep(200)
    view.bumpActivity('s-a', 200)
    await sleep(700)
    expect(listFiles).toHaveBeenCalledTimes(2)
    view.unmount()
  }, 10_000)

  it('ignores activity from sessions outside the workspace cwd', async () => {
    const listFiles = vi.fn(async () => ({ path: '', entries: [], truncated: false }))
    const view = mountWorkbench({ listFiles })
    await waitFor(() => { expect(listFiles).toHaveBeenCalledTimes(1) })
    await sleep(650)

    view.bumpActivity('s-b', 100)
    await sleep(700)
    expect(listFiles).toHaveBeenCalledTimes(1)
    view.unmount()
  }, 10_000)

  it('refreshes on the next mount when the signal moves while unmounted', async () => {
    const listFiles = vi.fn(async () => ({ path: '', entries: [], truncated: false }))
    const instance = createWorkspaceWorkbenchStore().create()
    const view = mountWorkbench({ listFiles }, { store: instance })
    await waitFor(() => { expect(listFiles).toHaveBeenCalledTimes(1) })
    await sleep(50)

    view.mutateSession('s-a', { updatedAt: 100 })
    view.unmount()
    const remounted = mountWorkbench({ listFiles }, { store: instance, initialSessions: { 's-a': { updatedAt: 100 } } })
    await waitFor(() => { expect(listFiles).toHaveBeenCalledTimes(2) }, { timeout: 2_000 })
    remounted.unmount()
  }, 10_000)
})

describe('workbench open-in-default-application actions', () => {
  it('resolves the tree row action through the workspace root and hides it without the capability', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const docs: WorkspaceFileEntry = { name: 'docs', path: 'docs', kind: 'directory' }
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({ path: path ?? '', entries: path === undefined || path === '' ? [readme, docs] : [], truncated: false }))
    const openPath = vi.fn(async () => {})
    const view = mountWorkbench({ listFiles, openPath }, { canOpenPath: true })

    const action = await view.findByRole('button', { name: '在默认应用中打开“README.md”' })
    fireEvent.click(action)
    expect(openPath).toHaveBeenCalledWith('/projects/a/README.md')
    // A directory row hands its folder to the file manager.
    fireEvent.click(view.getByRole('button', { name: '在文件管理器中打开“docs”' }))
    expect(openPath).toHaveBeenCalledWith('/projects/a/docs')
    // The row itself still opens the preview, not the external application.
    fireEvent.click(view.getByRole('button', { name: /^MDREADME\.md$/ }))
    expect(openPath).toHaveBeenCalledTimes(2)
    view.unmount()

    const hidden = mountWorkbench({ listFiles, openPath }, { canOpenPath: false })
    await hidden.findByRole('button', { name: /^MDREADME\.md$/ })
    expect(hidden.queryByRole('button', { name: '在默认应用中打开“README.md”' })).toBeNull()
    expect(hidden.queryByRole('button', { name: '在文件管理器中打开“docs”' })).toBeNull()
    hidden.unmount()
  })

  it('announces an open failure as a diagnostic without breaking the tree or preview', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const listFiles = vi.fn(async () => ({ path: '', entries: [readme], truncated: false }))
    const readFile = vi.fn(async () => ({ path: 'README.md', content: 'body', bytes: 4, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const }))
    const openPath = vi.fn(async () => { throw new Error('no desktop') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const view = mountWorkbench({ listFiles, readFile, openPath }, { canOpenPath: true })

    fireEvent.click(await view.findByRole('button', { name: '在默认应用中打开“README.md”' }))
    fireEvent.click(view.getByRole('button', { name: /^MDREADME\.md$/ }))
    const preview = await view.findByRole('region', { name: '工作区文件预览' })
    fireEvent.click(within(preview).getByRole('button', { name: '在默认应用中打开此文件' }))
    await waitFor(() => { expect(warn).toHaveBeenCalledTimes(2) })
    expect(warn).toHaveBeenCalledWith('open in default application failed:', expect.objectContaining({ message: 'no desktop' }))
    // The affordances stay usable after the failed hand-off.
    expect(within(preview).getByRole('button', { name: '在默认应用中打开此文件' })).toBeTruthy()
    warn.mockRestore()
    view.unmount()
  })

  it('offers the preview header action in the drawer workbench too', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const listFiles = vi.fn(async () => ({ path: '', entries: [readme], truncated: false }))
    const readFile = vi.fn(async () => ({ path: 'README.md', content: 'body', bytes: 4, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const }))
    const openPath = vi.fn(async () => {})
    const view = mountWorkbench({ listFiles, readFile, openPath }, { canOpenPath: true, drawer: true })

    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    fireEvent.click(within(region).getByRole('button', { name: '在默认应用中打开此文件' }))
    expect(openPath).toHaveBeenCalledWith('/projects/a/README.md')
    view.unmount()
  })

  it('offers the preview header action for a loaded file only with the capability', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const listFiles = vi.fn(async () => ({ path: '', entries: [readme], truncated: false }))
    const readFile = vi.fn(async () => ({ path: 'README.md', content: 'body', bytes: 4, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const }))
    const openPath = vi.fn(async () => {})
    const view = mountWorkbench({ listFiles, readFile, openPath }, { canOpenPath: true })

    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    const preview = await view.findByRole('region', { name: '工作区文件预览' })
    const headerAction = within(preview).getByRole('button', { name: '在默认应用中打开此文件' })
    fireEvent.click(headerAction)
    expect(openPath).toHaveBeenCalledWith('/projects/a/README.md')
    view.unmount()

    const incapable = mountWorkbench({ listFiles, readFile, openPath }, { canOpenPath: false })
    fireEvent.click(await incapable.findByRole('button', { name: /^MDREADME\.md$/ }))
    const barePreview = await incapable.findByRole('region', { name: '工作区文件预览' })
    expect(within(barePreview).queryByRole('button', { name: '在默认应用中打开此文件' })).toBeNull()
    incapable.unmount()
  })
})

describe('workbench watch-driven file refresh', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  const advance = async (ms: number): Promise<void> => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  }

  it('watches expanded directories, silently relists on change frames, and skips collapsed ones', async () => {
    const src: WorkspaceFileEntry = { name: 'src', path: 'src', kind: 'directory' }
    const stale: WorkspaceFileEntry = { name: 'stale.ts', path: 'stale.ts', kind: 'file' }
    const fresh: WorkspaceFileEntry = { name: 'fresh.ts', path: 'fresh.ts', kind: 'file' }
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({
      path: path ?? '',
      entries: path === 'src' ? [] : [src, listFiles.mock.calls.length === 1 ? stale : fresh],
      truncated: false,
    }))
    const channel = new WatchChannel()
    const view = mountWorkbench({ listFiles }, { watchFiles: channel.watch })
    await advance(0)
    // Only the expanded root is watched; the collapsed src directory is not.
    expect(channel.signals).toHaveLength(1)

    channel.emit({ kind: 'ready' })
    channel.emit({ kind: 'change', change: { absolutePath: '/projects/a/stale.ts', version: '1' } })
    channel.emit({ kind: 'change', change: { absolutePath: '/projects/a/fresh.ts', absent: true } })
    await advance(100)
    expect(listFiles).toHaveBeenCalledTimes(1)
    await advance(300)
    expect(listFiles).toHaveBeenCalledTimes(2)
    expect(listFiles).toHaveBeenLastCalledWith(wid('a'), undefined, expect.any(AbortSignal))
    expect(view.getByRole('button', { name: /fresh\.ts/ })).toBeTruthy()
    expect(view.queryByRole('button', { name: /stale\.ts/ })).toBeNull()

    // Expanding a directory starts its watch; collapsing stops it.
    fireEvent.click(view.getByRole('button', { name: /src/ }))
    await advance(0)
    expect(channel.signals).toHaveLength(2)
    fireEvent.click(view.getByRole('button', { name: /src/ }))
    await advance(0)
    expect(channel.signals[1]?.aborted).toBe(true)
    expect(channel.signals[0]?.aborted).toBe(false)
    view.unmount()
    await advance(0)
    expect(channel.signals[0]?.aborted).toBe(true)
  })

  it('drops to manual refresh after repeated stream failures and keeps the refresh button working', async () => {
    const stale: WorkspaceFileEntry = { name: 'stale.ts', path: 'stale.ts', kind: 'file' }
    const listFiles = vi.fn(async () => ({ path: '', entries: [stale], truncated: false }))
    const channel = new WatchChannel()
    channel.autoFail = new Error('watch stream down')
    const view = mountWorkbench({ listFiles }, { watchFiles: channel.watch })
    await advance(0)
    expect(channel.signals).toHaveLength(1)
    // Five consecutive failures with jittered capped backoff stay under 15s.
    await advance(15_000)
    expect(view.getByText('实时刷新已暂停，请使用刷新按钮')).toBeTruthy()
    expect(view.instance.getSnapshot().byWorkspace.a?.fileWatch).toBe('manual')
    expect(channel.signals.every(signal => signal.aborted)).toBe(true)

    // The manual refresh button remains the relist trigger.
    fireEvent.click(view.getByRole('button', { name: '刷新文件树' }))
    await advance(0)
    expect(listFiles).toHaveBeenCalledTimes(2)
    view.unmount()
  })

  it('never watches when the runtime watch subscription is absent', async () => {
    const listFiles = vi.fn(async () => ({ path: '', entries: [], truncated: false }))
    const view = mountWorkbench({ listFiles })
    await advance(5_000)
    expect(listFiles).toHaveBeenCalledTimes(1)
    view.unmount()
  })
})

describe('workbench open-tab staleness re-reads', () => {
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  const file = (name: string): WorkspaceFileEntry => ({ name, path: name, kind: 'file' })
  const read = (path: string, content: string) => ({
    path, content, bytes: content.length, truncated: false,
    encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const,
  })

  it('re-reads open file tabs when session activity revalidates the workspace', async () => {
    const listFiles = vi.fn(async () => ({ path: '', entries: [file('notes.txt')], truncated: false }))
    const readFile = vi.fn()
      .mockResolvedValueOnce(read('notes.txt', 'old body'))
      .mockResolvedValue(read('notes.txt', 'fresh body'))
    const view = mountWorkbench({ listFiles, readFile })
    fireEvent.click(await view.findByRole('button', { name: /notes\.txt/ }))
    expect(await view.findByText('old body')).toBeTruthy()
    await sleep(650)
    expect(readFile).toHaveBeenCalledTimes(1)

    view.bumpActivity('s-a', 100)
    await waitFor(() => { expect(view.getByText('fresh body')).toBeTruthy() }, { timeout: 2_000 })
    expect(readFile).toHaveBeenCalledTimes(2)
    view.unmount()
  }, 10_000)

  it('re-reads only the watched directory clean tabs on change frames, even after collapse', async () => {
    const src: WorkspaceFileEntry = { name: 'src', path: 'src', kind: 'directory' }
    const nested: WorkspaceFileEntry = { name: 'b.md', path: 'src/b.md', kind: 'file' }
    const listFiles = vi.fn(async (_workspaceId: WorkspaceId, path?: string) => ({
      path: path ?? '',
      entries: path === 'src' ? [nested] : [src, file('a.txt')],
      truncated: false,
    }))
    const readFile = vi.fn(async (_workspaceId: WorkspaceId, path: string) => read(path, `body of ${path}`))
    const channel = new WatchChannel()
    const view = mountWorkbench({ listFiles, readFile }, { watchFiles: channel.watch })
    await sleep(50)
    fireEvent.click(view.getByRole('button', { name: 'TXTa.txt' }))
    await waitFor(() => { expect(view.getByText('body of a.txt')).toBeTruthy() })
    // Kept open, as a double-click or an edit would leave it, so the nested
    // document joins its row instead of taking its place.
    act(() => { view.instance.actions.pinTab(wid('a'), 'file:a.txt') })
    fireEvent.click(view.getByRole('button', { name: /src/ }))
    fireEvent.click(await view.findByRole('button', { name: 'MDb.md' }))
    await waitFor(() => { expect(view.getByText('body of src/b.md')).toBeTruthy() })
    expect(readFile).toHaveBeenCalledTimes(2)
    // A dirty document keeps its stale notice instead of being clobbered.
    view.instance.actions.setDocumentDirty(wid('a'), 'file:a.txt', true)

    // A change frame for src re-reads only src's own clean file tabs.
    channel.emit({ kind: 'change', change: { absolutePath: '/projects/a/src/b.md', version: '2' } })
    await sleep(450)
    expect(readFile.mock.calls.filter(call => call[1] === 'a.txt')).toHaveLength(1)
    expect(readFile.mock.calls.filter(call => call[1] === 'src/b.md')).toHaveLength(2)

    // The dirty document keeps its stale notice: the tree refresh re-reads
    // the clean tab but never clobbers unsaved edits.
    view.instance.actions.setDocumentDirty(wid('a'), 'file:a.txt', true)
    fireEvent.click(view.getByRole('button', { name: '刷新文件树' }))
    await waitFor(() => { expect(readFile.mock.calls.filter(call => call[1] === 'src/b.md')).toHaveLength(3) })
    expect(readFile.mock.calls.filter(call => call[1] === 'a.txt')).toHaveLength(1)
    expect(readFile).toHaveBeenCalledTimes(4)
    // Selecting a tab in the strip never re-reads it.
    fireEvent.click(view.getByRole('tab', { name: 'a.txt' }))
    expect(readFile).toHaveBeenCalledTimes(4)
    view.unmount()
  }, 10_000)

  it('keeps an explicit encoding across silent re-reads and covers binary tabs on refresh', async () => {
    const pixel: WorkspaceFileEntry = { name: 'pixel.png', path: 'pixel.png', kind: 'file' }
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const listFiles = vi.fn(async () => ({ path: '', entries: [pixel, readme], truncated: false }))
    const readFile = vi.fn(async () => ({
      path: 'README.md', content: 'body', bytes: 4, truncated: false,
      encoding: 'windows-1252', encodingSource: 'explicit' as const, bom: false, eol: 'LF' as const,
    }))
    const readBinaryFile = vi.fn(async (_workspaceId: WorkspaceId, path: string) => ({
      path, dataBase64: 'AAEC', mediaType: 'image/png', bytes: 3,
    }))
    const view = mountWorkbench({ listFiles, readFile, readBinaryFile })
    fireEvent.click(await view.findByRole('button', { name: /README\.md$/ }))
    await waitFor(() => { expect(readFile).toHaveBeenCalledTimes(1) })
    // Kept open, as a double-click or an edit would leave it, so the binary
    // tab joins its row instead of taking its place.
    act(() => { view.instance.actions.pinTab(wid('a'), 'file:README.md') })
    fireEvent.click(view.getByRole('button', { name: /pixel\.png$/ }))
    await waitFor(() => { expect(readBinaryFile).toHaveBeenCalledTimes(1) })

    fireEvent.click(view.getByRole('button', { name: '刷新文件树' }))
    await waitFor(() => { expect(readFile).toHaveBeenCalledTimes(2) })
    await waitFor(() => { expect(readBinaryFile).toHaveBeenCalledTimes(2) })
    // The operator's explicit encoding choice rides the re-read.
    expect(readFile).toHaveBeenLastCalledWith(wid('a'), 'README.md', { encoding: 'windows-1252' }, expect.any(AbortSignal))
    view.unmount()
  })

  it('skips re-reads for tabs still loading or failed and warns on re-read failures', async () => {
    const slow: WorkspaceFileEntry = { name: 'slow.txt', path: 'slow.txt', kind: 'file' }
    const broken: WorkspaceFileEntry = { name: 'broken.ts', path: 'broken.ts', kind: 'file' }
    const pixel: WorkspaceFileEntry = { name: 'pixel.png', path: 'pixel.png', kind: 'file' }
    const listFiles = vi.fn(async () => ({ path: '', entries: [slow, broken, pixel], truncated: false }))
    let releaseSlow: ((value: ReturnType<typeof read>) => void) | undefined
    const readFile = vi.fn((_workspaceId: WorkspaceId, path: string): Promise<ReturnType<typeof read>> => {
      if (path === 'slow.txt') {
        return new Promise<ReturnType<typeof read>>((resolve: (value: ReturnType<typeof read>) => void) => {
          releaseSlow = (value: ReturnType<typeof read>) => { resolve(value) }
        })
      }
      return Promise.reject(new Error('read failed'))
    })
    const readBinaryFile = vi.fn()
      .mockResolvedValueOnce({ path: 'pixel.png', dataBase64: 'AAEC', mediaType: 'image/png', bytes: 3 })
      .mockRejectedValue(new Error('binary gone'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const view = mountWorkbench({ listFiles, readFile, readBinaryFile })
    // Each tab is kept open as it opens, so the next one joins the row
    // instead of taking the preview tab's place.
    const keep = (id: string) => { act(() => { view.instance.actions.pinTab(wid('a'), id) }) }
    fireEvent.click(await view.findByRole('button', { name: 'TXTslow.txt' }))
    keep('file:slow.txt')
    fireEvent.click(view.getByRole('button', { name: 'TSbroken.ts' }))
    expect(await view.findByText('read failed')).toBeTruthy()
    keep('file:broken.ts')
    fireEvent.click(view.getByRole('button', { name: /pixel\.png$/ }))
    expect(await view.findByRole('img', { name: 'pixel.png' })).toBeTruthy()
    // slow.txt is still loading and broken.ts has failed: the tree refresh
    // re-reads neither. The settled binary tab re-reads; its failure only
    // warns and keeps the rendered bytes.
    fireEvent.click(view.getByRole('button', { name: '刷新文件树' }))
    await waitFor(() => { expect(warn).toHaveBeenCalledWith('silent re-read failed:', 'binary gone') })
    expect(readFile.mock.calls.filter(call => call[1] === 'slow.txt')).toHaveLength(1)
    expect(readFile.mock.calls.filter(call => call[1] === 'broken.ts')).toHaveLength(1)
    expect(view.getByRole('img', { name: 'pixel.png' })).toBeTruthy()
    releaseSlow?.(read('slow.txt', 'slow body'))

    // A later refresh whose text re-read fails warns once and keeps the
    // rendered content instead of flashing the tab empty.
    readFile.mockImplementation(async (_workspaceId: WorkspaceId, path: string) => read(path, 'never seen'))
    fireEvent.click(await view.findByRole('tab', { name: /^slow\.txt$/ }))
    await waitFor(() => { expect(view.getByText('slow body')).toBeTruthy() })
    readFile.mockRejectedValue(new Error('gone'))
    fireEvent.click(view.getByRole('button', { name: '刷新文件树' }))
    await waitFor(() => { expect(warn).toHaveBeenCalledWith('silent re-read failed:', 'gone') })
    expect(view.getByText('slow body')).toBeTruthy()
    warn.mockRestore()
    view.unmount()
  })
})

describe('preview-document dirty guard', () => {
  it('confirms before closing a dirty document tab and keeps it on cancel', async () => {
    const store = createWorkspaceWorkbenchStore().create()
    store.actions.openTab(workspace('a', 's-a').workspaceId, {
      id: 'file:src/main.ts', path: 'src/main.ts', title: 'main.ts', kind: 'code', loading: false, content: 'x\n',
    })
    let seat: { onDirtyChange(dirty: boolean): void; onRequestClose(path: string, title: string): void } | undefined
    const renderSlot = ((key: string, owner: unknown) => {
      if (key !== 'workbench.preview.document') return null
      seat = owner as typeof seat
      return <div data-editor-occupant tabIndex={-1}>editor</div>
    }) as unknown as WorkspaceWorkbenchProps['renderSlot']
    const accountStore = store as unknown as { getSnapshot(): { byWorkspace: Record<string, { tabs: unknown[] }> } }
    // Edit mode is a per-tab store fact, so seeding it mounts the occupant.
    store.actions.setPreviewMode(workspace('a', 's-a').workspaceId, 'file:src/main.ts', 'edit')
    const view = mountWorkbench({}, { drawer: true, store, renderSlot })
    expect(accountStore.getSnapshot().byWorkspace[workspace('a', 's-a').workspaceId as string]?.tabs).toHaveLength(1)
    await waitFor(() => { expect(view.container.querySelector('[data-editor-occupant]')).toBeTruthy() })
    act(() => { seat?.onDirtyChange(true) })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const close = view.container.querySelector('[role="tablist"] [aria-label="关闭 main.ts"]') as HTMLButtonElement
    fireEvent.click(close)
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('main.ts'))
    expect(accountStore.getSnapshot().byWorkspace[workspace('a', 's-a').workspaceId as string]?.tabs).toHaveLength(1)
    confirmSpy.mockReturnValue(true)
    fireEvent.click(close)
    expect(accountStore.getSnapshot().byWorkspace[workspace('a', 's-a').workspaceId as string]?.tabs).toHaveLength(0)
  })
})

/** The owner handle a mounted editor occupant receives for one document. */
interface OccupantOwner { path: string; onDirtyChange(dirty: boolean): void; onRequestClose(): void }

describe('preview-document dirty guard through the workbench', () => {
  const main: WorkspaceFileEntry = { name: 'main.ts', path: 'main.ts', kind: 'file' }
  const occupant = (owners: OccupantOwner[]) => ((key: string, owner: unknown) => {
    if (key !== 'workbench.preview.document') return null
    owners.push(owner as OccupantOwner)
    return <div data-editor-occupant tabIndex={-1}>editor</div>
  }) as never

  // A narrow column shows the document in the directory's place, so closing
  // the last tab hands the section back to the directory and the surface
  // leaves with its document: every close path below is observable as that
  // hand-over.
  const mount = async () => {
    const owners: OccupantOwner[] = []
    const slot = occupant(owners)
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [main], truncated: false })),
      readFile: vi.fn(async (_workspaceId: WorkspaceId, path: string) => ({
        path, content: 'x\n', bytes: 2, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const,
      })),
    }, { renderSlot: slot, width: NARROW_WIDTH })
    fireEvent.click(await view.findByRole('button', { name: /^TSmain\.ts$/ }))
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    // A freshly opened document shows its rendered preview; the occupant mounts on Edit.
    await within(region).findByText('x')
    expect(owners).toHaveLength(0)
    fireEvent.click(within(region).getByRole('button', { name: '编辑' }))
    await waitFor(() => { expect(owners.length).toBeGreaterThan(0) })
    const latest = (): OccupantOwner => owners.at(-1) as OccupantOwner
    const account = () => view.instance.getSnapshot().byWorkspace.a
    /** The tab's own close button, seated in the Files toolbar above the document. */
    const closeTab = () => view.getByRole('button', { name: '关闭 main.ts' })
    return { view, region, latest, account, closeTab }
  }

  it('closes a clean tab without confirming and after the dirty fact is cleared', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { latest, account, closeTab } = await mount()
    act(() => { latest().onDirtyChange(true) })
    act(() => { latest().onDirtyChange(false) })
    fireEvent.click(closeTab())
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(account()?.tabs).toHaveLength(0)
  })

  it('keeps a dirty tab on a dismissed confirmation and closes it once confirmed', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { latest, account, closeTab } = await mount()
    act(() => { latest().onDirtyChange(true) })
    fireEvent.click(closeTab())
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('main.ts'))
    expect(account()?.tabs).toHaveLength(1)
    confirmSpy.mockReturnValue(true)
    fireEvent.click(closeTab())
    expect(account()?.tabs).toHaveLength(0)
  })

  it('confirms before closing the document from its header over a dirty document', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { view, region, latest } = await mount()
    act(() => { latest().onDirtyChange(true) })
    fireEvent.click(within(region).getByRole('button', { name: '关闭此文件' }))
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('main.ts'))
    expect(region.isConnected).toBe(true)
    confirmSpy.mockReturnValue(true)
    fireEvent.click(within(region).getByRole('button', { name: '关闭此文件' }))
    // A confirmed close leaves no document: the directory comes back and the
    // surface leaves with it.
    await waitFor(() => { expect(region.isConnected).toBe(false) })
    expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull()
  })

  it('honours a close request from the editor only after confirming a dirty document', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { region, latest } = await mount()
    act(() => { latest().onDirtyChange(true) })
    act(() => { latest().onRequestClose() })
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('main.ts'))
    expect(region.isConnected).toBe(true)
    confirmSpy.mockReturnValue(true)
    act(() => { latest().onRequestClose() })
    await waitFor(() => { expect(region.isConnected).toBe(false) })
  })

  it('closes the preview on an editor close request for a clean document without confirming', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { region, latest } = await mount()
    act(() => { latest().onRequestClose() })
    expect(confirmSpy).not.toHaveBeenCalled()
    await waitFor(() => { expect(region.isConnected).toBe(false) })
  })

  it('keeps the unsaved-edit fact across a toggle to Preview: the notice shows and closing still confirms', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { region, latest, account, closeTab } = await mount()
    act(() => { latest().onDirtyChange(true) })
    fireEvent.click(within(region).getByRole('button', { name: '预览' }))
    expect(region.querySelector('[data-editor-occupant]')).toBeNull()
    expect(within(region).getByText('预览显示的是已保存的版本，有尚未保存的修改')).toBeTruthy()

    fireEvent.click(closeTab())
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('main.ts'))
    expect(account()?.tabs).toHaveLength(1)
    fireEvent.click(within(region).getByRole('button', { name: '关闭此文件' }))
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('main.ts'))
    expect(region.isConnected).toBe(true)

    // The editor returns with the fact intact.
    fireEvent.click(within(region).getByRole('button', { name: '编辑' }))
    expect(region.querySelector('[data-editor-occupant]')).toBeTruthy()
    expect(within(region).queryByText('预览显示的是已保存的版本，有尚未保存的修改')).toBeNull()
    confirmSpy.mockReturnValue(true)
    fireEvent.click(closeTab())
    expect(account()?.tabs).toHaveLength(0)
  })

  it('drops the unsaved-edit fact and the mode with the closed tab', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { view, latest, account, closeTab } = await mount()
    act(() => { latest().onDirtyChange(true) })
    expect(account()?.documentDirty).toEqual({ 'file:main.ts': true })
    expect(account()?.previewMode).toEqual({ 'file:main.ts': 'edit' })
    fireEvent.click(closeTab())
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(account()?.documentDirty).toEqual({})
    expect(account()?.previewMode).toEqual({})

    // Reopening starts from the default Preview with nothing left to confirm.
    confirmSpy.mockClear()
    fireEvent.click(await view.findByRole('button', { name: /^TSmain\.ts$/ }))
    const reopened = await view.findByRole('region', { name: '工作区文件预览' })
    expect(reopened.querySelector('[data-editor-occupant]')).toBeNull()
    fireEvent.click(closeTab())
    expect(confirmSpy).not.toHaveBeenCalled()
  })

  it('clears the stale-preview notice when the dirty fact is retracted while the editor is unmounted', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { region, latest, account, closeTab } = await mount()
    const owner = latest()
    act(() => { owner.onDirtyChange(true) })
    fireEvent.click(within(region).getByRole('button', { name: '预览' }))
    expect(within(region).getByText('预览显示的是已保存的版本，有尚未保存的修改')).toBeTruthy()
    // A save that settles after the unmount retracts through the owner handle it captured.
    act(() => { owner.onDirtyChange(false) })
    expect(within(region).queryByText('预览显示的是已保存的版本，有尚未保存的修改')).toBeNull()
    fireEvent.click(closeTab())
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(account()?.tabs).toHaveLength(0)
  })

  it('keeps the occupant and its unsaved-edit fact mounted when the frame flips to the drawer', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const owners: OccupantOwner[] = []
    const slot = occupant(owners)
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [main], truncated: false })),
      readFile: vi.fn(async (_workspaceId: WorkspaceId, path: string) => ({
        path, content: 'x\n', bytes: 2, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const,
      })),
    }, { renderSlot: slot })
    fireEvent.click(await view.findByRole('button', { name: /^TSmain\.ts$/ }))
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    fireEvent.click(await within(region).findByRole('button', { name: '编辑' }))
    await waitFor(() => { expect(owners.length).toBeGreaterThan(0) })
    act(() => { (owners.at(-1) as OccupantOwner).onDirtyChange(true) })
    const occupantNode = region.querySelector('[data-editor-occupant]')

    // The drawer flip is the same pane in another frame mode: nothing remounts.
    view.setDrawer(true)
    expect(region.querySelector('[data-editor-occupant]')).toBe(occupantNode)
    fireEvent.click(within(region).getByRole('button', { name: '预览' }))
    expect(within(region).getByText('预览显示的是已保存的版本，有尚未保存的修改')).toBeTruthy()
    view.setDrawer(false)
    const back = await view.findByRole('region', { name: '工作区文件预览' })
    expect(back.querySelector('[data-editor-occupant]')).toBeNull()
    expect(within(back).getByText('预览显示的是已保存的版本，有尚未保存的修改')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: '关闭 main.ts' }))
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('main.ts'))
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs).toHaveLength(1)
  })

  it('keeps the preview on its read-only renderer while the hole is unoccupied', async () => {
    const owners: OccupantOwner[] = []
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [main], truncated: false })),
      readFile: vi.fn(async (_workspaceId: WorkspaceId, path: string) => ({
        path, content: 'read only body', bytes: 14, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const,
      })),
    }, { previewDocumentOccupied: false, renderSlot: occupant(owners) })
    fireEvent.click(await view.findByRole('button', { name: /^TSmain\.ts$/ }))
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    expect(await within(region).findByText(/read only body/)).toBeTruthy()
    expect(region.querySelector('[data-editor-occupant]')).toBeNull()
    expect(owners).toHaveLength(0)
  })
})

describe.each([
  { frame: 'docked', drawer: false },
  { frame: 'drawer', drawer: true },
])('reopen with encoding ($frame)', ({ drawer }) => {
  const failure = 'reread failed'
  const notes: WorkspaceFileEntry = { name: 'main.ts', path: 'main.ts', kind: 'file' }
  const plain: WorkspaceFileEntry = { name: 'notes.txt', path: 'notes.txt', kind: 'file' }
  it('re-reads with the chosen encoding, re-detects on auto, and surfaces a read failure', async () => {
    const readFile = vi.fn(async (_workspaceId: WorkspaceId, path: string, opts?: { encoding?: string }) => ({
      path, content: 'body', bytes: 4, truncated: false,
      encoding: opts?.encoding ?? 'utf-8',
      encodingSource: opts?.encoding === undefined ? 'utf8' as const : 'explicit' as const,
      bom: opts?.encoding !== undefined, eol: 'LF' as const,
    }))
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [notes, plain], truncated: false })),
      readFile,
    }, { drawer })
    fireEvent.click(await view.findByRole('button', { name: /^TSmain\.ts$/ }))
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    const select = await within(region).findByRole('combobox', { name: '以指定编码重新打开' }) as HTMLSelectElement
    await waitFor(() => { expect(within(region).getByText(/utf-8 · LF/)).toBeTruthy() })
    expect(select.value).toBe('')

    fireEvent.change(select, { target: { value: 'big5' } })
    await waitFor(() => { expect(within(region).getByText(/big5 · BOM · LF/)).toBeTruthy() })
    expect(readFile.mock.calls.at(-1)?.slice(0, 3)).toEqual([wid('a'), 'main.ts', { encoding: 'big5' }])
    expect(select.value).toBe('big5')

    fireEvent.change(select, { target: { value: '' } })
    await waitFor(() => { expect(within(region).getByText(/utf-8 · LF/)).toBeTruthy() })
    expect(readFile.mock.calls.at(-1)?.slice(0, 3)).toEqual([wid('a'), 'main.ts', undefined])
    expect(select.value).toBe('')

    readFile.mockRejectedValueOnce(new Error('reread failed'))
    fireEvent.change(select, { target: { value: 'gb18030' } })
    expect(await within(region).findByText(failure)).toBeTruthy()
    expect(select.value).toBe('gb18030')

    fireEvent.click(view.getByRole('button', { name: /^TXTnotes\.txt$/ }))
    await waitFor(() => { expect(view.instance.getSnapshot().byWorkspace.a?.activeTabId).toBe('file:notes.txt') })
    fireEvent.change(await within(region).findByRole('combobox', { name: '以指定编码重新打开' }), { target: { value: 'big5' } })
    await waitFor(() => { expect(within(region).getByText(/big5 · BOM · LF/)).toBeTruthy() })
    expect(readFile.mock.calls.at(-1)?.slice(0, 3)).toEqual([wid('a'), 'notes.txt', { encoding: 'big5' }])
  })
})

describe('workbench document requests from the conversation', () => {
  const read = (path: string) => ({ path, content: `body of ${path}`, bytes: 12, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const })

  it('reports the column\'s open fact to the apply world on mount, on a change, and on unmount', () => {
    const shown = mountWorkbench()
    expect(shown.setWorkbenchOpen.mock.calls).toEqual([[true]])
    const latestReport = (): unknown[] | undefined => shown.setWorkbenchOpen.mock.calls.at(-1)
    // The frame keeps the entry mounted while the column closes; the report
    // follows the fact rather than the mount.
    act(() => { shown.setOpen(false) })
    expect(latestReport()).toEqual([false])
    act(() => { shown.setOpen(true) })
    expect(latestReport()).toEqual([true])
    shown.unmount()
    // An unmounted entry is not showing: it retracts the fact on its way out.
    expect(latestReport()).toEqual([false])

    const away = mountWorkbench({}, { open: false })
    expect(away.setWorkbenchOpen.mock.calls).toEqual([[false]])
  })

  it('takes a document request that was already waiting, reveals the document only once its read lands, and withdraws the request', async () => {
    const reading = Promise.withResolvers<ReturnType<typeof read>>()
    const readFile = vi.fn((_workspaceId: WorkspaceId, path: string) => { expect(path).toBe('notes/guide.md'); return reading.promise })
    const fallback = vi.fn()
    // Another section shows: a document requested by the conversation waits
    // for its read before it pulls the Files section forward.
    const view = mountWorkbench({ readFile }, { pendingDocument: { workspaceId: wid('a'), path: 'notes/guide.md', fallback }, section: 'search' })
    // The request is taken at once; the tab loads behind the search.
    expect(view.clearDocumentRequest).toHaveBeenCalledOnce()
    await waitFor(() => { expect(view.instance.getSnapshot().byWorkspace.a?.tabs).toMatchObject([{ id: 'file:notes/guide.md', loading: true }]) })
    expect(view.section()).toBe('search')
    expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull()
    await act(async () => { reading.resolve(read('notes/guide.md')) })
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    expect(view.section()).toBe('files')
    expect(await within(region).findByText('body of notes/guide.md')).toBeTruthy()
    expect(readFile).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
  })

  it('hands a document it cannot read back to the requester instead of opening it on an error', async () => {
    const readFile = vi.fn(async (_workspaceId: WorkspaceId, path: string) => { throw new Error(`workspace file read failed: ${path} is not valid UTF-8 text`) })
    const fallback = vi.fn()
    const view = mountWorkbench({ readFile }, { pendingDocument: { workspaceId: wid('a'), path: 'out/report.docx', fallback } })
    await waitFor(() => { expect(fallback).toHaveBeenCalledOnce() })
    // No tab, no revealed document, no column movement: the requester's opener answers.
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs ?? []).toEqual([])
    expect(view.section()).toBe('files')
    expect(view.services.closeWorkbench).not.toHaveBeenCalled()
    expect(view.clearDocumentRequest).toHaveBeenCalledOnce()
  })

  it('hands back a request whose Workspace is no longer the one showing', () => {
    const fallback = vi.fn()
    const view = mountWorkbench({}, { pendingDocument: { workspaceId: wid('b'), path: 'README.md', fallback } })
    expect(fallback).toHaveBeenCalledOnce()
    expect(view.clearDocumentRequest).toHaveBeenCalledOnce()
    expect(view.services.readFile).not.toHaveBeenCalled()
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs ?? []).toEqual([])
  })

  it('reuses an open document: the request selects, re-reads, and reveals it', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const readFile = vi.fn(async (_workspaceId: WorkspaceId, path: string) => read(path))
    const view = mountWorkbench({ listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })), readFile })
    fireEvent.click(await view.findByRole('button', { name: /^MDREADME\.md$/ }))
    await view.findByRole('region', { name: '工作区文件预览' })
    // The conversation asks for the open document while another section shows.
    act(() => { view.selectSection('search') })
    expect(view.queryByRole('region', { name: '工作区文件预览' })).toBeNull()
    const fallback = vi.fn()
    view.requestDocument({ workspaceId: wid('a'), path: 'README.md', fallback })
    expect(view.section()).toBe('files')
    expect(view.getByRole('region', { name: '工作区文件预览' })).toBeTruthy()
    expect(view.instance.getSnapshot().byWorkspace.a).toMatchObject({ tabs: [{ id: 'file:README.md' }], activeTabId: 'file:README.md' })
    // One tab, read a second time: the request is the tree's re-open gesture.
    await waitFor(() => { expect(readFile).toHaveBeenCalledTimes(2) })
    expect(view.clearDocumentRequest).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
  })

  it('opens a file outside the Workspace by its absolute path as a read-only document and keeps creation inside the Workspace', async () => {
    const readme: WorkspaceFileEntry = { name: 'README.md', path: 'README.md', kind: 'file' }
    const readFile = vi.fn(async (_workspaceId: WorkspaceId, path: string) => read(path))
    const renderSlot = ((key: string) => key === 'workbench.preview.document' ? <div data-editor-occupant>editor</div> : null) as unknown as WorkspaceWorkbenchProps['renderSlot']
    const view = mountWorkbench({
      listFiles: vi.fn(async () => ({ path: '', entries: [readme], truncated: false })),
      readFile,
    }, { renderSlot })
    const fallback = vi.fn()
    view.requestDocument({ workspaceId: wid('a'), path: '/elsewhere/notes/guide.md', fallback })
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    expect(await within(region).findByText('body of /elsewhere/notes/guide.md')).toBeTruthy()
    expect(readFile.mock.calls.map(call => call.slice(0, 2))).toEqual([[wid('a'), '/elsewhere/notes/guide.md']])
    expect(region.querySelector('[title="/elsewhere/notes/guide.md"]')).not.toBeNull()
    expect(view.instance.getSnapshot().byWorkspace.a?.tabs.map(tab => [tab.id, tab.path])).toEqual([['file:/elsewhere/notes/guide.md', '/elsewhere/notes/guide.md']])
    // The editor saves inside the Workspace only: a document outside it has no Preview / Edit toggle.
    expect(within(region).queryByRole('button', { name: '编辑' })).toBeNull()
    expect(view.container.querySelector('[data-editor-occupant]')).toBeNull()
    // Creation still targets the Workspace root, not the outside document's directory.
    fireEvent.click(view.getByRole('button', { name: '新建文件' }))
    const input = view.getByRole('textbox', { name: '新文件名' })
    fireEvent.change(input, { target: { value: 'fresh.md' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => { expect(view.services.createFile).toHaveBeenCalledWith(wid('a'), 'fresh.md') })
    expect(fallback).not.toHaveBeenCalled()
  })

  it('raises a later request while mounted and reveals only a document the workbench could read, inside a drawer-form column', async () => {
    const readFile = vi.fn(async (_workspaceId: WorkspaceId, path: string) => {
      if (path === 'missing.md') throw new Error('workspace file read failed: missing.md was not found')
      return read(path)
    })
    const fallback = vi.fn()
    const view = mountWorkbench({ readFile }, { drawer: true, width: NARROW_WIDTH, section: 'search' })
    view.requestDocument({ workspaceId: wid('a'), path: 'missing.md', fallback })
    await waitFor(() => { expect(fallback).toHaveBeenCalledOnce() })
    // The refused request moves nothing: the search stays and the directory keeps its place.
    expect(view.section()).toBe('search')
    expect(view.instance.getSnapshot().byWorkspace.a?.showTree).toBe(true)
    view.requestDocument({ workspaceId: wid('a'), path: 'notes/guide.md', fallback })
    const region = await view.findByRole('region', { name: '工作区文件预览' })
    expect(await within(region).findByText('body of notes/guide.md')).toBeTruthy()
    expect(view.section()).toBe('files')
    expect(view.instance.getSnapshot().byWorkspace.a?.showTree).toBe(false)
    expect(fallback).toHaveBeenCalledOnce()
    // The drawer-form column hosts the document itself: it is never stepped aside.
    expect(view.getByLabelText('工作区工作台').contains(region)).toBe(true)
    expect(view.services.closeWorkbench).not.toHaveBeenCalled()
  })
})
