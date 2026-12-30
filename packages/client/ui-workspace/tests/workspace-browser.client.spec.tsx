// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import { SessionArchiveActiveError, WorkspaceSessionsActiveError } from '@deepseek-ai/dsh-client-runtime/client'
import type {
  SessionId, SessionListState, SessionSummary, WorkspaceId, WorkspaceListState, WorkspaceView,
} from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SessionReadingState } from '@deepseek-ai/dsh-client-session-reading/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceBrowserProps, WorkspaceBrowserRequest } from '../src/client/contract/slots.ts'
import { createWorkspaceViewStore, FLAT_SESSION_ORDER_KEY } from '../src/client/stores.ts'
import { UNGROUPED_KEY, SearchRefused } from '../src/client/tree.ts'
import { WorkspaceBrowser } from '../src/client/WorkspaceBrowser.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)
beforeEach(() => { localStorage.clear(); createWorkspaceViewStore().create().actions.setOrderBy('manual') })

// The seat's key domain is workspace ∪ common; the stub mirrors the real
// lookup chain (namespace, then common vocabulary, then the key).
const t: WorkspaceBrowserProps['t'] = makeTranslate(zh, commonZh)

const sid = (id: string) => id as SessionId
const message = { type: 'assistant/message', seq: 7, time: 123, surface: 'current' } as const
const wid = (id: string) => id as WorkspaceId
const summary = (id: string, updatedAt: number, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id: sid(id), displayTitle: id, running: false, blank: false, updatedAt, ...overrides,
})
const sessionState = (items: readonly SessionSummary[], overrides: Partial<SessionListState> = {}): SessionListState => ({
  ids: items.map(item => item.id),
  byId: Object.fromEntries(items.map(item => [item.id, item])),
  current: undefined,
  phase: 'ready',
  subagentsByParent: {}, jobsBySession: {},
  currentAddress: undefined, selectionSeq: 0,
  ...overrides,
})
const workspace = (id: string, sessionIds: string[], title = id): WorkspaceView => ({
  workspaceId: wid(id), path: `/projects/${id}`, title,
  sessionIds: sessionIds.map(sid), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
})
const workspaceState = (
  items: readonly WorkspaceView[],
  archivedSessionIds: readonly SessionId[] = [],
  pinnedSessionIds: readonly SessionId[] = [],
): WorkspaceListState => ({
  items, archivedSessionIds, pinnedSessionIds, state: 'idle', phase: 'ready', error: null, baselinesReady: true,
  recentWorkspaceId: items[0]?.workspaceId,
})
function hook<T>(snapshot: T) {
  return function select<S>(selector: (state: T) => S): S { return selector(snapshot) }
}

/** jsdom lacks DragEvent — the fireEvent fallback drops clientY, so pin it on the built event. */
function fireDrag(row: HTMLElement, kind: 'dragOver' | 'drop', clientY: number): void {
  const event = kind === 'dragOver' ? createEvent.dragOver(row) : createEvent.drop(row)
  Object.defineProperty(event, 'clientY', { value: clientY })
  Object.defineProperty(event, 'dataTransfer', { value: { effectAllowed: '', dropEffect: '' } })
  fireEvent(row, event)
}

function dragData(): Pick<DataTransfer, 'effectAllowed' | 'dropEffect' | 'setData'> {
  return { effectAllowed: 'uninitialized', dropEffect: 'none', setData: vi.fn() }
}

function mount(overrides: Partial<WorkspaceBrowserProps> = {}) {
  const store = createWorkspaceViewStore().create()
  const request = createSnapshotStore<WorkspaceBrowserRequest | null>(null)
  const props: WorkspaceBrowserProps = {
    wide: true,
    useBrowserRequest: bindSnapshotSelector(request),
    clearBrowserRequest: () => { request.set(null) },
    expandSidebar: vi.fn(),
    useSessions: hook(sessionState([])),
    useWorkspaces: hook(workspaceState([])),
    useContextMenu: () => ({ getTriggerProps: () => ({}) }),
    useStore: bindSnapshotSelector(store),
    actions: store.actions,
    startSession: vi.fn(),
    open: vi.fn(),
    searchSessions: vi.fn(async () => ({ items: [], hasMore: false })),
    searchResultLimit: 20,
    useTextMask: hook((text: string) => text.replaceAll('secret', '***')),
    renameSession: vi.fn(async () => {}),
    forkSession: vi.fn(),
    renameWorkspace: vi.fn(async () => {}),
    deleteWorkspace: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => {}),
    archiveAllSessions: vi.fn(async () => []),
    unarchiveSession: vi.fn(async () => {}),
    pinSession: vi.fn(async () => {}),
    unpinSession: vi.fn(async () => {}),
    openArchive: vi.fn(async () => ({ ok: false as const, error: { code: 'internal' as const, message: 'not configured', details: {} } })),
    loadArchiveOlder: vi.fn(async () => ({ ok: false as const, error: { code: 'internal' as const, message: 'not configured', details: {} } })),
    deleteSession: vi.fn(async () => ({ ok: true as const, value: { deleted: true as const, attachmentsRetained: true as const } })),
    insertWorkspaceBefore: vi.fn(async () => {}),
    insertSessionBefore: vi.fn(async () => {}),
    createWorkspace: vi.fn(async () => workspace('created', [])),
    useDirectoryFlow: bindSnapshotSelector({ getSnapshot: () => true, subscribe: () => () => {} }),
    renderSlot: ((_name: string, owner: { open: boolean }) => (owner.open ? <div data-testid="directory-flow" /> : null)) as never,
    t,
    ...overrides,
  }
  const view = render(<WorkspaceBrowser {...props} />)
  return { view, props, store, request }
}

/** Re-render with (possibly) changed props — WorkspaceBrowser has no side channel. */
function rerender(b: ReturnType<typeof mount>, overrides: Partial<WorkspaceBrowserProps>) {
  Object.assign(b.props, overrides)
  b.view.rerender(<WorkspaceBrowser {...b.props} />)
}

