import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { WorkspaceBrowserInjected, WorkspacePickerInjected } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { MenuContribution } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { WorkspaceBrowser } from '../src/client/WorkspaceBrowser.tsx'
import { SearchRefused } from '../src/client/tree.ts'
import { WorkspacePicker } from '../src/client/WorkspacePicker.tsx'
import { WorkspaceWorkbench } from '../src/client/WorkspaceWorkbench.tsx'
import { WorkspaceWorkbenchButton } from '../src/client/WorkspaceWorkbenchButton.tsx'
import type { WorkspaceWorkbenchButtonInjected, WorkspaceWorkbenchInjected } from '../src/client/contract/slots.ts'

/** Every context-menu target family the plugin contributes to. */
type MenuTarget = 'file' | 'directory' | 'workbenchTab'

// The service reads its initial locale from the browser; these specs assert
// the shipped Chinese copy, so they state the browser they assume.
usePinnedBrowserLanguages('zh-CN')

async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const create = vi.fn(async (input: { name: string } | { path: string }) => ({
    workspaceId: 'ws-new' as never,
    path: 'name' in input ? `/projects/${input.name}` : input.path,
    title: 'new', sessionIds: [], createdAt: '0', updatedAt: '0',
  }))
  const startSession = vi.fn()
  const rename = vi.fn(async () => ({}))
  const insertSessionBefore = vi.fn(async () => ({}))
  const open = vi.fn()
  const clear = vi.fn()
  const search = vi.fn(async () => ({
    ok: true as const,
    value: { items: [{ sessionId: 'session' as never, snippet: 'match' }], hasMore: false },
  }))
  const renameSession = vi.fn(async (title: string) => ({ ok: true, value: { title, seq: 1 } }))
  const binding = vi.fn(() => ({ session: { rename: renameSession } }))
  const fork = vi.fn(async () => 'forked' as never)
  const openWorkbench = vi.fn()
  const closeWorkbench = vi.fn()
  const listFiles = vi.fn(async () => ({ path: '', entries: [], truncated: false }))
  const searchFiles = vi.fn(async () => ({ entries: [], truncated: false }))
  const readFile = vi.fn(async (_workspaceId: unknown, path: string, _opts?: unknown) => ({ path, content: '', bytes: 0, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const }))
  const readBinaryFile = vi.fn(async (_workspaceId, path: string) => ({ path, dataBase64: '', mediaType: 'image/png', bytes: 0 }))
  const gitStatus = vi.fn(async () => ({ branch: null, upstream: null, ahead: null, behind: null, entries: [], truncated: false }))
  const gitCommits = vi.fn(async () => ({ commits: [], truncated: false }))
  const gitDiff = vi.fn(async () => ({ diff: '', truncated: false }))
  const gitCommitFiles = vi.fn(async () => ({ files: [], truncated: false }))
  const gitCommitDiff = vi.fn(async () => ({ diff: '', truncated: false }))
  const createFile = vi.fn(async () => ({ ok: true as const, value: { created: true as const } }))
  const createDirectory = vi.fn(async () => ({ ok: true as const, value: { created: true as const } }))
  const renameFile = vi.fn(async () => ({ ok: true as const, value: { renamed: true as const } }))
  const workspaceItems = [{ workspaceId: 'ws-a', path: '/projects/a', sessionIds: ['s-a', 's-e'] }]
  ctx.provide('workspaces', {
    create, startSession, rename, insertSessionBefore,
    listFiles, searchFiles, readFile, readBinaryFile, gitStatus, gitCommits, gitDiff, gitCommitFiles, gitCommitDiff,
    list: { getSnapshot: () => ({ items: workspaceItems }) },
    openPath: vi.fn(async () => {}),
  } as never)
  ctx.provide('remote.workspaceFileWrite', { open: vi.fn(), stat: vi.fn(), save: vi.fn(), createFile, createDirectory, rename: renameFile } as never)
  // The session list the document opener places a Session by: summaries by
  // id and the current selection.
  const sessions: Record<string, { id: string; cwd?: string }> = { 's-a': { id: 's-a', cwd: '/projects/a' } }
  let current = 's-a'
  ctx.provide('sessions', {
    open, clear, search, searchResultLimit: 20, binding, fork,
    list: { getSnapshot: () => ({ current, byId: sessions }) },
  } as never)
  ctx.provide('layout', { openWorkbench, closeWorkbench } as never)
  ctx.provide('conversation', { sentUserText: { mask: { getSnapshot: () => (text: string) => text } } } as never)
  const targetListeners = new Set<() => void>()
  let target: { kind: 'host' } | { kind: 'remote'; id: string } = { kind: 'host' }
  ctx.provide('connection', { target: { getSnapshot: () => target, subscribe: (listener: () => void) => {
    targetListeners.add(listener); return () => { targetListeners.delete(listener) }
  } } } as never)
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  return {
    ctx, slots: ctx.get('slots') as SlotRegistry, locale, create, startSession, rename,
    insertSessionBefore, open, clear, search, renameSession, binding, fork,
    openWorkbench, closeWorkbench, listFiles, searchFiles, readFile, readBinaryFile, gitStatus, gitCommits, gitDiff,
    gitCommitFiles, gitCommitDiff, createFile, createDirectory, renameFile,
    sessions, setCurrent(id: string) { current = id },
    switchTarget() { target = { kind: 'remote', id: 'remote' }; for (const listener of targetListeners) listener() },
  }
}

