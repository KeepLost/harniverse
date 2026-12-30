// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionListState, SnapshotStore, WorkspaceListState } from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import type { ShortcutCatalogEntry, ShortcutFixedEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import { createShortcutsStore } from '../src/client/store.ts'
import { ShortcutSheet } from '../src/client/ShortcutSheet.tsx'
import { en, zh } from '../src/client/locales.ts'

const catalog: readonly ShortcutCatalogEntry[] = [
  { id: 'session.new' as never, group: 'session', order: 0, label: '新建会话', names: { zh: '新建会话', en: 'New session' }, keys: ['Alt', '+', 'Shift', '+', 'N'], binding: { code: 'KeyN', modifiers: ['alt', 'shift'] } },
  { id: 'shortcuts.open' as never, group: 'help', order: 10, label: '打开快捷键速查', names: { zh: '打开快捷键速查', en: 'Open shortcut cheat sheet' }, keys: ['Ctrl', '+', '/'], binding: { code: 'Slash', modifiers: ['control'] } },
  { id: 'linux.only' as never, group: 'help', order: 20, label: '仅 macOS', names: { zh: '仅 macOS', en: 'macOS only' }, keys: [], binding: null },
]
const fixed: readonly ShortcutFixedEntry[] = [
  { id: 'input.send' as never, group: 'existing', order: 0, label: '发送', names: { zh: '发送', en: 'Send' }, keys: ['Enter'] },
]

afterEach(cleanup)

const emptySessions = createSnapshotStore<SessionListState>(
  { ids: [], byId: {}, current: undefined, phase: 'ready', subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined, selectionSeq: 0 },
)
const emptyWorkspaces = createSnapshotStore<WorkspaceListState>({
  items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  baselinesReady: true, recentWorkspaceId: undefined,
})

/** Render the sheet over real store instances and selector hooks bound to writable catalog sources. */
function bench(open = false) {
  const store = createShortcutsStore().create()
  if (open) store.actions.open()
  const catalogSource: SnapshotStore<readonly ShortcutCatalogEntry[]> = createSnapshotStore(catalog)
  const fixedSource: SnapshotStore<readonly ShortcutFixedEntry[]> = createSnapshotStore(fixed)
  const dictionary: Record<string, string> = { ...zh }
  const t = (key: string, params?: Record<string, unknown>) => Object.entries(params ?? {})
    .reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), dictionary[key] ?? en[key as keyof typeof en] ?? key)
  const view = render(<ShortcutSheet t={t} useStore={bindSnapshotSelector(store)} actions={store.actions}
    useCatalog={bindSnapshotSelector(catalogSource)} useFixedCatalog={bindSnapshotSelector(fixedSource)}
    platform="linux" runtime="desktop" rightMode="details" rightOpen={false} rightDrawer={false}
    useSessions={bindSnapshotSelector(emptySessions)} useWorkspaces={bindSnapshotSelector(emptyWorkspaces)}
    useContextMenu={() => ({ getTriggerProps: () => ({}) })} />)
  return { store, catalogSource, fixedSource, view }
}

it('renders nothing while closed and one section per group with the device line once open', () => {
  const { store, view } = bench()
  expect(view.queryByRole('dialog')).toBeNull()
  act(() => { store.actions.open() })
  const dialog = view.getByRole('dialog', { name: '快捷键' })
  expect(dialog.textContent).toContain('Linux · 桌面端')
  expect(view.getAllByRole('heading', { level: 3 }).map(heading => heading.textContent)).toEqual(['会话与工作区', '设置与帮助', '已有操作'])
  expect(view.getAllByRole('listitem').map(row => row.textContent)).toEqual([
    '新建会话Alt+Shift+N', '打开快捷键速查Ctrl+/', '仅 macOS未绑定', '发送Enter',
  ])
  expect(document.activeElement).toBe(view.getByRole('searchbox'))
})

it('filters by action name and by key, and clears the query when closed', () => {
  const { store, view } = bench(true)
  const search = view.getByRole('searchbox')
  fireEvent.change(search, { target: { value: '新建' } })
  expect(view.getAllByRole('listitem').map(row => row.textContent)).toEqual(['新建会话Alt+Shift+N'])
  fireEvent.change(search, { target: { value: 'ctrl+/' } })
  expect(view.getAllByRole('listitem').map(row => row.textContent)).toEqual(['打开快捷键速查Ctrl+/'])
  fireEvent.change(search, { target: { value: 'F13' } })
  expect(view.queryAllByRole('listitem')).toEqual([])
  expect(view.getByRole('status').textContent).toBe('没有匹配的操作')
  expect(store.getSnapshot().query).toBe('F13')
  fireEvent.click(view.getByRole('button', { name: '关闭' }))
  expect(view.queryByRole('dialog')).toBeNull()
  expect(store.getSnapshot()).toMatchObject({ open: false, query: '' })
  act(() => { store.actions.open(); store.actions.search('send') })
  expect(view.getAllByRole('listitem').map(row => row.textContent)).toEqual(['发送Enter'])
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(view.queryByRole('dialog')).toBeNull()
  expect(store.getSnapshot()).toMatchObject({ open: false, query: '' })
})

it('follows catalog changes while open', () => {
  const { catalogSource, view } = bench(true)
  act(() => { catalogSource.set([...catalog.slice(1)]) })
  expect(view.getAllByRole('listitem').map(row => row.textContent)).toEqual(['打开快捷键速查Ctrl+/', '仅 macOS未绑定', '发送Enter'])
  act(() => { catalogSource.set([]) })
  expect(view.getAllByRole('heading', { level: 3 }).map(heading => heading.textContent)).toEqual(['已有操作'])
  expect(view.getAllByRole('listitem').map(row => row.textContent)).toEqual(['发送Enter'])
})