describe('WorkspaceBrowser', () => {
  it('performs the gesture an application shortcut requests and takes the request', async () => {
    const sessions = [summary('a', 3), summary('b', 2), summary('c', 1)]
    const b = mount({ useSessions: hook(sessionState(sessions, { current: sid('b') })) })
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => { b.request.set({ kind: 'adjacentSession', direction: 1 }) })
    expect(b.request.getSnapshot()).toBeNull()
    expect(b.props.open).toHaveBeenCalledExactlyOnceWith(sid('c'))
    act(() => { b.request.set({ kind: 'adjacentSession', direction: -1 }) })
    expect(b.props.open).toHaveBeenLastCalledWith(sid('a'))
    act(() => { b.request.set({ kind: 'renameSession', sessionId: sid('c') }) })
    expect(screen.getByRole('dialog', { name: '重命名会话' })).not.toBeNull()
    act(() => { b.props.clearBrowserRequest(); b.request.set({ kind: 'archiveSession', sessionId: sid('c') }) })
    expect(b.props.archiveSession).toHaveBeenCalledExactlyOnceWith(sid('c'))
    await waitFor(() => { expect(screen.queryByRole('alert')).toBeNull() })
    act(() => { b.request.set({ kind: 'focusSearch' }) })
    expect(b.props.expandSidebar).toHaveBeenCalledOnce()
    const search = screen.getByPlaceholderText('搜索会话…')
    await waitFor(() => { expect(document.activeElement).toBe(search) })
    act(() => { b.request.set({ kind: 'addWorkspace' }) })
    expect(await screen.findByTestId('directory-flow')).not.toBeNull()
  })

  it('opens the archive list, previews messages, and deletes selected sessions', async () => {
    const openArchive = vi.fn(async () => ({
      ok: true as const,
      value: {
        snapshot: {
          nodes: [{
            kind: 'user', seq: 1, time: 1, content: [{ type: 'text', text: '旧消息' }], source: { kind: 'user' },
          }],
          hasMore: false,
        } as never,
      },
    }))
    const deleteSession = vi.fn(async () => ({
      ok: true as const,
      value: { deleted: true as const, attachmentsRetained: true as const },
    }))
    const b = mount({
      useSessions: hook(sessionState([summary('archived-s', 2)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['archived-s'])], [sid('archived-s')])),
      openArchive,
      deleteSession,
    })

    fireEvent.click(screen.getByRole('button', { name: '查看归档会话' }))
    expect(screen.getByText('归档会话')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /archived-s/ }))
    await waitFor(() => { expect(screen.getByText('旧消息')).toBeTruthy() })
    expect(openArchive).toHaveBeenCalledWith(sid('archived-s'))

    fireEvent.click(screen.getByRole('button', { name: '永久删除' }))
    fireEvent.click(screen.getAllByRole('button', { name: '永久删除' })[1]!)
    await waitFor(() => { expect(deleteSession).toHaveBeenCalledWith(sid('archived-s')) })
    expect(deleteSession).toHaveBeenCalledTimes(1)

    b.view.unmount()
  })

  it('makes the archive entry reachable from the collapsed rail and expands it', () => {
    const expandSidebar = vi.fn()
    mount({ wide: false, expandSidebar })

    const archiveButton = screen.getByRole('button', { name: '查看归档会话' })
    expect(archiveButton).toBeTruthy()
    fireEvent.click(archiveButton)

    expect(expandSidebar).toHaveBeenCalledTimes(1)
    expect(archiveButton.getAttribute('aria-pressed')).toBe('true')
  })

  it('prunes deleted Workspace view state only after the Workspace baseline is ready', async () => {
    const pending = {
      ...workspaceState([]),
      phase: 'pending' as const,
      state: 'loading' as const,
      baselinesReady: false,
    }
    const b = mount({ useWorkspaces: hook(pending) })
    act(() => {
      b.store.actions.setGroupExpanded('deleted', true)
      b.store.actions.syncSessionOrderAccount('deleted', ['session'], { session: 1 })
    })
    expect(b.store.getSnapshot().groupExpansion).toEqual({ deleted: true })

    rerender(b, { useWorkspaces: hook(workspaceState([])) })
    await waitFor(() => {
      expect(b.store.getSnapshot().groupExpansion).toEqual({})
      expect(b.store.getSnapshot().sessionOrderByAccount).toEqual({ [UNGROUPED_KEY]: [] })
      expect(b.store.getSnapshot().sessionUpdatedAtByAccount).toEqual({ [UNGROUPED_KEY]: {} })
    })
  })

  it('renders the grouped tree by default and switches to the flat list via Group by', () => {
    const sessions = sessionState([summary('alpha-s', 2), summary('beta-s', 1)])
    const b = mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s']), workspace('beta', ['beta-s'])])),
    })
    expect(screen.getByText('工作区')).toBeTruthy()
    expect(screen.getByText('alpha')).toBeTruthy()
    // Sessions hidden while their group is folded.
    expect(screen.queryByText('alpha-s')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    expect(screen.getByText('分组方式')).toBeTruthy() // the menu heading label
    expect(screen.getByRole('separator')).toBeTruthy()
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      '按工作区', '单列表', '手动排序', '最近更新',
    ])
    expect(screen.getByRole('menuitem', { name: '按工作区' }).querySelector('svg')).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '手动排序' }).querySelector('svg')).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: '单列表' }))
    // Store-driven flip: title changes, rows flatten newest-first, headers gone.
    expect(b.store.getSnapshot().groupBy).toBe('flat')
    expect(screen.getByText('会话')).toBeTruthy()
    expect(screen.queryByText('alpha')).toBeNull()
    expect(screen.getByText('alpha-s')).toBeTruthy()
    expect(screen.getByText('beta-s')).toBeTruthy()

    // Back to workspace grouping through the same menu.
    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    expect(screen.getByRole('menuitem', { name: '手动排序' }).hasAttribute('disabled')).toBe(false)
    fireEvent.click(screen.getByRole('menuitem', { name: '按工作区' }))
    expect(b.store.getSnapshot().groupBy).toBe('workspace')
    expect(screen.getByText('工作区')).toBeTruthy()

    // Escape closes the menu without picking.
    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(b.store.getSnapshot().groupBy).toBe('workspace')
  })

  it('persists flat-list drag order locally and applies Last updated within that account', async () => {
    const insertSessionBefore = vi.fn(async () => {})
    const sessions = sessionState([summary('one', 3), summary('two', 2), summary('three', 1)])
    const workspaces = workspaceState([
      workspace('alpha', ['one']),
      workspace('beta', ['two']),
    ])
    const b = mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaces),
      insertSessionBefore,
    })
    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '单列表' }))
    await waitFor(() => {
      expect(b.store.getSnapshot().sessionOrderByAccount[FLAT_SESSION_ORDER_KEY])
        .toEqual(['one', 'two', 'three'])
    })

    const one = screen.getByText('one').closest('[role="treeitem"]') as HTMLElement
    const three = screen.getByText('three').closest('[role="treeitem"]') as HTMLElement
    three.getBoundingClientRect = () => ({
      top: 150, bottom: 184, left: 0, right: 200, width: 200, height: 34,
      x: 0, y: 150, toJSON: () => ({}),
    })
    fireEvent.dragStart(one, { dataTransfer: dragData() })
    fireDrag(three, 'drop', 180)
    expect(b.store.getSnapshot().sessionOrderByAccount[FLAT_SESSION_ORDER_KEY])
      .toEqual(['two', 'three', 'one'])
    expect(insertSessionBefore).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '最近更新' }))
    await waitFor(() => {
      expect(b.store.getSnapshot().sessionOrderByAccount[FLAT_SESSION_ORDER_KEY])
        .toEqual(['one', 'two', 'three'])
    })

    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '手动排序' }))
    fireEvent.dragStart(one, { dataTransfer: dragData() })
    fireDrag(three, 'drop', 180)
    b.view.unmount()

    const restored = mount({ useSessions: hook(sessions), useWorkspaces: hook(workspaces) })
    expect(restored.store.getSnapshot().groupBy).toBe('flat')
    expect(restored.store.getSnapshot().orderBy).toBe('manual')
    expect(screen.getAllByRole('treeitem').map(row => row.textContent)).toEqual([
      expect.stringContaining('two'),
      expect.stringContaining('three'),
      expect.stringContaining('one'),
    ])
  })

  it('expands a group on click and opens a session row', () => {
    const open = vi.fn()
    mount({
      useSessions: hook(sessionState([summary('alpha-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s'])])),
      open,
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByText('alpha-s'))
    expect(open).toHaveBeenCalledWith(sid('alpha-s'))
    // Collapse hides the row again.
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.queryByText('alpha-s')).toBeNull()
  })

  it('shows five sessions by default and clears transient show-all when the Workspace collapses', () => {
    const items = Array.from({ length: 7 }, (_, index) => summary(`session-${index + 1}`, 7 - index))
    const b = mount({
      useSessions: hook(sessionState(items)),
      useWorkspaces: hook(workspaceState([workspace('alpha', items.map(item => item.id))])),
    })
    fireEvent.click(screen.getByText('alpha'))
    for (const item of items.slice(0, 5)) expect(screen.getByText(item.displayTitle)).toBeTruthy()
    expect(screen.queryByText('session-6')).toBeNull()
    expect(screen.queryByText('session-7')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '展开其余 2 个会话' }))
    expect(screen.getByText('session-6')).toBeTruthy()
    expect(screen.getByText('session-7')).toBeTruthy()
    expect(screen.getByRole('button', { name: '收起' })).toBeTruthy()

    fireEvent.click(screen.getByText('alpha'))
    expect(b.store.getSnapshot().groupExpansion).toEqual({ alpha: false })
    fireEvent.click(screen.getByText('alpha'))
    expect(b.store.getSnapshot().groupExpansion).toEqual({ alpha: true })
    expect(screen.queryByText('session-6')).toBeNull()
    expect(screen.getByRole('button', { name: '展开其余 2 个会话' })).toBeTruthy()
  })

  it('shares one editable order across modes and promotes only while Last updated is active', async () => {
    const initial = sessionState([summary('one', 3), summary('two', 2)])
    const b = mount({
      useSessions: hook(initial),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['two', 'one'])])),
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '最近更新' }))
    await waitFor(() => {
      const rows = screen.getAllByRole('treeitem').slice(1)
      expect(rows[0]?.textContent).toContain('one')
      expect(rows[1]?.textContent).toContain('two')
    })

    const [one, two] = screen.getAllByRole('treeitem').slice(1) as [HTMLElement, HTMLElement]
    two.getBoundingClientRect = () => ({
      top: 150, bottom: 184, left: 0, right: 200, width: 200, height: 34, x: 0, y: 150, toJSON: () => ({}),
    })
    fireEvent.dragStart(one, { dataTransfer: dragData() })
    fireDrag(two, 'drop', 180)
    expect(b.store.getSnapshot().sessionOrderByAccount.alpha).toEqual(['two', 'one'])

    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '手动排序' }))
    expect(screen.getAllByRole('treeitem').slice(1)[0]?.textContent).toContain('two')

    // User activity updates the timestamp baseline in Manual mode without
    // changing the shared visual order.
    const updated = sessionState([summary('one', 4), summary('two', 2)])
    rerender(b, { useSessions: hook(updated) })
    await waitFor(() => {
      expect(b.store.getSnapshot().sessionUpdatedAtByAccount.alpha).toEqual({ one: 4, two: 2 })
    })
    expect(b.store.getSnapshot().sessionOrderByAccount.alpha).toEqual(['two', 'one'])
    expect(screen.getAllByRole('treeitem').slice(1)[0]?.textContent).toContain('two')

    // Entering Last updated performs one complete recency sort.
    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '最近更新' }))
    await waitFor(() => {
      expect(b.store.getSnapshot().sessionOrderByAccount.alpha).toEqual(['one', 'two'])
      expect(screen.getAllByRole('treeitem').slice(1)[0]?.textContent).toContain('one')
    })

    // A later user activity timestamp promotes that Session once while the
    // mode remains active.
    const promoted = sessionState([summary('one', 4), summary('two', 5)])
    rerender(b, { useSessions: hook(promoted) })
    await waitFor(() => {
      expect(b.store.getSnapshot().sessionOrderByAccount.alpha).toEqual(['two', 'one'])
      expect(screen.getAllByRole('treeitem').slice(1)[0]?.textContent).toContain('two')
    })

    b.view.unmount()
    const restored = mount({
      useSessions: hook(promoted),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['two', 'one'])])),
    })
    expect(restored.store.getSnapshot().sessionOrderByAccount.alpha).toEqual(['two', 'one'])
    expect(screen.getAllByRole('treeitem').slice(1)[0]?.textContent).toContain('two')
  })

  it('archives a session from the row menu and hides archived rows in both modes', async () => {
    const archiveSession = vi.fn(async () => {})
    const b = mount({
      useSessions: hook(sessionState([summary('kept-s', 2), summary('gone-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['kept-s', 'gone-s'])])),
      archiveSession,
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByRole('button', { name: '会话“gone-s”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档会话' }))
    expect(archiveSession).toHaveBeenCalledWith(sid('gone-s'))

    // The archive-set echo hides the row in grouped and flat modes.
    rerender(b, { useWorkspaces: hook(workspaceState([workspace('alpha', ['kept-s', 'gone-s'])], [sid('gone-s')])) })
    expect(screen.queryByText('gone-s')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '单列表' }))
    expect(screen.getByText('kept-s')).toBeTruthy()
    expect(screen.queryByText('gone-s')).toBeNull()
  })

  it('surfaces a rejected archive as an alert and keeps the row', async () => {
    const archiveSession = vi.fn(async () => { throw new Error('archive exploded') })
    mount({
      useSessions: hook(sessionState([summary('alpha-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s'])])),
      archiveSession,
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByRole('button', { name: '会话“alpha-s”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档会话' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('archive exploded') })
    expect(screen.getByText('alpha-s')).toBeTruthy()
    // A non-active refusal never opens the stop-and-archive dialog.
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('archives quietly on success: no dialog, no alert', async () => {
    const archiveSession = vi.fn(async () => {})
    mount({
      useSessions: hook(sessionState([summary('alpha-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s'])])),
      archiveSession,
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByRole('button', { name: '会话“alpha-s”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档会话' }))
    expect(archiveSession).toHaveBeenCalledExactlyOnceWith(sid('alpha-s'))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('archives every session of a Workspace from its row menu; a running member surfaces as a counted alert', async () => {
    const archiveAllSessions = vi.fn(async () => {
      throw new WorkspaceSessionsActiveError([{ sessionId: sid('alpha-s'), activity: [{ kind: 'turn' }] }])
    })
    mount({
      useSessions: hook(sessionState([summary('alpha-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s'])])),
      archiveAllSessions,
    })
    fireEvent.click(screen.getByRole('button', { name: '工作区“alpha”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档所有会话' }))
    expect(archiveAllSessions).toHaveBeenCalledExactlyOnceWith(wid('alpha'))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('1 个会话仍有进行中的工作，未归档') })
    // Nothing was archived: the row stays, and no stop dialog opens.
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.getByText('alpha-s')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('disables the Workspace archive-all row once every member is archived and surfaces other rejections verbatim', async () => {
    const archiveAllSessions = vi.fn(async () => { throw new Error('archive all exploded') })
    const b = mount({
      useSessions: hook(sessionState([summary('alpha-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s'])])),
      archiveAllSessions,
    })
    fireEvent.click(screen.getByRole('button', { name: '工作区“alpha”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档所有会话' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('archive all exploded') })

    // The archive-set echo leaves the Workspace row in place with its row disabled.
    rerender(b, { useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s'])], [sid('alpha-s')])) })
    expect(screen.queryByText('alpha-s')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '工作区“alpha”的操作' }))
    const disabled = screen.getByRole('menuitem', { name: '归档所有会话' })
    expect((disabled as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(disabled)
    expect(archiveAllSessions).toHaveBeenCalledOnce()
  })

  it('opens the stop-and-archive dialog listing the host-reported activities on an active refusal', async () => {
    const archiveSession = vi.fn(async () => {
      throw new SessionArchiveActiveError(sid('busy-s'), [
        { kind: 'turn' },
        { kind: 'job', items: [{ id: 'job-1', label: 'Nightly build' }] },
        { kind: 'subagent', items: [{ id: 'sub-1' }] },
        { kind: 'schedule' },
        { kind: 'mystery' },
      ])
    })
    mount({
      useSessions: hook(sessionState([summary('busy-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['busy-s'])])),
      archiveSession,
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByRole('button', { name: '会话“busy-s”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档会话' }))
    const dialog = await screen.findByRole('dialog', { name: '停止并归档会话' })
    // The plain call went out first without stop options.
    expect(archiveSession).toHaveBeenCalledExactlyOnceWith(sid('busy-s'))
    // One family line per activity; an unknown kind falls to the generic line.
    expect(within(dialog).getByText('该会话仍有进行中的工作，归档前需要停止它们：')).toBeTruthy()
    expect(within(dialog).getByText('进行中的回合（含排队消息与待批准）')).toBeTruthy()
    expect(within(dialog).getByText('后台任务')).toBeTruthy()
    expect(within(dialog).getByText('子代理')).toBeTruthy()
    expect(within(dialog).getByText('定时任务（保留计划，归档期间跳过送达）')).toBeTruthy()
    expect(within(dialog).getByText('其他活动')).toBeTruthy()
    // Items list under their family: a label pairs with its id, a bare id stands alone.
    expect(within(dialog).getByText('Nightly build (job-1)')).toBeTruthy()
    expect(within(dialog).getByText('sub-1')).toBeTruthy()
    // The refusal is a confirmation flow, not an error.
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('confirming the stop-and-archive dialog retries with stopActivity and closes on success', async () => {
    const archiveSession = vi.fn()
      .mockRejectedValueOnce(new SessionArchiveActiveError(sid('busy-s'), [{ kind: 'job' }]))
      .mockResolvedValueOnce(undefined)
    mount({
      useSessions: hook(sessionState([summary('busy-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['busy-s'])])),
      archiveSession,
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByRole('button', { name: '会话“busy-s”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档会话' }))
    const dialog = await screen.findByRole('dialog', { name: '停止并归档会话' })
    fireEvent.click(within(dialog).getByRole('button', { name: '停止并归档' }))
    expect(archiveSession).toHaveBeenCalledTimes(2)
    expect(archiveSession).toHaveBeenNthCalledWith(2, sid('busy-s'), { stopActivity: true })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('surfaces the inline alert and closes when the stop-and-archive retry fails', async () => {
    const archiveSession = vi.fn()
      .mockRejectedValueOnce(new SessionArchiveActiveError(sid('busy-s'), [{ kind: 'turn' }]))
      .mockRejectedValueOnce(new Error('stop failed'))
    mount({
      useSessions: hook(sessionState([summary('busy-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['busy-s'])])),
      archiveSession,
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByRole('button', { name: '会话“busy-s”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档会话' }))
    const dialog = await screen.findByRole('dialog', { name: '停止并归档会话' })
    fireEvent.click(within(dialog).getByRole('button', { name: '停止并归档' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('stop failed') })
    expect(screen.queryByRole('dialog')).toBeNull()
    // The row stays until a successful retry clears it.
    expect(screen.getByText('busy-s')).toBeTruthy()
  })

  it('cancelling the stop-and-archive dialog closes it without retrying the archive', async () => {
    const archiveSession = vi.fn(async () => {
      throw new SessionArchiveActiveError(sid('busy-s'), [{ kind: 'schedule' }])
    })
    mount({
      useSessions: hook(sessionState([summary('busy-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['busy-s'])])),
      archiveSession,
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByRole('button', { name: '会话“busy-s”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档会话' }))
    const dialog = await screen.findByRole('dialog', { name: '停止并归档会话' })
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    // Only the initial plain call ever went out.
    expect(archiveSession).toHaveBeenCalledExactlyOnceWith(sid('busy-s'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('busy-s')).toBeTruthy()
  })

  it('batch-archives checked sessions from the sidebar picker', async () => {
    const archiveSession = vi.fn(async () => {})
    const sessions = sessionState([
      summary('one', 3, { cwd: '/projects/one' }),
      summary('two', 2),
      summary('kept', 1),
    ])
    const b = mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['one', 'two', 'kept'])])),
      archiveSession,
    })

    // The picker sits between the add-workspace and archive-view buttons.
    const addButton = screen.getByRole('button', { name: '添加工作区' })
    const pickerButton = screen.getByRole('button', { name: '归档会话' })
    const viewerButton = screen.getByRole('button', { name: '查看归档会话' })
    expect(addButton.compareDocumentPosition(pickerButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(pickerButton.compareDocumentPosition(viewerButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(pickerButton)
    expect(screen.getByText('批量归档会话')).toBeTruthy()
    // Live sessions list newest-first with their folder as the meta line.
    expect(screen.getByText('one')).toBeTruthy()
    expect(screen.getByText('/projects/one')).toBeTruthy()

    fireEvent.click(screen.getByLabelText('全选会话'))
    expect(screen.getByText('已选择 3 个')).toBeTruthy()
    // Select-all is itself the deselect-all toggle.
    fireEvent.click(screen.getByLabelText('全选会话'))
    expect(screen.getByText('已选择 0 个')).toBeTruthy()
    // Individual checks rebuild the selection; each box also toggles off.
    fireEvent.click(screen.getByLabelText('选择会话“one”'))
    fireEvent.click(screen.getByLabelText('选择会话“one”'))
    expect(screen.getByText('已选择 0 个')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('选择会话“one”'))
    fireEvent.click(screen.getByLabelText('选择会话“kept”'))
    fireEvent.click(screen.getByRole('button', { name: '归档所选' }))
    await waitFor(() => { expect(archiveSession).toHaveBeenCalledTimes(2) })
    expect(archiveSession).toHaveBeenCalledWith(sid('one'))
    expect(archiveSession).toHaveBeenCalledWith(sid('kept'))

    // The archive-set echo drops the archived rows and the selection with them.
    rerender(b, {
      useWorkspaces: hook(workspaceState(
        [workspace('alpha', ['one', 'two', 'kept'])],
        [sid('one'), sid('kept')],
      )),
    })
    await waitFor(() => { expect(screen.getByText('已选择 0 个')).toBeTruthy() })
    expect(screen.queryByLabelText('选择会话“one”')).toBeNull()
    expect(screen.getByLabelText('选择会话“two”')).toBeTruthy()

    // The header toggle returns to the session list.
    fireEvent.click(screen.getByRole('button', { name: '返回会话列表' }))
    expect(screen.queryByText('批量归档会话')).toBeNull()
    expect(screen.getByRole('tree')).toBeTruthy()

    b.view.unmount()
  })

  it('reports active sessions explicitly during batch archive and archives the rest', async () => {
    const archiveSession = vi.fn(async (id: SessionId) => {
      if (id === sid('busy-s')) throw new SessionArchiveActiveError(sid('busy-s'), [{ kind: 'turn' }])
    })
    mount({
      useSessions: hook(sessionState([summary('busy-s', 2, { running: true }), summary('quiet-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['busy-s', 'quiet-s'])])),
      archiveSession,
    })
    fireEvent.click(screen.getByRole('button', { name: '归档会话' }))
    // The running row announces why it will refuse.
    expect(screen.getByText('进行中')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('全选会话'))
    fireEvent.click(screen.getByRole('button', { name: '归档所选' }))
    await waitFor(() => { expect(archiveSession).toHaveBeenCalledTimes(2) })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('“busy-s”仍有进行中的工作，未归档')
    })
    // No stop-and-archive dialog from the batch path; the active row stays.
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByLabelText('选择会话“busy-s”')).toBeTruthy()
  })

  it('lists other batch-archive failures verbatim per session', async () => {
    const archiveSession = vi.fn(async (id: SessionId) => {
      if (id === sid('alpha-s')) throw new Error('archive exploded')
      throw 'raw refusal'
    })
    mount({
      useSessions: hook(sessionState([summary('alpha-s', 2), summary('beta-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s', 'beta-s'])])),
      archiveSession,
    })
    fireEvent.click(screen.getByRole('button', { name: '归档会话' }))
    fireEvent.click(screen.getByLabelText('全选会话'))
    fireEvent.click(screen.getByRole('button', { name: '归档所选' }))
    await waitFor(() => {
      // Error rejections keep their message; non-Error rejections stringify.
      expect(screen.getByRole('alert').textContent).toBe('alpha-s: archive exploded\nbeta-s: raw refusal')
    })
  })

  it('keeps the picker and the archive viewer mutually exclusive, both reachable from the rail', () => {
    const expandSidebar = vi.fn()
    mount({ wide: false, expandSidebar })

    const picker = screen.getByRole('button', { name: '归档会话' })
    fireEvent.click(picker)
    expect(expandSidebar).toHaveBeenCalledTimes(1)
    expect(picker.getAttribute('aria-pressed')).toBe('true')
    // The archive viewer hides while the picker is active.
    expect(screen.queryByRole('button', { name: '查看归档会话' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '返回会话列表' }))
    fireEvent.click(screen.getByRole('button', { name: '查看归档会话' }))
    // The picker hides inside the archive viewer.
    expect(screen.queryByRole('button', { name: '归档会话' })).toBeNull()
  })

  it('shows the empty state and disables the action when nothing can be archived', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: '归档会话' }))
    expect(screen.getByText('暂无可归档的会话')).toBeTruthy()
    const action = screen.getByRole('button', { name: '归档所选' }) as HTMLButtonElement
    expect(action.disabled).toBe(true)
  })

  it('pins and unpins from the row menu; the pinned row leads its group', () => {
    const pinSession = vi.fn(async () => {})
    const unpinSession = vi.fn(async () => {})
    mount({
      useSessions: hook(sessionState([summary('free-s', 1), summary('top-s', 2)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['free-s', 'top-s'])], [], [sid('top-s')])),
      pinSession,
      unpinSession,
    })
    fireEvent.click(screen.getByText('alpha'))
    // The registry pin set leads the group regardless of the stored account order.
    const rows = screen.getAllByRole('treeitem').slice(1)
    expect(rows[0]?.textContent).toContain('top-s')
    expect(rows[1]?.textContent).toContain('free-s')

    // A pinned row offers Unpin.
    fireEvent.click(screen.getByRole('button', { name: '会话“top-s”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '取消置顶' }))
    expect(unpinSession).toHaveBeenCalledExactlyOnceWith(sid('top-s'))
    expect(pinSession).not.toHaveBeenCalled()

    // An unpinned row offers Pin.
    fireEvent.click(screen.getByRole('button', { name: '会话“free-s”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '置顶会话' }))
    expect(pinSession).toHaveBeenCalledExactlyOnceWith(sid('free-s'))
  })

  it('surfaces a rejected pin as the inline alert', async () => {
    const pinSession = vi.fn(async () => { throw new Error('pin denied') })
    mount({
      useSessions: hook(sessionState([summary('free-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['free-s'])])),
      pinSession,
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByRole('button', { name: '会话“free-s”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '置顶会话' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('pin denied') })
    expect(screen.getByText('free-s')).toBeTruthy()
  })

  it('renders a fork child as a top-level row without a session twist', () => {
    const parent = summary('parent-s', 2)
    const child = { ...summary('child-s', 1), parentId: parent.id }
    mount({
      useSessions: hook(sessionState([parent, child])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['parent-s', 'child-s'])])),
    })
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.getByText('child-s')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /展开|收起/ })).toBeNull()
    expect(screen.getByText('child-s').closest('[role="treeitem"]')?.getAttribute('draggable')).toBe('true')
  })

  it('expands the target group before starting a session from its ＋', () => {
    const startSession = vi.fn()
    const b = mount({
      useSessions: hook(sessionState([summary('alpha-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s'])])),
      startSession,
    })
    startSession.mockImplementation(() => {
      expect(b.store.getSnapshot().groupExpansion).toEqual({ alpha: true })
    })
    expect(screen.queryByText('alpha-s')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '在“alpha”中新建会话' }))
    expect(b.store.getSnapshot().groupExpansion).toEqual({ alpha: true })
    expect(screen.getByText('alpha-s')).toBeTruthy()
    expect(startSession).toHaveBeenCalledWith(wid('alpha'))
  })

  it('auto-expands the Ungrouped bucket for a loose current session; its header has no menu and no New Session button', () => {
    const startSession = vi.fn()
    mount({
      useSessions: hook(sessionState([summary('loose', 1)], { current: sid('loose') })),
      useWorkspaces: hook(workspaceState([workspace('alpha', [])])),
      startSession,
    })
    // The loose session's group is UNGROUPED_KEY: expanded by the effect.
    expect(screen.getByText('loose')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '工作区“未分组”的操作' })).toBeNull()
    // Ungrouped sessions share no directory to start in, so no create control renders.
    expect(screen.queryByRole('button', { name: '在“未分组”中新建会话' })).toBeNull()
    expect(startSession).not.toHaveBeenCalled()
  })

  it('keeps an already-expanded group when the selection moves within it', () => {
    const first = sessionState([summary('a', 2), summary('b', 1)], { current: sid('a') })
    const b = mount({
      useSessions: hook(first),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['a', 'b'])])),
    })
    expect(screen.getByText('a')).toBeTruthy()
    // Selection hop inside the same group: the effect re-runs and leaves the
    // expansion list unchanged (no duplicate key, group still open).
    rerender(b, { useSessions: hook({ ...first, current: sid('b') }) })
    expect(screen.getByText('b')).toBeTruthy()
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.queryByText('b')).toBeNull()
  })

  it('shows only the current blank session as the localized New Session, excluded from search', () => {
    const currentBlank = summary('alpha-blank', 9, { blank: true })
    const staleBlank = summary('beta-blank', 8, { blank: true })
    const sessions = sessionState(
      [currentBlank, staleBlank],
      { current: currentBlank.id },
    )
    const b = mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([
        workspace('alpha', ['alpha-blank']), workspace('beta', ['beta-blank']),
      ])),
    })
    expect(screen.getByText('新会话')).toBeTruthy()
    expect(screen.queryByText('alpha-blank')).toBeNull()
    expect(screen.queryByText('beta-blank')).toBeNull()

    rerender(b, { useSessions: hook({ ...sessions, current: staleBlank.id }) })
    expect(screen.getAllByText('新会话')).toHaveLength(1)
    b.store.actions.setGroupBy('flat')
    rerender(b, {})
    expect(screen.getAllByText('新会话')).toHaveLength(1)
    // Search excludes blank rows entirely — neither the canonical stored
    // title nor the localized display label participates in matching.
    fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: 'new session' } })
    expect(screen.queryByText('新会话')).toBeNull()
    fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: '新会话' } })
    expect(screen.queryByText('新会话')).toBeNull()
  })

  it('shows local metadata matches immediately, then clears back to the grouped tree', async () => {
    vi.useFakeTimers()
    try {
      const sessions = sessionState([
        summary('needle-row', 2, { displayTitle: 'Needle row' }),
        summary('other-row', 1, { displayTitle: 'Other row' }),
      ])
      mount({
        useSessions: hook(sessions),
        useWorkspaces: hook(workspaceState([workspace('alpha', ['needle-row', 'other-row'])])),
      })
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话…')
      fireEvent.change(input, { target: { value: 'needle' } })
      const resultTree = screen.getByRole('tree', { name: '搜索结果' })
      expect(screen.getByRole('treeitem').textContent).toContain('Needle row')
      expect(screen.queryByText('Other row')).toBeNull()
      const status = screen.getByRole('status')
      expect(status.textContent).toBe('正在搜索会话历史…')
      expect(resultTree.contains(status)).toBe(false)

      fireEvent.change(input, { target: { value: 'zzz' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getByText('无匹配会话')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: '清除搜索' }))
      expect(input.value).toBe('')
      expect(screen.getByRole('tree', { name: '会话' })).toBeTruthy()
      // Clicking the field row focuses the input (wide mode).
      fireEvent.click(input.parentElement as HTMLElement)
      expect(document.activeElement).toBe(input)
    } finally {
      vi.useRealTimers()
    }
  })

  it('collapses an empty search on outside click but keeps a non-empty query expanded', () => {
    mount()
    const search = screen.getByRole('button', { name: '搜索会话' })
    fireEvent.click(search)
    expect(search.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(document.body)
    expect(search.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(search)
    const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话…')
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.click(document.body)
    expect(search.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(search)
    fireEvent.change(input, { target: { value: 'kept' } })
    fireEvent.click(document.body)
    expect(search.getAttribute('aria-expanded')).toBe('true')
    expect(input.value).toBe('kept')
  })

  it('switches scope without retyping, drops stale hits, and masks tool snippets before highlighting', async () => {
    vi.useFakeTimers()
    try {
      const searchSessions = vi.fn<WorkspaceBrowserProps['searchSessions']>()
        .mockResolvedValueOnce({ items: [{ ...message, sessionId: sid('other'), snippet: 'old excerpt' }], hasMore: false })
        .mockRejectedValueOnce(new Error('index unavailable'))
        .mockResolvedValue({ items: [{ ...message, sessionId: sid('other'), type: 'tool/result', snippet: 'secret a+b' }], hasMore: false })
      mount({ useSessions: hook(sessionState([summary('id-A+B', 2, { displayTitle: 'Local' }), summary('other', 1)])), searchSessions })
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      const scope = screen.getByRole<HTMLSelectElement>('combobox', { name: '搜索范围' })
      fireEvent.click(scope)
      expect(scope.value).toBe('messages')
      fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: 'A+B' } })
      expect(screen.getByText('Local')).toBeTruthy()
      expect(screen.getByText('A+B').tagName).toBe('MARK')
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getByText('old excerpt')).toBeTruthy()
      fireEvent.change(scope, { target: { value: 'calls' } })
      expect(searchSessions.mock.calls[0]![1].aborted).toBe(true)
      expect(screen.queryByText('old excerpt')).toBeNull()
      expect(screen.queryByText('Local')).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getByText('工具搜索暂不可用，请稍后重试。')).toBeTruthy()
      expect(screen.queryByText('无匹配会话')).toBeNull()
      fireEvent.change(scope, { target: { value: 'results' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getByRole('treeitem').textContent).toContain('*** a+b')
      expect(screen.getByText('a+b').tagName).toBe('MARK')
      expect(screen.getByRole('treeitem').textContent).toContain('工具结果')
      fireEvent.change(scope, { target: { value: 'all' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getAllByRole('treeitem')).toHaveLength(2)
      expect(searchSessions.mock.calls.map(call => call[2])).toEqual(['messages', 'calls', 'results', 'all'])
      fireEvent.click(screen.getByRole('button', { name: '清除搜索' }))
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('messages')
    } finally {
      vi.useRealTimers()
    }
  })

  it('adds Host content hits with context, offers the next batch, and opens without clearing the query', async () => {
    vi.useFakeTimers()
    try {
      const open = vi.fn()
      const searchSessions = vi.fn(async () => ({
        items: [{ ...message, sessionId: sid('body-hit'), snippet: '…the waterfall token appears here…' }],
        hasMore: true,
        nextCursor: 'next-batch',
      }))
      mount({
        useSessions: hook(sessionState([
          summary('body-hit', 1, { displayTitle: 'Research notes' }),
        ])),
        useWorkspaces: hook(workspaceState([
          workspace('research', ['body-hit'], 'Research Workspace'),
        ])),
        open,
        searchSessions,
      })
      const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话…')
      fireEvent.change(input, { target: { value: 'waterfall token' } })
      expect(screen.getByText('正在搜索会话历史…')).toBeTruthy()
      expect(screen.queryByText('Research notes')).toBeNull()

      await act(async () => { await vi.advanceTimersByTimeAsync(250) })

      expect(searchSessions).toHaveBeenCalledWith('waterfall token', expect.any(AbortSignal), 'messages')
      expect(screen.getByText('Research notes')).toBeTruthy()
      expect(screen.getByText('Research Workspace')).toBeTruthy()
      expect(screen.getByRole('treeitem').textContent).toContain('…the waterfall token appears here…')
      expect(screen.getByText('waterfall').tagName).toBe('MARK')
      expect(screen.getByText('token').tagName).toBe('MARK')
      expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy()
      fireEvent.click(screen.getByRole('treeitem'))
      expect(open).toHaveBeenCalledWith(sid('body-hit'))
      expect(input.value).toBe('waterfall token')
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds programmatic search input to a schema-valid request without splitting an astral character', async () => {
    vi.useFakeTimers()
    try {
      const searchSessions = vi.fn(async () => ({ items: [], hasMore: false }))
      mount({ searchSessions })
      const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话…')
      expect(input.maxLength).toBe(500)
      fireEvent.change(input, { target: { value: 'y'.repeat(501) } })
      expect(input.value).toBe('y'.repeat(500))
      const expected = `prefix${'x'.repeat(493)}`
      fireEvent.change(input, {
        target: { value: `prefix\0${'x'.repeat(493)}😀tail` },
      })

      expect(input.value).toBe(expected)
      expect(input.value.length).toBe(499)
      expect(input.value).not.toContain('\0')
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(searchSessions).toHaveBeenCalledOnce()
      expect(searchSessions).toHaveBeenCalledWith(expected, expect.any(AbortSignal), 'messages')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps local matches and shows a lightweight warning when Host search fails', async () => {
    vi.useFakeTimers()
    try {
      const searchSessions = vi.fn(async () => { throw new Error('index unavailable') })
      mount({
        useSessions: hook(sessionState([
          summary('local-hit', 1, { displayTitle: 'Needle title' }),
        ])),
        useWorkspaces: hook(workspaceState([workspace('alpha', ['local-hit'])])),
        searchSessions,
      })
      fireEvent.change(screen.getByPlaceholderText('搜索会话…'), {
        target: { value: 'needle' },
      })
      expect(screen.getByRole('treeitem').textContent).toContain('Needle title')
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getByRole('treeitem').textContent).toContain('Needle title')
      expect(screen.getByText('内容搜索暂不可用，仅显示名称和 ID 匹配。')).toBeTruthy()
      expect(screen.queryByText('无匹配会话')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts a superseded request and ignores its stale result', async () => {
    vi.useFakeTimers()
    try {
      let resolveFirst!: (value: {
        items: (typeof message & { sessionId: SessionId; snippet: string })[]
        hasMore: boolean
      }) => void
      const first = new Promise<{
        items: (typeof message & { sessionId: SessionId; snippet: string })[]
        hasMore: boolean
      }>((resolve) => { resolveFirst = resolve })
      const searchSessions = vi.fn((query: string, _signal: AbortSignal) => query === 'first'
        ? first
        : Promise.resolve({
          items: [{ ...message, sessionId: sid('second-hit'), snippet: 'second excerpt' }],
          hasMore: false,
        }))
      mount({
        useSessions: hook(sessionState([
          summary('first-hit', 2, { displayTitle: 'Old result' }),
          summary('second-hit', 1, { displayTitle: 'Fresh result' }),
        ])),
        searchSessions,
      })
      const input = screen.getByPlaceholderText('搜索会话…')
      fireEvent.change(input, { target: { value: 'first' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      const firstSignal = searchSessions.mock.calls[0]?.[1] as AbortSignal
      expect(firstSignal.aborted).toBe(false)

      fireEvent.change(input, { target: { value: 'second' } })
      expect(firstSignal.aborted).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getByText('Fresh result')).toBeTruthy()

      await act(async () => {
        resolveFirst({
          items: [{ ...message, sessionId: sid('first-hit'), snippet: 'stale excerpt' }],
          hasMore: false,
        })
        await Promise.resolve()
      })
      expect(screen.queryByText('Old result')).toBeNull()
      expect(screen.getByText('Fresh result')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a rejected request after it has been superseded', async () => {
    vi.useFakeTimers()
    try {
      let rejectFirst!: (reason: Error) => void
      const first = new Promise<never>((_resolve, reject) => { rejectFirst = reject })
      const searchSessions = vi.fn((query: string) => query === 'first'
        ? first
        : Promise.resolve({ items: [], hasMore: false }))
      mount({ searchSessions })
      const input = screen.getByPlaceholderText('搜索会话…')
      fireEvent.change(input, { target: { value: 'first' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })

      fireEvent.change(input, { target: { value: 'second' } })
      await act(async () => {
        rejectFirst(new Error('stale failure'))
        await Promise.resolve()
      })
      expect(screen.queryByText('内容搜索暂不可用，仅显示名称和 ID 匹配。')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the no-sessions empty state in both modes and resolves an empty search', async () => {
    vi.useFakeTimers()
    try {
      const b = mount()
      expect(screen.getByText('暂无会话')).toBeTruthy()
      b.store.actions.setGroupBy('flat')
      rerender(b, {})
      expect(screen.getByText('暂无会话')).toBeTruthy()
      fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: 'x' } })
      expect(screen.getByText('正在搜索会话历史…')).toBeTruthy()
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getByText('无匹配会话')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('rail state renders icon controls that request expansion', () => {
    vi.useFakeTimers()
    try {
      const expandSidebar = vi.fn()
      const b = mount({ wide: false, expandSidebar })
      // No wide chrome in rail state.
      expect(screen.queryByText('工作区')).toBeNull()
      expect(screen.queryByPlaceholderText('搜索会话…')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      expect(expandSidebar).toHaveBeenCalledTimes(1)
      // The wide flip mounts the input and focuses it after the slide.
      rerender(b, { wide: true })
      const input = screen.getByPlaceholderText('搜索会话…')
      act(() => { vi.advanceTimersByTime(300) })
      expect(document.activeElement).toBe(input)
      // Wide search button is decorative (tabIndex -1, no expand call).
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      expect(expandSidebar).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rail add-workspace raises the directory flow in place, with no menu and no expansion', () => {
    const expandSidebar = vi.fn()
    mount({ wide: false, expandSidebar, useWorkspaces: hook(workspaceState([workspace('alpha', [])])) })
    fireEvent.click(screen.getByRole('button', { name: '添加工作区' }))
    expect(expandSidebar).not.toHaveBeenCalled()
    // Adding is the header's only action, so the gesture IS that action: no
    // one-row popover, and existing workspaces stay in the tree below.
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'alpha' })).toBeNull()
    expect(screen.getByTestId('directory-flow')).toBeTruthy()
  })

  it('hides the add button when no directory-flow occupant is composed', () => {
    mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [])])),
      useDirectoryFlow: bindSnapshotSelector({ getSnapshot: () => false, subscribe: () => () => {} }),
    })
    // Nothing to add with, so the header offers no dead button.
    expect(screen.queryByRole('button', { name: '添加工作区' })).toBeNull()
    expect(screen.getByText('alpha')).toBeTruthy()
  })

  it('uses the full expanded Workspace section when resolving a Workspace drop half', () => {
    const insertWorkspaceBefore = vi.fn(async () => {})
    const sessions = sessionState(Array.from({ length: 5 }, (_, index) => summary(`beta-${index}`, index)))
    mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([
        workspace('alpha', []),
        workspace('beta', sessions.ids),
        workspace('tail', []),
      ])),
      insertWorkspaceBefore,
    })
    fireEvent.click(screen.getByText('beta'))
    const source = screen.getByText('tail').closest('[role="treeitem"]') as HTMLElement
    let targetSection = screen.getByText('beta').closest('[role="treeitem"]')?.parentElement as HTMLElement
    while (targetSection.parentElement?.getAttribute('role') !== 'tree') {
      targetSection = targetSection.parentElement as HTMLElement
    }
    targetSection.getBoundingClientRect = () => ({
      top: 100, bottom: 300, left: 0, right: 200, width: 200, height: 200, x: 0, y: 100, toJSON: () => ({}),
    })
    fireEvent.dragStart(source, { dataTransfer: dragData() })
    // y=190 is below the header row but still in the top half of the whole
    // expanded section, so the target is before beta rather than after it.
    fireDrag(targetSection, 'drop', 190)
    expect(insertWorkspaceBefore).toHaveBeenCalledWith(wid('tail'), wid('beta'))
  })

  it('draws the first Workspace insertion boundary on the scroll container', () => {
    mount({
      useWorkspaces: hook(workspaceState([
        workspace('alpha', []),
        workspace('beta', []),
      ])),
    })
    const source = screen.getByText('beta').closest('[role="treeitem"]') as HTMLElement
    let firstSection = screen.getByText('alpha').closest('[role="treeitem"]')?.parentElement as HTMLElement
    while (firstSection.parentElement?.getAttribute('role') !== 'tree') {
      firstSection = firstSection.parentElement as HTMLElement
    }
    firstSection.getBoundingClientRect = () => ({
      top: 100, bottom: 134, left: 0, right: 200, width: 200, height: 34, x: 0, y: 100, toJSON: () => ({}),
    })
    fireEvent.dragStart(source, { dataTransfer: dragData() })
    fireDrag(firstSection, 'dragOver', 105)
    expect(firstSection.parentElement?.className).toContain('listTopDropActive')
    const marker = firstSection.parentElement?.previousElementSibling
    expect(marker?.className).toContain('listTopDropIndicator')
  })

  it('accepts a document-level drop and commits the last Workspace marker on drag end', () => {
    const insertWorkspaceBefore = vi.fn(async () => {})
    mount({
      useWorkspaces: hook(workspaceState([
        workspace('alpha', []),
        workspace('beta', []),
        workspace('tail', []),
      ])),
      insertWorkspaceBefore,
    })
    const source = screen.getByText('tail').closest('[role="treeitem"]') as HTMLElement
    let target = screen.getByText('beta').closest('[role="treeitem"]')?.parentElement as HTMLElement
    while (target.parentElement?.getAttribute('role') !== 'tree') {
      target = target.parentElement as HTMLElement
    }
    target.getBoundingClientRect = () => ({
      top: 100, bottom: 134, left: 0, right: 200, width: 200, height: 34, x: 0, y: 100, toJSON: () => ({}),
    })
    fireEvent.dragStart(source, { dataTransfer: dragData() })
    fireDrag(target, 'dragOver', 105)
    const outsideDrop = createEvent.drop(document.body)
    Object.defineProperty(outsideDrop, 'dataTransfer', { value: dragData() })
    fireEvent(document.body, outsideDrop)
    expect(outsideDrop.defaultPrevented).toBe(true)
    fireEvent.dragEnd(source)
    expect(insertWorkspaceBefore).toHaveBeenCalledWith(wid('tail'), wid('beta'))
  })

  it('drag reorder reports the anchor to insertSessionBefore and skips no-op drops', () => {
    const insertSessionBefore = vi.fn(async () => {})
    const sessions = sessionState([summary('one', 3), summary('two', 2), summary('three', 1)])
    mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['one', 'two', 'three'])])),
      insertSessionBefore,
    })
    fireEvent.click(screen.getByText('alpha'))
    const rows = screen.getAllByRole('treeitem').slice(1) // drop the group header
    const [one, , three] = rows as [HTMLElement, HTMLElement, HTMLElement]
    three.getBoundingClientRect = () => ({
      top: 200, bottom: 234, left: 0, right: 200, width: 200, height: 34, x: 0, y: 200, toJSON: () => ({}),
    })
    const dataTransfer = dragData()
    fireEvent.dragStart(one, { dataTransfer })
    // Drop on the top half of "three": insert one before three.
    fireDrag(three, 'dragOver', 205)
    fireDrag(three, 'drop', 205)
    expect(insertSessionBefore).toHaveBeenCalledWith(wid('alpha'), sid('one'), sid('three'))

    // Dropping right back onto its own position is a no-op — top half
    // (anchor = itself) and bottom half (anchor = the next root) alike.
    fireEvent.dragStart(one, { dataTransfer })
    one.getBoundingClientRect = () => ({
      top: 100, bottom: 134, left: 0, right: 200, width: 200, height: 34, x: 0, y: 100, toJSON: () => ({}),
    })
    fireDrag(one, 'dragOver', 105)
    fireDrag(one, 'drop', 105)
    expect(insertSessionBefore).toHaveBeenCalledTimes(1)
    fireEvent.dragStart(one, { dataTransfer })
    fireDrag(one, 'drop', 130)
    expect(insertSessionBefore).toHaveBeenCalledTimes(1)
  })

  it('persists Ungrouped drag order in both modes without writing a Host Workspace account', async () => {
    const insertSessionBefore = vi.fn(async () => {})
    const sessions = sessionState([summary('one', 3), summary('two', 2), summary('three', 1)])
    const b = mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([])),
      insertSessionBefore,
    })
    fireEvent.click(screen.getByText('未分组'))

    const dragAfter = (sourceTitle: string, targetTitle: string): void => {
      const source = screen.getByText(sourceTitle).closest('[role="treeitem"]') as HTMLElement
      const target = screen.getByText(targetTitle).closest('[role="treeitem"]') as HTMLElement
      target.getBoundingClientRect = () => ({
        top: 150, bottom: 184, left: 0, right: 200, width: 200, height: 34, x: 0, y: 150, toJSON: () => ({}),
      })
      fireEvent.dragStart(source, { dataTransfer: dragData() })
      fireDrag(target, 'drop', 180)
    }

    dragAfter('one', 'three')
    expect(b.store.getSnapshot().sessionOrderByAccount[UNGROUPED_KEY]).toEqual(['two', 'three', 'one'])
    dragAfter('two', 'one')
    expect(b.store.getSnapshot().sessionOrderByAccount[UNGROUPED_KEY]).toEqual(['three', 'one', 'two'])
    expect(insertSessionBefore).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '最近更新' }))
    await waitFor(() => {
      expect(b.store.getSnapshot().sessionOrderByAccount[UNGROUPED_KEY]).toEqual(['one', 'two', 'three'])
    })
    dragAfter('one', 'three')
    expect(b.store.getSnapshot().sessionOrderByAccount[UNGROUPED_KEY]).toEqual(['two', 'three', 'one'])
    expect(insertSessionBefore).not.toHaveBeenCalled()

    b.view.unmount()
    const restored = mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([])),
      insertSessionBefore,
    })
    expect(restored.store.getSnapshot().sessionOrderByAccount[UNGROUPED_KEY]).toEqual(['two', 'three', 'one'])
    expect(screen.getAllByRole('treeitem').slice(1).map(row => row.textContent)).toEqual([
      expect.stringContaining('two'),
      expect.stringContaining('three'),
      expect.stringContaining('one'),
    ])
  })

  it('still sends the reorder when the dragged row left the group mid-drag', () => {
    const insertSessionBefore = vi.fn(async () => {})
    const sessions = sessionState([summary('one', 2), summary('two', 1)])
    const b = mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['one', 'two'])])),
      insertSessionBefore,
    })
    fireEvent.click(screen.getByText('alpha'))
    const one = screen.getByText('one').closest('[role="treeitem"]') as HTMLElement
    fireEvent.dragStart(one, { dataTransfer: dragData() })
    // The host dropped "one" from the workspace account while the drag is in
    // flight: the source index is gone but the drop still resolves its anchor.
    rerender(b, { useWorkspaces: hook(workspaceState([workspace('alpha', ['two'])])) })
    const two = screen.getByText('two').closest('[role="treeitem"]') as HTMLElement
    two.getBoundingClientRect = () => ({
      top: 150, bottom: 184, left: 0, right: 200, width: 200, height: 34, x: 0, y: 150, toJSON: () => ({}),
    })
    fireDrag(two, 'drop', 155)
    expect(insertSessionBefore).toHaveBeenCalledWith(wid('alpha'), sid('one'), sid('two'))
  })

  it('drag end without a drop clears markers; bottom-half drop appends past the last row', () => {
    const insertSessionBefore = vi.fn(async () => {})
    const sessions = sessionState([summary('one', 2), summary('two', 1)])
    mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['one', 'two'])])),
      insertSessionBefore,
    })
    fireEvent.click(screen.getByText('alpha'))
    const [one, two] = screen.getAllByRole('treeitem').slice(1) as [HTMLElement, HTMLElement]
    two.getBoundingClientRect = () => ({
      top: 150, bottom: 184, left: 0, right: 200, width: 200, height: 34, x: 0, y: 150, toJSON: () => ({}),
    })
    const dataTransfer = dragData()
    fireEvent.dragStart(one, { dataTransfer })
    fireEvent.dragEnd(one)
    // The drag ended: rows no longer accept drops.
    fireDrag(two, 'drop', 180)
    expect(insertSessionBefore).not.toHaveBeenCalled()

    // Bottom half of the last row: append (anchor omitted).
    fireEvent.dragStart(one, { dataTransfer })
    fireDrag(two, 'dragOver', 180)
    fireDrag(two, 'drop', 180)
    expect(insertSessionBefore).toHaveBeenCalledWith(wid('alpha'), sid('one'), undefined)
  })

  it('accepts a document-level drop and commits the last Session marker on drag end', () => {
    const insertSessionBefore = vi.fn(async () => {})
    mount({
      useSessions: hook(sessionState([summary('one', 2), summary('two', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['one', 'two'])])),
      insertSessionBefore,
    })
    fireEvent.click(screen.getByText('alpha'))
    const [one, two] = screen.getAllByRole('treeitem').slice(1) as [HTMLElement, HTMLElement]
    two.getBoundingClientRect = () => ({
      top: 150, bottom: 184, left: 0, right: 200, width: 200, height: 34, x: 0, y: 150, toJSON: () => ({}),
    })
    fireEvent.dragStart(one, { dataTransfer: dragData() })
    fireDrag(two, 'dragOver', 180)
    const outsideDrop = createEvent.drop(document.body)
    Object.defineProperty(outsideDrop, 'dataTransfer', { value: dragData() })
    fireEvent(document.body, outsideDrop)
    expect(outsideDrop.defaultPrevented).toBe(true)
    fireEvent.dragEnd(one)
    expect(insertSessionBefore).toHaveBeenCalledWith(wid('alpha'), sid('one'), undefined)
  })

  it('logs and keeps the order when the reorder call rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const insertSessionBefore = vi.fn(async () => { throw new Error('stale anchor') })
      const sessions = sessionState([summary('one', 2), summary('two', 1)])
      mount({
        useSessions: hook(sessions),
        useWorkspaces: hook(workspaceState([workspace('alpha', ['one', 'two'])])),
        insertSessionBefore,
      })
      fireEvent.click(screen.getByText('alpha'))
      const [one, two] = screen.getAllByRole('treeitem').slice(1) as [HTMLElement, HTMLElement]
      two.getBoundingClientRect = () => ({
        top: 150, bottom: 184, left: 0, right: 200, width: 200, height: 34, x: 0, y: 150, toJSON: () => ({}),
      })
      const dataTransfer = dragData()
      fireEvent.dragStart(one, { dataTransfer })
      fireDrag(two, 'drop', 180)
      await waitFor(() => { expect(warn).toHaveBeenCalledWith('session reorder rejected:', expect.any(Error)) })
    } finally {
      warn.mockRestore()
    }
  })

  it('renames a workspace through the row menu dialog', async () => {
    let resolveRename!: () => void
    const renameWorkspace = vi.fn(() => new Promise<void>((resolve) => { resolveRename = resolve }))
    mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [], 'Alpha'), workspace('beta', [], 'Beta')])),
      renameWorkspace,
    })
    fireEvent.click(screen.getByRole('button', { name: '工作区“Alpha”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '重命名' }))
    const input = screen.getByLabelText<HTMLInputElement>('工作区名称')
    expect(input.value).toBe('Alpha')
    // Unchanged and blank names stay blocked.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重命名' }).disabled).toBe(true)
    fireEvent.change(input, { target: { value: '   ' } })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重命名' }).disabled).toBe(true)
    // A duplicate of another workspace's title shows the inline conflict.
    fireEvent.change(input, { target: { value: ' Beta ' } })
    expect(screen.getByRole('alert').textContent).toBe('已存在名为“Beta”的工作区。')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重命名' }).disabled).toBe(true)
    fireEvent.change(input, { target: { value: 'Gamma' } })
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    expect(renameWorkspace).toHaveBeenCalledWith(wid('alpha'), 'Gamma')
    // While renaming: input disabled, close blocked, Enter ignored.
    expect(input.disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    await act(async () => { resolveRename() })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('rename via Enter, failure surfaces the error, Cancel closes', async () => {
    const renameWorkspace = vi.fn(async () => { throw new Error('rename conflict') })
    mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [], 'Alpha')])),
      renameWorkspace,
    })
    fireEvent.click(screen.getByRole('button', { name: '工作区“Alpha”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '重命名' }))
    const input = screen.getByLabelText<HTMLInputElement>('工作区名称')
    // Enter with a blocked draft (unchanged) does nothing.
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameWorkspace).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'Renamed' } })
    fireEvent.keyDown(input, { key: 'a' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameWorkspace).toHaveBeenCalledWith(wid('alpha'), 'Renamed')
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('rename conflict') })
    // The dialog stays for retry; typing clears the error; Cancel closes.
    fireEvent.change(input, { target: { value: 'Renamed2' } })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('reports non-Error rename failures as text', async () => {
    const renameWorkspace = vi.fn(async () => { throw 'denied' })
    mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [], 'Alpha')])),
      renameWorkspace,
    })
    fireEvent.click(screen.getByRole('button', { name: '工作区“Alpha”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '重命名' }))
    fireEvent.change(screen.getByLabelText('工作区名称'), { target: { value: 'Other' } })
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('denied') })
  })

  it('confirms Workspace deletion, explains retention, and blocks duplicate submission', async () => {
    let resolveDelete!: () => void
    const deleteWorkspace = vi.fn(() => new Promise<void>((resolve) => { resolveDelete = resolve }))
    const browser = mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', ['session'], 'Alpha')])),
      deleteWorkspace,
    })
    fireEvent.click(screen.getByRole('button', { name: '工作区“Alpha”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除工作区' }))
    const dialog = screen.getByRole('dialog', { name: '删除工作区' })
    expect(dialog.textContent).toContain('将把“Alpha”从工作区列表中移除')
    expect(dialog.textContent).toContain('文件夹与会话记录会保留')
    expect(dialog.textContent).toContain('其会话将显示在“未分组”下')

    const confirm = screen.getByRole<HTMLButtonElement>('button', { name: '删除工作区' })
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    expect(deleteWorkspace).toHaveBeenCalledOnce()
    expect(deleteWorkspace).toHaveBeenCalledWith(wid('alpha'))
    expect(confirm.disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '取消' }).disabled).toBe(true)
    expect(screen.getByRole('status').textContent).toBe('正在删除工作区…')
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.getByRole('dialog', { name: '删除工作区' })).toBeTruthy()
    await act(async () => { resolveDelete() })
    // RPC success alone does not close: the component waits until its
    // useWorkspaces projection has committed the removal, preventing a stale
    // Workspace frame from leaking into the next gesture.
    expect(screen.getByRole('dialog', { name: '删除工作区' })).toBeTruthy()
    rerender(browser, { useWorkspaces: hook(workspaceState([])) })
    expect(screen.queryByRole('dialog', { name: '删除工作区' })).toBeNull()
  })

  it('keeps the delete dialog open on failure and allows retry or cancellation', async () => {
    const deleteWorkspace = vi.fn()
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockRejectedValueOnce('denied')
    mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [], 'Alpha')])),
      deleteWorkspace,
    })
    fireEvent.click(screen.getByRole('button', { name: '工作区“Alpha”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除工作区' }))
    fireEvent.click(screen.getByRole('button', { name: '删除工作区' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('storage unavailable') })
    expect(screen.getByRole('dialog', { name: '删除工作区' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '删除工作区' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('denied') })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog', { name: '删除工作区' })).toBeNull()
  })

  it('Cancel, Escape, and Close dismiss deletion without calling the action', () => {
    const deleteWorkspace = vi.fn(async () => {})
    mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [], 'Alpha')])),
      deleteWorkspace,
    })
    const open = () => {
      fireEvent.click(screen.getByRole('button', { name: '工作区“Alpha”的操作' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '删除工作区' }))
    }
    open()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    open()
    fireEvent.keyDown(document, { key: 'Escape' })
    open()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(deleteWorkspace).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: '删除工作区' })).toBeNull()
  })

  it('search hides drag affordances (rows are not draggable during search)', () => {
    const sessions = sessionState([summary('needle-a', 2, { displayTitle: 'Needle A' })])
    mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['needle-a'])])),
    })
    fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: 'needle' } })
    const row = screen.getByRole('treeitem', { name: /Needle A/ })
    expect(row.hasAttribute('draggable')).toBe(false)
  })
})