/** Provide a recording context-menu capability: every registration is kept with its disposer. */
function provideContextMenus(ctx: Context): { contributions: MenuContribution<MenuTarget>[]; notify: ReturnType<typeof vi.fn> } {
  const contributions: MenuContribution<MenuTarget>[] = []
  const notify = vi.fn()
  ctx.provide('contextMenus', {
    register: (contribution: MenuContribution<MenuTarget>) => { contributions.push(contribution); return () => {} },
    notify,
  } as never)
  return { contributions, notify }
}

type HoleName =
  | 'sidebar.workspaces'
  | 'conversation.hero.workspace'
  | 'conversation.session.header.utilities'
  | 'conversation.input.dock'
  | 'workbench'
  | 'center.view'

/** Declare any subset of the holes with a single root registration ('root' is a single slot). */
function declare(slots: SlotRegistry, ...names: HoleName[]): () => void {
  const lists = new Set(['conversation.session.header.utilities', 'conversation.input.dock', 'center.view'])
  const children = Object.fromEntries(names.map(name => [name, {
    kind: lists.has(name) ? 'list' : 'single',
    scope: name === 'conversation.session.header.utilities' || name === 'conversation.input.dock' ? 'session' : 'root',
  }]))
  return slots.register({ name: 'root', children } as never, () => null)
}