describe('WorkspaceBrowser reading seam', () => {
  const state = (unread: SessionReadingState['unread'], report = vi.fn()) => ({ unread, mark: vi.fn(), report })

  it('marks unread rows with the done or error dot and routes the row-menu mark', () => {
    const reading = state({ [sid('fresh')]: { failed: false }, [sid('broken')]: { failed: true } })
    const b = mount({
      useSessions: hook(sessionState([summary('fresh', 3), summary('broken', 2), summary('quiet', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['fresh', 'broken', 'quiet'])])),
      useSessionReading: hook(reading),
    })
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.getByText('未读')).toBeTruthy()
    expect(screen.getByText('运行失败')).toBeTruthy()
    // A row already read carries no marker at all.
    expect(screen.queryByText('quiet')).toBeTruthy()
    expect(screen.queryAllByText('空闲')).toHaveLength(0)
    // The menu offers the mark the row does not carry and reports the row's state.
    fireEvent.click(screen.getByRole('button', { name: '会话“fresh”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '标为已读' }))
    expect(reading.mark).toHaveBeenCalledExactlyOnceWith(sid('fresh'), 'read')
    fireEvent.click(screen.getByRole('button', { name: '会话“quiet”的操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '标为未读' }))
    expect(reading.mark).toHaveBeenLastCalledWith(sid('quiet'), 'unread')
    b.view.unmount()
  })

  it('lends the reading mark to search rows and the flat list', () => {
    const reading = state({ [sid('fresh')]: { failed: false } })
    const b = mount({
      useSessions: hook(sessionState([summary('fresh', 3), summary('quiet', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['fresh', 'quiet'])])),
      useSessionReading: hook(reading),
    })
    b.store.actions.setGroupBy('flat')
    rerender(b, {})
    expect(screen.getByText('未读')).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: 'fresh' } })
    expect(screen.getByText('未读')).toBeTruthy()
  })

  it('reports whether the selected session currently has a rendered row', () => {
    const reading = state({}, vi.fn())
    const sessions = [summary('kept', 9), summary('other', 8)]
    const b = mount({
      useSessions: hook(sessionState(sessions, { current: sid('kept') })),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['kept', 'other'])])),
      useSessionReading: hook(reading),
    })
    // The selected session's group opens by default, so its row is on screen.
    expect(reading.report).toHaveBeenLastCalledWith(sid('kept'), true)
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.queryByText('kept')).toBeNull()
    expect(reading.report).toHaveBeenLastCalledWith(sid('kept'), false)
    fireEvent.click(screen.getByText('alpha'))
    expect(reading.report).toHaveBeenLastCalledWith(sid('kept'), true)
    // A hidden row behind a folded overflow slice counts as not rendered.
    const overflow = [summary('kept', 9), ...Array.from({ length: 5 }, (_, index) => summary(`fill-${index}`, 8 - index))]
    rerender(b, {
      useSessions: hook(sessionState(overflow, { current: sid('fill-4') })),
      useWorkspaces: hook(workspaceState([workspace('alpha', overflow.map(item => item.id))])),
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.queryByText('fill-4')).toBeNull()
    expect(reading.report).toHaveBeenLastCalledWith(sid('fill-4'), false)
    fireEvent.click(screen.getByRole('button', { name: '展开其余 1 个会话' }))
    expect(screen.getByText('fill-4')).toBeTruthy()
    expect(reading.report).toHaveBeenLastCalledWith(sid('fill-4'), true)
    // Search, the flat list, and the collapsed rail each replace the tree.
    fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: 'nothing-matches' } })
    expect(reading.report).toHaveBeenLastCalledWith(sid('fill-4'), false)
    // Leaving search remounts the tree, whose transient overflow expansion
    // starts over: the sixth row is folded again until the reader expands it.
    fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: '' } })
    expect(reading.report).toHaveBeenLastCalledWith(sid('fill-4'), false)
    fireEvent.click(screen.getByRole('button', { name: '展开其余 1 个会话' }))
    expect(reading.report).toHaveBeenLastCalledWith(sid('fill-4'), true)
    // The flat list renders every row.
    b.store.actions.setGroupBy('flat')
    rerender(b, {})
    expect(reading.report).toHaveBeenLastCalledWith(sid('fill-4'), true)
    rerender(b, { wide: false })
    expect(reading.report).toHaveBeenLastCalledWith(sid('fill-4'), false)
    b.view.unmount()
  })

  it('survives the reading seam appearing and disappearing under a mounted browser', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const b = mount({
        useSessions: hook(sessionState([summary('kept', 9)])),
        useWorkspaces: hook(workspaceState([workspace('alpha', ['kept'])])),
      })
      fireEvent.click(screen.getByText('alpha'))
      expect(screen.getByText('kept')).toBeTruthy()
      rerender(b, { useSessionReading: hook(state({ [sid('kept')]: { failed: false } })) })
      expect(screen.getByText('未读')).toBeTruthy()
      delete b.props.useSessionReading
      rerender(b, {})
      expect(screen.queryByText('未读')).toBeNull()
      expect(screen.getByText('kept')).toBeTruthy()
      rerender(b, { useSessionReading: hook(state({ [sid('kept')]: { failed: true } })) })
      expect(screen.getByText('运行失败')).toBeTruthy()
      // Only the stateless bridge remounts: a query typed before the seam moved stays in the search box.
      fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: 'kept' } })
      delete b.props.useSessionReading
      rerender(b, {})
      rerender(b, { useSessionReading: hook(state({ [sid('kept')]: { failed: true } })) })
      expect(screen.getByPlaceholderText('搜索会话…')).toHaveProperty('value', 'kept')
      expect(screen.getByText('kept')).toBeTruthy()
      expect(error).not.toHaveBeenCalled()
    } finally {
      error.mockRestore()
    }
  })
})

describe('sidebar search batches', () => {
  const BATCH = 20
  const rows = (): HTMLElement[] => screen.getAllByRole('treeitem')
  const page = (from: number, count: number, cursor?: string) => ({
    items: Array.from({ length: count }, (_, index) => ({ ...message, sessionId: sid(`hit-${from + index}`), snippet: `excerpt ${from + index}` })),
    hasMore: cursor !== undefined,
    ...cursor === undefined ? {} : { nextCursor: cursor },
  })
  function hits(total: number) {
    const searchSessions = vi.fn(async (_query: string, _signal: AbortSignal, _scope: string, cursor?: string) => {
      const from = cursor === undefined ? 0 : Number.parseInt(cursor.slice(1), 10)
      const remaining = total - from
      return remaining <= BATCH
        ? page(from, remaining)
        : page(from, BATCH, `c${from + BATCH}`)
    })
    return { searchSessions, cursors: (): Array<string | undefined> => searchSessions.mock.calls.map(call => call[3]) }
  }
  function mountHits(total: number, limit = BATCH) {
    const world = hits(total)
    const summaries = Array.from({ length: total }, (_, index) => summary(`hit-${index}`, index))
    mount({
      useSessions: hook(sessionState(summaries)),
      searchSessions: world.searchSessions,
      searchResultLimit: limit,
    })
    fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: 'needle' } })
    return world
  }
  const settle = async (): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(250) }) }
  const click = async (name: string): Promise<void> => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })) }) }

  afterEach(() => { vi.useRealTimers() })

  it('loads the next batch only on request and appends it without re-searching', async () => {
    vi.useFakeTimers()
    const world = mountHits(45)
    await settle()

    expect(rows()).toHaveLength(20)
    expect(screen.queryByText('仅显示前 20 条结果，请缩小搜索范围。')).toBeNull()
    expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy()
    expect(world.cursors()).toEqual([undefined])

    await click('加载更多')
    expect(rows()).toHaveLength(40)
    expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy()
    await click('加载更多')
    expect(rows()).toHaveLength(45)
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
    expect(world.cursors()).toEqual([undefined, 'c20', 'c40'])
    // Each batch keeps the query in the box and appends behind the earlier rows.
    expect(screen.getByPlaceholderText('搜索会话…')).toHaveProperty('value', 'needle')
    expect(rows()[39]!.textContent).toContain('hit-39')
    expect(rows()[0]!.textContent).toContain('hit-0')
  })

  it('does not offer another batch before the first one arrives or once the stream ends', async () => {
    vi.useFakeTimers()
    mountHits(7)
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
    await settle()
    expect(rows()).toHaveLength(7)
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
  })

  it('stops at five batches and says that the list is capped', async () => {
    vi.useFakeTimers()
    const world = mountHits(130)
    await settle()
    for (let batch = 1; batch < 5; batch++) await click('加载更多')

    expect(rows()).toHaveLength(100)
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
    expect(screen.getByText('已显示前 100 条结果。')).toBeTruthy()
    expect(world.cursors()).toHaveLength(5)
  })

  it('keeps loaded rows while a batch loads, and after it fails lets the user retry the same batch', async () => {
    vi.useFakeTimers()
    const world = hits(40)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const failing = world.searchSessions.getMockImplementation()!
    mount({
      useSessions: hook(sessionState(Array.from({ length: 40 }, (_, index) => summary(`hit-${index}`, index)))),
      searchSessions: world.searchSessions,
    })
    fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: 'needle' } })
    await settle()
    world.searchSessions.mockImplementationOnce(async () => {
      await gate
      throw new Error('transport closed')
    })

    await click('加载更多')
    expect(screen.getByRole('button', { name: '加载更多' })).toHaveProperty('disabled', true)
    expect(screen.getByText('正在加载更多…')).toBeTruthy()
    expect(rows()).toHaveLength(20)
    await act(async () => { release() })
    expect(rows()).toHaveLength(20)
    expect(screen.getByText('加载更多失败，请重试。')).toBeTruthy()
    expect(screen.getByRole('button', { name: '加载更多' })).toHaveProperty('disabled', false)

    world.searchSessions.mockImplementationOnce(failing)
    await click('加载更多')
    expect(rows()).toHaveLength(40)
    expect(screen.queryByText('加载更多失败，请重试。')).toBeNull()
    expect(world.cursors()).toEqual([undefined, 'c20', 'c20'])
  })

  it('offers to search again when the Host refuses the continuation, keeping the loaded rows until then', async () => {
    vi.useFakeTimers()
    const world = hits(60)
    mount({
      useSessions: hook(sessionState(Array.from({ length: 60 }, (_, index) => summary(`hit-${index}`, index)))),
      searchSessions: world.searchSessions,
    })
    fireEvent.change(screen.getByPlaceholderText('搜索会话…'), { target: { value: 'needle' } })
    await settle()
    world.searchSessions
      .mockImplementationOnce(async () => { throw new SearchRefused('session-search cursor is stale') })
      .mockImplementationOnce(async () => page(0, 1))
    await click('加载更多')

    expect(rows()).toHaveLength(20)
    expect(screen.getByText('会话内容已更新，请重新搜索。')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
    await click('重新搜索')
    // The restart is a fresh first-batch request: the loaded rows wait for it.
    expect(screen.getByText('正在搜索会话历史…')).toBeTruthy()
    await settle()

    expect(rows()).toHaveLength(1)
    expect(screen.queryByText('会话内容已更新，请重新搜索。')).toBeNull()
    expect(world.cursors()).toEqual([undefined, 'c20', undefined])
  })

  it('resets to the first batch when the scope changes', async () => {
    vi.useFakeTimers()
    const world = mountHits(45)
    fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
    await settle()
    await click('加载更多')
    expect(rows()).toHaveLength(40)

    await act(async () => { fireEvent.change(screen.getByRole('combobox', { name: '搜索范围' }), { target: { value: 'all' } }) })
    await settle()

    expect(rows()).toHaveLength(20)
    expect(world.searchSessions.mock.calls.map(call => [call[2], call[3]])).toEqual([
      ['messages', undefined], ['messages', 'c20'], ['all', undefined],
    ])
  })
})