describe('ui-workspace apply', () => {
  it('declares the services it drives', () => {
    expect(inject).toEqual(['slots', 'sessions', 'workspaces', 'locale', 'layout', 'connection', 'conversation', 'remote.workspaceFileWrite'])
  })

  it('remounts machine surfaces and gives colliding workspace stores separate identities', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'workbench')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const browser = b.slots.entries('sidebar.workspaces')[0]!
    const workbench = b.slots.entries('workbench')[0]!
    b.switchTarget()
    await Promise.resolve()
    expect(b.slots.entries('sidebar.workspaces')[0]).not.toBe(browser)
    expect(b.slots.entries('workbench')[0]!.store).not.toBe(workbench.store)
    expect(b.slots.spec('sidebar.workspaces.machine')).toEqual({ kind: 'single', scope: 'root' })
    await b.ctx.fiber.dispose()
  })

  it('rejects retained callbacks and prevents a late fork from selecting the new machine session', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'workbench')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const browser = (b.slots.entries('sidebar.workspaces')[0]!.inject as () => WorkspaceBrowserInjected)()
    const workbench = (b.slots.entries('workbench')[0]!.inject as () => WorkspaceWorkbenchInjected)()
    const fork = Promise.withResolvers<never>()
    b.fork.mockImplementationOnce(() => fork.promise)
    browser.forkSession('same' as never)
    b.switchTarget()
    fork.resolve('same' as never)
    await fork.promise
    await Promise.resolve()
    expect(b.open).not.toHaveBeenCalled()
    expect(() => { browser.open('same' as never) }).toThrow('retired machine')
    expect(() => browser.createWorkspace({ path: '/old' })).toThrow('retired machine')
    expect(() => workbench.readFile('same' as never, '/old')).toThrow('retired machine')
    expect(b.create).not.toHaveBeenCalled()
    expect(b.readFile).not.toHaveBeenCalled()
    await b.ctx.fiber.dispose()
  })

  it('registers browser and pickers for declarations arriving before or after apply', async () => {
    const before = await bench()
    declare(before.slots, 'sidebar.workspaces')
    await before.ctx.plugin({ inject: [...inject], apply }).await()
    expect(before.slots.entries('sidebar.workspaces')[0]!.component).toBe(WorkspaceBrowser)
    // Copy rides the standard locale seat: the entry declares the namespace
    // and apply registered both dictionaries.
    expect(before.slots.entries('sidebar.workspaces')[0]!.locale).toBe('workspace')
    expect(before.locale.bind('workspace')('session.new')).toBe('新会话')

    const after = await bench()
    await after.ctx.plugin({ inject: [...inject], apply }).await()
    declare(after.slots, 'conversation.hero.workspace')
    await Promise.resolve()
    expect(after.slots.entries('conversation.hero.workspace')[0]!.component).toBe(WorkspacePicker)
  })

  it('routes browser actions and picker creation to the services', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'conversation.hero.workspace')
    await b.ctx.plugin({ inject: [...inject], apply }).await()

    const browser = (b.slots.entries('sidebar.workspaces')[0]!.inject as () => WorkspaceBrowserInjected)()
    // Both arms delegate to the runtime's shared New Session action.
    browser.startSession('ws' as never)
    expect(b.startSession).toHaveBeenCalledWith('ws')
    browser.startSession()
    expect(b.startSession).toHaveBeenLastCalledWith(undefined)
    browser.open('session' as never)
    expect(b.open).toHaveBeenCalledWith('session')
    const signal = new AbortController().signal
    await expect(browser.searchSessions('match', signal, 'all', 'c1')).resolves.toEqual({
      items: [{ sessionId: 'session', snippet: 'match' }],
      hasMore: false,
    })
    expect(b.search).toHaveBeenCalledWith('match', signal, 'all', 'c1')
    expect(browser.searchResultLimit).toBe(20)
    await browser.renameSession('session' as never, 'renamed session')
    expect(b.binding).toHaveBeenCalledWith('session')
    expect(b.renameSession).toHaveBeenCalledWith('renamed session')
    browser.forkSession('session' as never)
    await vi.waitFor(() => {
      expect(b.open).toHaveBeenCalledWith('forked')
    })
    expect(b.fork).toHaveBeenCalledWith({ sessionId: 'session', increaseTitle: true })
    await browser.renameWorkspace('ws' as never, 'renamed')
    expect(b.rename).toHaveBeenCalledWith('ws', 'renamed')
    await browser.insertSessionBefore('ws' as never, 's1' as never, 's2' as never)
    expect(b.insertSessionBefore).toHaveBeenCalledWith('ws', 's1', 's2')
    await browser.createWorkspace({ path: '/tmp/browser-project' })
    expect(b.create).toHaveBeenCalledWith({ path: '/tmp/browser-project' })

    const picker = (b.slots.entries('conversation.hero.workspace')[0]!.inject as () => WorkspacePickerInjected)()
    await picker.createWorkspace({ path: '/tmp/project' })
    expect(b.create).toHaveBeenCalledWith({ path: '/tmp/project' })
  })

  it('registers one top-level workbench and routes its authenticated read callbacks', async () => {
    const b = await bench()
    declare(b.slots, 'workbench', 'conversation.session.header.utilities')
    await b.ctx.plugin({ inject: [...inject], apply }).await()

    expect(b.slots.entries('workbench')[0]!.component).toBe(WorkspaceWorkbench)
    // The document preview is the workbench's own pane: no overlay companion
    // and no center view.
    expect(b.slots.entries('shell.overlay')).toHaveLength(0)
    expect(b.slots.entries('center.view')).toHaveLength(0)
    const injected = (b.slots.entries('workbench')[0]!.inject as () => WorkspaceWorkbenchInjected)()
    const signal = new AbortController().signal
    await injected.listFiles('ws' as never, 'src', signal)
    await injected.searchFiles('ws' as never, 'needle', { include: ['*.ts'], exclude: ['dist/'] }, signal)
    await injected.readFile('ws' as never, 'README.md', undefined, signal)
    await injected.readBinaryFile('ws' as never, 'pixel.png', signal)
    await injected.gitStatus('ws' as never, signal)
    await injected.gitCommits('ws' as never, 10, signal)
    await injected.gitDiff('ws' as never, 'README.md', true, signal)
    await injected.gitCommitFiles('ws' as never, 'aaaa', signal)
    await injected.gitCommitDiff('ws' as never, 'aaaa', 'README.md', signal)
    await injected.createFile('ws' as never, 'notes/todo.md', signal)
    await injected.createDirectory('ws' as never, 'notes', signal)
    await injected.renameEntry('ws' as never, 'notes/todo.md', 'notes/done.md', signal)
    await injected.openPath('/projects/a/README.md')
    injected.closeWorkbench()

    expect(b.listFiles).toHaveBeenCalledWith('ws', 'src', signal)
    expect(b.searchFiles).toHaveBeenCalledWith('ws', 'needle', { include: ['*.ts'], exclude: ['dist/'] }, signal)
    expect(b.readFile).toHaveBeenCalledWith('ws', 'README.md', undefined, signal)
    expect(b.readBinaryFile).toHaveBeenCalledWith('ws', 'pixel.png', signal)
    expect(b.gitStatus).toHaveBeenCalledWith('ws', signal)
    expect(b.gitCommits).toHaveBeenCalledWith('ws', 10, signal)
    expect(b.gitDiff).toHaveBeenCalledWith('ws', 'README.md', true, signal)
    expect(b.gitCommitFiles).toHaveBeenCalledWith('ws', 'aaaa', signal)
    expect(b.gitCommitDiff).toHaveBeenCalledWith('ws', 'aaaa', 'README.md', signal)
    expect(b.createFile).toHaveBeenCalledWith('ws', 'notes/todo.md', signal)
    expect(b.createDirectory).toHaveBeenCalledWith('ws', 'notes', signal)
    expect(b.renameFile).toHaveBeenCalledWith('ws', 'notes/todo.md', 'notes/done.md', signal)
    expect(b.closeWorkbench).toHaveBeenCalledOnce()
    // The entry reports its column's open fact; it never opens the column itself.
    injected.setWorkbenchOpen(true)
    expect(b.openWorkbench).not.toHaveBeenCalled()
    await b.ctx.fiber.dispose()
  })

  it('declares the preview-document hole under the workbench and registers nothing in the center view', async () => {
    const b = await bench()
    declare(b.slots, 'workbench', 'center.view')
    await b.ctx.plugin({ inject: [...inject], apply }).await()

    // The open documents render inside the workbench's Files section: the
    // frame's center view stays empty even while it is declared.
    expect(b.slots.entries('center.view')).toHaveLength(0)
    expect(b.slots.spec('workbench.preview.document')).toEqual({ kind: 'single', scope: 'root' })
    const entry = b.slots.entries('workbench')[0]!
    expect(entry.children).toEqual({
      'workbench.section.tab': { kind: 'list', scope: 'root' },
      'workbench.section.panel': { kind: 'list', scope: 'root' },
      'workbench.preview.document': { kind: 'single', scope: 'root' },
    })

    const injected = (entry.inject as () => WorkspaceWorkbenchInjected)()
    // An editor occupant flips the hole's occupancy, and the source notifies.
    expect(injected.hooks.previewDocumentOccupied.getSnapshot()).toBe(false)
    const notified = vi.fn()
    const unsubscribe = injected.hooks.previewDocumentOccupied.subscribe(notified)
    const dispose = b.slots.register({ name: 'workbench.preview.document' } as never, () => null)
    expect(injected.hooks.previewDocumentOccupied.getSnapshot()).toBe(true)
    await Promise.resolve()
    expect(notified).toHaveBeenCalled()
    dispose()
    expect(injected.hooks.previewDocumentOccupied.getSnapshot()).toBe(false)
    unsubscribe()
    await b.ctx.fiber.dispose()
  })

  it('gives the Session-header button the column\'s open verb and the open fact the workbench reports', async () => {
    const b = await bench()
    declare(b.slots, 'workbench', 'conversation.session.header.utilities')
    await b.ctx.plugin({ inject: [...inject], apply }).await()

    const entry = b.slots.entries('conversation.session.header.utilities')[0]!
    expect(entry.component).toBe(WorkspaceWorkbenchButton)
    const injected = (entry.inject as () => WorkspaceWorkbenchButtonInjected)()
    // Pressing the button opens the column without starting an inspection
    // request, and reads as pressed exactly while the column shows.
    expect(injected.hooks.workbenchOpen.getSnapshot()).toBe(false)
    injected.openWorkbench()
    expect(b.openWorkbench).toHaveBeenCalledOnce()
    expect(b.readFile).not.toHaveBeenCalled()
    const notified = vi.fn()
    const unsubscribe = injected.hooks.workbenchOpen.subscribe(notified)
    const workbench = (b.slots.entries('workbench')[0]!.inject as () => WorkspaceWorkbenchInjected)()
    workbench.setWorkbenchOpen(true)
    expect(injected.hooks.workbenchOpen.getSnapshot()).toBe(true)
    await Promise.resolve()
    expect(notified).toHaveBeenCalled()
    workbench.setWorkbenchOpen(false)
    expect(injected.hooks.workbenchOpen.getSnapshot()).toBe(false)
    unsubscribe()
    await b.ctx.fiber.dispose()
  })

  it('contributes rename and copy-path actions to the file and the directory menus when the menu capability is present', async () => {
    const b = await bench()
    const menus = provideContextMenus(b.ctx)
    const written: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: vi.fn(async (text: string) => { written.push(text) }) },
    })
    declare(b.slots, 'workbench')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    await vi.waitFor(() => { expect(menus.contributions).toHaveLength(3) })
    const [file, directory] = menus.contributions as [MenuContribution<'file'>, MenuContribution<'directory'>]
    expect(file).toMatchObject({ id: 'workspace.file', target: 'file', order: 100 })
    expect(directory).toMatchObject({ id: 'workspace.directory', target: 'directory', order: 100 })

    const actions = await file.resolve({ sessionId: 's-a' as never, path: 'src/README.md' }, new AbortController().signal)
    expect(actions.map(action => [action.id, action.label])).toEqual([
      ['rename', '重命名'],
      ['copyRelativePath', '复制相对路径'],
      ['copyPath', '复制路径'],
    ])
    const injected = (b.slots.entries('workbench')[0]!.inject as () => WorkspaceWorkbenchInjected)()
    expect(injected.hooks.renameRequest.getSnapshot()).toBeNull()
    await actions[0]!.run?.()
    expect(injected.hooks.renameRequest.getSnapshot()).toEqual({ path: 'src/README.md', kind: 'file' })
    injected.clearRenameRequest()
    expect(injected.hooks.renameRequest.getSnapshot()).toBeNull()

    await actions[1]!.run?.()
    await actions[2]!.run?.()
    // The relative path is the tree path; the absolute one resolves through
    // the Workspace that accounts for the Session.
    expect(written).toEqual(['src/README.md', '/projects/a/src/README.md'])
    expect(menus.notify).toHaveBeenCalledWith('已复制到剪贴板', true)

    // The directory menu carries the same three actions over a directory
    // target: the rename request names the kind, and the copied paths end
    // in the directory.
    const folderActions = await directory.resolve({ sessionId: 's-a' as never, path: 'src/docs' }, new AbortController().signal)
    expect(folderActions.map(action => [action.id, action.label])).toEqual([
      ['rename', '重命名'],
      ['copyRelativePath', '复制相对路径'],
      ['copyPath', '复制路径'],
    ])
    await folderActions[0]!.run?.()
    expect(injected.hooks.renameRequest.getSnapshot()).toEqual({ path: 'src/docs', kind: 'directory' })
    injected.clearRenameRequest()
    // Repository metadata offers the path actions but no rename.
    const metadata = await directory.resolve({ sessionId: 's-a' as never, path: '.git/refs' }, new AbortController().signal)
    expect(metadata.map(action => action.id)).toEqual(['copyRelativePath', 'copyPath'])
    await folderActions[1]!.run?.()
    await folderActions[2]!.run?.()
    expect(written).toEqual(['src/README.md', '/projects/a/src/README.md', 'src/docs', '/projects/a/src/docs'])
    // A file outside the Workspace is addressed by its absolute path: it
    // offers no rename (writes stay inside the Workspace) and has no
    // relative spelling; its path copies as written.
    const outside = await file.resolve({ sessionId: 's-a' as never, path: '/tmp/elsewhere/README.md' }, new AbortController().signal)
    expect(outside.map(action => action.id)).toEqual(['copyPath'])
    await outside[0]!.run?.()
    expect(written.at(-1)).toBe('/tmp/elsewhere/README.md')
    await b.ctx.fiber.dispose()
  })

  it('contributes keep-open and close actions to the document-tab menu above the file\'s own actions', async () => {
    const b = await bench()
    const menus = provideContextMenus(b.ctx)
    const written: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: vi.fn(async (text: string) => { written.push(text) }) },
    })
    declare(b.slots, 'workbench')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    await vi.waitFor(() => { expect(menus.contributions).toHaveLength(3) })
    const tab = menus.contributions[2] as MenuContribution<'workbenchTab'>
    expect(tab).toMatchObject({ id: 'workspace.workbenchTab', target: 'workbenchTab', order: 100 })

    // A preview tab can be kept open; the three close verbs follow; then the
    // file's own actions, the rename behind a separator.
    const preview = await tab.resolve(
      { sessionId: 's-a' as never, tabId: 'file:src/README.md', path: 'src/README.md', preview: true },
      new AbortController().signal,
    )
    expect(preview.map(action => [action.id, action.label, action.separatorBefore === true])).toEqual([
      ['pin', '保持打开状态', false],
      ['close', '关闭', false],
      ['closeOthers', '关闭其他', false],
      ['closeToTheRight', '关闭右侧', false],
      ['rename', '重命名', true],
      ['copyRelativePath', '复制相对路径', false],
      ['copyPath', '复制路径', false],
    ])
    // A kept-open tab already is: it offers no pin action.
    const kept = await tab.resolve(
      { sessionId: 's-a' as never, tabId: 'file:src/README.md', path: 'src/README.md', preview: false },
      new AbortController().signal,
    )
    expect(kept.map(action => action.id)).toEqual(['close', 'closeOthers', 'closeToTheRight', 'rename', 'copyRelativePath', 'copyPath'])

    const injected = (b.slots.entries('workbench')[0]!.inject as () => WorkspaceWorkbenchInjected)()
    const request = injected.hooks.tabActionRequest
    expect(request.getSnapshot()).toBeNull()
    // Each keep-open and close verb hands the workbench one tab-action request.
    for (const [index, action] of (['pin', 'close', 'closeOthers', 'closeToTheRight'] as const).entries()) {
      await preview[index]!.run?.()
      expect(request.getSnapshot()).toEqual({ tabId: 'file:src/README.md', action })
    }
    injected.clearTabActionRequest()
    expect(request.getSnapshot()).toBeNull()
    // The tab's rename and copy actions address its file exactly as the file menu does.
    await preview[4]!.run?.()
    expect(injected.hooks.renameRequest.getSnapshot()).toEqual({ path: 'src/README.md', kind: 'file' })
    await preview[5]!.run?.()
    await preview[6]!.run?.()
    expect(written).toEqual(['src/README.md', '/projects/a/src/README.md'])
    expect(menus.notify).toHaveBeenCalledWith('已复制到剪贴板', true)

    // A tab of a file outside the Workspace keeps the tab verbs and only the
    // absolute-path copy; repository metadata offers no rename either.
    const outside = await tab.resolve(
      { sessionId: 's-a' as never, tabId: 'file:/tmp/elsewhere/README.md', path: '/tmp/elsewhere/README.md', preview: true },
      new AbortController().signal,
    )
    expect(outside.map(action => action.id)).toEqual(['pin', 'close', 'closeOthers', 'closeToTheRight', 'copyPath'])
    const metadata = await tab.resolve(
      { sessionId: 's-a' as never, tabId: 'file:.git/config', path: '.git/config', preview: true },
      new AbortController().signal,
    )
    expect(metadata.map(action => action.id)).toEqual(['pin', 'close', 'closeOthers', 'closeToTheRight', 'copyRelativePath', 'copyPath'])
    await b.ctx.fiber.dispose()
  })

  it('keeps the tree without a file menu when no menu capability is composed', async () => {
    const b = await bench()
    declare(b.slots, 'workbench')
    const fiber = b.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    expect(b.slots.entries('workbench')).toHaveLength(1)
    expect((b.slots.entries('workbench')[0]!.inject as () => WorkspaceWorkbenchInjected)().hooks.renameRequest.getSnapshot()).toBeNull()
  })

  it('surfaces a refused clipboard write as the copy action failure without a success notice', async () => {
    const b = await bench()
    const menus = provideContextMenus(b.ctx)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: vi.fn(async () => { throw new Error('denied') }) },
    })
    // The execCommand fallback needs a document; this spec runs in node, so a
    // refusing one stands in for it.
    vi.stubGlobal('document', {
      execCommand: () => false, activeElement: null,
      createElement: () => ({ setAttribute() {}, style: {}, select() {}, remove() {} }), body: { appendChild() {} },
    })
    vi.stubGlobal('HTMLElement', Function)
    declare(b.slots, 'workbench')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    await vi.waitFor(() => { expect(menus.contributions).toHaveLength(3) })
    const actions = await menus.contributions[0]!.resolve({ sessionId: 's-a' as never, path: 'README.md' }, new AbortController().signal)
    await expect(actions[1]!.run?.()).rejects.toThrow('clipboard')
    expect(menus.notify).not.toHaveBeenCalledWith(expect.anything(), true)
    await b.ctx.fiber.dispose()
  })

  it('keeps the session-header utility without placing another button in the input dock', async () => {
    const b = await bench()
    declare(b.slots, 'conversation.session.header.utilities', 'conversation.input.dock')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    expect(b.slots.entries('conversation.session.header.utilities')).toHaveLength(1)
    expect(b.slots.entries('conversation.input.dock')).toHaveLength(0)
  })

  it('declares the two directory-flow holes and reports their occupancy per surface', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'conversation.hero.workspace')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    // Registration declared the child holes (declaration = render authorization).
    expect(b.slots.spec('sidebar.workspaces.directoryFlow')).toMatchObject({ kind: 'single' })
    expect(b.slots.spec('conversation.hero.workspace.directoryFlow')).toMatchObject({ kind: 'single' })

    const browser = (b.slots.entries('sidebar.workspaces')[0]!.inject as () => WorkspaceBrowserInjected)()
    const picker = (b.slots.entries('conversation.hero.workspace')[0]!.inject as () => WorkspacePickerInjected)()
    expect(browser.hooks.directoryFlow.getSnapshot()).toBe(false)
    expect(picker.hooks.directoryFlow.getSnapshot()).toBe(false)
    // A flow occupant flips exactly its own surface, and the source notifies.
    const notified = vi.fn()
    const unsubscribe = browser.hooks.directoryFlow.subscribe(notified)
    const dispose = b.slots.register({ name: 'sidebar.workspaces.directoryFlow' } as never, () => null)
    expect(browser.hooks.directoryFlow.getSnapshot()).toBe(true)
    expect(picker.hooks.directoryFlow.getSnapshot()).toBe(false)
    await Promise.resolve()
    expect(notified).toHaveBeenCalled()
    dispose()
    expect(browser.hooks.directoryFlow.getSnapshot()).toBe(false)
    unsubscribe()
  })

  it('rejects the browser search callback on a runtime business error', async () => {
    const b = await bench()
    b.search.mockImplementationOnce(async () => ({
      ok: false,
      error: { code: 'internal', message: 'index unavailable', details: {} },
    }) as never)
    declare(b.slots, 'sidebar.workspaces')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const browser = (b.slots.entries('sidebar.workspaces')[0]!.inject as () => WorkspaceBrowserInjected)()
    await expect(browser.searchSessions('needle', new AbortController().signal, 'calls'))
      .rejects.toThrow('index unavailable')
  })

  it('marks a continuation the Host refused so the browser restarts instead of retrying', async () => {
    const b = await bench()
    b.search.mockImplementationOnce(async () => ({
      ok: false,
      error: {
        code: 'session-search-rejected',
        message: 'session-search cursor is stale because its relevant corpus changed',
        details: { reason: 'SESSION_QUERY_STALE_CURSOR' },
      },
    }) as never)
    declare(b.slots, 'sidebar.workspaces')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const browser = (b.slots.entries('sidebar.workspaces')[0]!.inject as () => WorkspaceBrowserInjected)()
    const refusal = await browser.searchSessions('needle', new AbortController().signal, 'messages', 'stale').catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(SearchRefused)
    expect(refusal).toHaveProperty('message', 'session-search cursor is stale because its relevant corpus changed')
  })

  it('opens a file of the current Session in the workbench through the chatDocumentOpener service', async () => {
    const b = await bench()
    declare(b.slots, 'workbench')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const opener = b.ctx.get('chatDocumentOpener')
    if (opener === undefined) throw new Error('chatDocumentOpener was not provided')
    const injected = (b.slots.entries('workbench')[0]!.inject as () => WorkspaceWorkbenchInjected)()
    expect(injected.hooks.documentRequest.getSnapshot()).toBeNull()
    const fallback = vi.fn()

    // The column is away (the frame keeps the entry mounted, inert, while
    // closed, and the entry last reported so): the workbench opens so the
    // request has a visible taker.
    expect(opener.open('s-a' as never, 'src/README.md', fallback)).toBe(true)
    expect(b.openWorkbench).toHaveBeenCalledOnce()
    expect(injected.hooks.documentRequest.getSnapshot()).toMatchObject({ workspaceId: 'ws-a', path: 'src/README.md' })
    injected.clearDocumentRequest()
    expect(injected.hooks.documentRequest.getSnapshot()).toBeNull()

    // A shown column needs no column change, as the entry's report says. A
    // relative path resolves against the Session cwd, wherever it sits under
    // the Workspace root, and a file inside that root is requested by its
    // relative path.
    injected.setWorkbenchOpen(true)
    b.sessions['s-a'] = { id: 's-a', cwd: '/projects/a/packages/core' }
    expect(opener.open('s-a' as never, '../../notes/guide.md', fallback)).toBe(true)
    expect(injected.hooks.documentRequest.getSnapshot()).toMatchObject({ workspaceId: 'ws-a', path: 'notes/guide.md' })
    expect(opener.open('s-a' as never, '/projects/a/README.md', fallback)).toBe(true)
    expect(injected.hooks.documentRequest.getSnapshot()?.path).toBe('README.md')
    expect(b.openWorkbench).toHaveBeenCalledOnce()

    // A Session the Workspace accounts for but that names no cwd resolves
    // against the Workspace root; one accounted by its cwd alone resolves too.
    b.sessions['s-e'] = { id: 's-e' }
    b.setCurrent('s-e')
    expect(opener.open('s-e' as never, 'README.md', fallback)).toBe(true)
    expect(injected.hooks.documentRequest.getSnapshot()?.path).toBe('README.md')
    b.sessions['s-d'] = { id: 's-d', cwd: '/projects/a' }
    b.setCurrent('s-d')
    expect(opener.open('s-d' as never, 'README.md', fallback)).toBe(true)

    // Declines: a Session that is not the current one, and one no Workspace
    // accounts for. The requester's opener is never the service's to run,
    // and a declined request never moves the column.
    expect(opener.open('s-a' as never, 'README.md', fallback)).toBe(false)
    b.sessions['s-x'] = { id: 's-x' }
    b.setCurrent('s-x')
    expect(opener.open('s-x' as never, 'README.md', fallback)).toBe(false)
    b.sessions['s-a'] = { id: 's-a', cwd: '/projects/a' }
    b.setCurrent('s-a')
    // A file outside the Workspace opens by its absolute path, wherever the
    // name climbed from; the root itself is no document.
    expect(opener.open('s-a' as never, '../other/README.md', fallback)).toBe(true)
    expect(injected.hooks.documentRequest.getSnapshot()).toMatchObject({ workspaceId: 'ws-a', path: '/projects/other/README.md' })
    expect(opener.open('s-a' as never, '/projects/ab/README.md', fallback)).toBe(true)
    expect(injected.hooks.documentRequest.getSnapshot()?.path).toBe('/projects/ab/README.md')
    expect(opener.open('s-a' as never, '/tmp/elsewhere/README.md', fallback)).toBe(true)
    expect(opener.open('s-a' as never, '.', fallback)).toBe(false)
    expect(injected.hooks.documentRequest.getSnapshot()?.path).toBe('/tmp/elsewhere/README.md')
    expect(fallback).not.toHaveBeenCalled()
    expect(b.openWorkbench).toHaveBeenCalledOnce()

    // The service outlives a machine switch: the request channel is the
    // plugin's, and the remounted entry reads the same source.
    b.switchTarget()
    await Promise.resolve()
    expect(b.ctx.get('chatDocumentOpener')).toBe(opener)
    // The retired entry's unmount reported the column away, so the next
    // request opens it again.
    injected.setWorkbenchOpen(false)
    expect(opener.open('s-a' as never, 'README.md', fallback)).toBe(true)
    expect(b.openWorkbench).toHaveBeenCalledTimes(2)
    await b.ctx.fiber.dispose()
    expect(b.ctx.get('chatDocumentOpener')).toBeUndefined()
  })

  it('unregisters every entry on teardown, leaving the center view empty throughout', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'conversation.hero.workspace', 'workbench', 'conversation.session.header.utilities', 'center.view')
    const fiber = b.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    expect(b.slots.entries('center.view')).toHaveLength(0)
    await fiber.dispose()
    expect(b.slots.entries('sidebar.workspaces')).toHaveLength(0)
    expect(b.slots.entries('conversation.hero.workspace')).toHaveLength(0)
    expect(b.slots.entries('workbench')).toHaveLength(0)
    expect(b.slots.entries('conversation.session.header.utilities')).toHaveLength(0)
    expect(b.slots.entries('center.view')).toHaveLength(0)
  })
})
