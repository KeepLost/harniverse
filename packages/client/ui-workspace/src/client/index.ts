/**
 * Workspace plugin, browser half. WorkspaceBrowser fills the sidebar's
 * `sidebar.workspaces` hole, WorkspacePicker fills
 * `conversation.hero.workspace`, WorkspaceWorkbench fills the shell's
 * root-scoped `workbench` hole (the right column: file navigation and the
 * open documents), and the workbench button fills the Session-header
 * utility hole. The tree's file and directory rows and the document tabs
 * address the context-menu plugin, whose `file`, `directory`, and
 * `workbenchTab` menus carry the rename, copy-path, keep-open, and close
 * actions. The entries read real Host Workspaces through standard runtime
 * hooks; browser and picker each declare a `single` directory-flow child
 * hole for the composed picker package (see the contract module doc).
 * Export discipline: packages/client/AGENTS.md.
 */
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { createSnapshotStore, resolveWorkspacePath } from '@deepseek-ai/dsh-client-runtime/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the context-menu service and root seat merges.
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { ContextMenuTargetMap, MenuAction } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { ChatDocumentOpener } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {
  WorkspaceBrowserInjected, WorkspacePickerInjected, WorkspaceWorkbenchButtonInjected, WorkspaceWorkbenchInjected, WorkbenchDocumentRequest,
  WorkbenchRenameRequest, WorkbenchTabActionRequest, WorkspaceBrowserRequest,
} from './contract/slots.ts'
import { createWorkspaceViewStore, createWorkspaceWorkbenchStore } from './stores.ts'
import { accountingWorkspace } from './workbench-account.ts'
import { documentPath } from './document-path.ts'
import { SearchRefused } from './tree.ts'
import { isAbsolutePath } from './workbench-tab.ts'
import { WorkspaceBrowser } from './WorkspaceBrowser.tsx'
import { WorkspacePicker } from './WorkspacePicker.tsx'
import { en, zh, type WorkspaceKey } from './locales.ts'
import { WorkspaceWorkbench } from './WorkspaceWorkbench.tsx'
import { WorkspaceWorkbenchButton } from './WorkspaceWorkbenchButton.tsx'
import { registerWorkspaceShortcuts } from './shortcuts.ts'

export type {
  DirectoryFlowOwnerProps, DirectoryFlowSlotName, DirectoryPickingHooks, DirectoryPickingInjected,
  PreviewDocumentOwnerProps, PreviewDocumentSlotName, WorkbenchDocumentRequest, WorkbenchRenameRequest, WorkbenchTabActionRequest,
  WorkspaceBrowserInjected, WorkspaceBrowserProps, WorkspaceBrowserRequest, WorkspacePickerInjected, WorkspacePickerProps,
} from './contract/slots.ts'
export type { WorkspaceKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The workspace browsing region and pick/create flow copy. */
    workspace: WorkspaceKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'workspace'

/**
 * The conversation service supplies the display mask for search snippets.
 * Slot declarations have independent lifetimes and use `slots.inject()`. The typed
 * workspaceFileWrite Remote namespace is mounted by the client api-remotes
 * assembly in every web composition; the create and rename verbs ride it
 * under `harniverse.operate`.
 */
export const inject = ['slots', 'sessions', 'workspaces', 'locale', 'layout', 'connection', 'conversation', 'remote.workspaceFileWrite']

/** A writable snapshot source: the rename request's channel to the tree. */
type RenameRequestSource = ReturnType<typeof createSnapshotStore<WorkbenchRenameRequest | null>>
/** A writable snapshot source: the document request's channel to the tree. */
type DocumentRequestSource = ReturnType<typeof createSnapshotStore<WorkbenchDocumentRequest | null>>
/** A writable snapshot source: the tab action's channel to the workbench. */
type TabActionRequestSource = ReturnType<typeof createSnapshotStore<WorkbenchTabActionRequest | null>>
/** A writable snapshot source: an application shortcut's gesture to the sidebar browser. */
type BrowserRequestSource = ReturnType<typeof createSnapshotStore<WorkspaceBrowserRequest | null>>

/** What the entry menus and the tab menu's file actions carry: the Session plus a workspace-relative path. */
type EntryTargetValue = Pick<ContextMenuTargetMap['file'], 'sessionId' | 'path'>

/**
 * Register the file, the directory, and the document-tab context menus.
 * The entry menus carry rename (handed to the tree through the
 * rename-request source), copy relative path, and copy the absolute path; the
 * tab menu carries keep-open and the three close verbs (handed to the
 * workbench through the tab-action source) above the file's rename and copy
 * actions. An entry outside the Workspace, addressed by its absolute path,
 * keeps only the copy: writes stay inside the Workspace and it has no
 * relative spelling. The menu capability is an optional edge — a composition
 * without the context-menu plugin keeps the tree and the tabs, minus the menus.
 * @param ctx - client root context.
 * @param renameRequest - the source the tree reads a rename request from.
 * @param tabActionRequest - the source the workbench reads a tab action from.
 */
function registerEntryMenus(
  ctx: ClientContext, renameRequest: Pick<RenameRequestSource, 'set'>, tabActionRequest: Pick<TabActionRequestSource, 'set'>,
): void {
  const t = ctx.locale.bind('workspace')
  ctx.inject(['contextMenus'], (child: ClientContext) => {
    const fileActions = (kind: 'file' | 'directory') => ({ sessionId, path }: EntryTargetValue): MenuAction[] => [
      // The Host refuses a rename that crosses the repository metadata
      // directory, so the action is not offered there.
      ...(isAbsolutePath(path) || path.split('/').includes('.git')
        ? []
        : [{ id: 'rename', label: t('workbench.rename'), run: () => { renameRequest.set({ path, kind }) } }]),
      ...(isAbsolutePath(path) ? [] : [{
        id: 'copyRelativePath',
        label: t('workbench.copyRelativePath'),
        failureLabel: t('workbench.copyPathFailed'),
        run: () => copyToClipboard(child, t('workbench.copiedPath'), path),
      }]),
      {
        id: 'copyPath',
        label: t('workbench.copyPath'),
        separatorBefore: true,
        failureLabel: t('workbench.copyPathFailed'),
        run: () => {
          const workspace = ctx.workspaces.list.getSnapshot().items.find(item => item.sessionIds.includes(sessionId))
          if (workspace === undefined) throw new Error(`no Workspace accounts the session ${JSON.stringify(String(sessionId))}`)
          return copyToClipboard(child, t('workbench.copiedPath'), resolveWorkspacePath(workspace.path, path))
        },
      },
    ]
    child.effect(() => child.contextMenus.register({
      id: 'workspace.file', target: 'file', order: 100, resolve: fileActions('file'),
    }), 'ui-workspace: file menu')
    child.effect(() => child.contextMenus.register({
      id: 'workspace.directory', target: 'directory', order: 100, resolve: fileActions('directory'),
    }), 'ui-workspace: directory menu')
    child.effect(() => child.contextMenus.register({
      id: 'workspace.workbenchTab', target: 'workbenchTab', order: 100,
      resolve: ({ sessionId, tabId, path, preview }): MenuAction[] => [
        // Only a preview tab can be kept open; a pinned tab already is.
        ...(preview
          ? [{ id: 'pin', label: t('workbench.tabKeepOpen'), run: () => { tabActionRequest.set({ tabId, action: 'pin' }) } }]
          : []),
        { id: 'close', label: t('workbench.tabCloseMenu'), run: () => { tabActionRequest.set({ tabId, action: 'close' }) } },
        { id: 'closeOthers', label: t('workbench.tabCloseOthers'), run: () => { tabActionRequest.set({ tabId, action: 'closeOthers' }) } },
        { id: 'closeToTheRight', label: t('workbench.tabCloseToTheRight'), run: () => { tabActionRequest.set({ tabId, action: 'closeToTheRight' }) } },
        ...fileActions('file')({ sessionId, path }).map(action => ({ ...action, separatorBefore: action.id === 'rename' })),
      ],
    }), 'ui-workspace: document tab menu')
  })
}

/**
 * Build the `chatDocumentOpener` service: it places a file the conversation
 * names on the tree's request channel — by its Workspace-relative path inside
 * the current Session's Workspace, by its absolute path anywhere else — and
 * the tree opens it exactly as a tree click would. The tree consumes the
 * request, so the service opens the workbench column while it is closed; it
 * declines — leaving the file to the requester — when no Workspace accounts
 * for the Session or the path names the Workspace root itself.
 * @param ctx - client root context.
 * @param documentRequest - the source the tree reads a document request from.
 * @returns the service, the open-fact report the workbench entry injects,
 * and the open fact the Session-header button reads.
 */
function documentOpener(ctx: ClientContext, documentRequest: DocumentRequestSource): {
  opener: ChatDocumentOpener
  /** The channel the tree reads a document request from. */
  request: DocumentRequestSource
  clearRequest: () => void
  /** The presence report the workbench entry injects; also publishes the header button's pressed fact. */
  setWorkbenchOpen: (open: boolean) => void
  /** The workbench column's open fact, for the header button. */
  workbenchOpen: SnapshotStore<boolean>
} {
  const workbenchOpen = createSnapshotStore(false)
  return {
    request: documentRequest,
    clearRequest: () => { documentRequest.set(null) },
    setWorkbenchOpen: (open) => { workbenchOpen.set(open) },
    workbenchOpen,
    opener: {
      open(sessionId, path, fallback) {
        const sessions = ctx.sessions.list.getSnapshot()
        if (sessions.current !== sessionId) return false
        const cwd = sessions.byId[sessionId]?.cwd
        const workspace = accountingWorkspace(ctx.workspaces.list.getSnapshot().items, sessionId, cwd)
        if (workspace === undefined) return false
        const relative = documentPath(workspace.path, cwd, path)
        if (relative === undefined) return false
        if (!workbenchOpen.getSnapshot()) ctx.layout.openWorkbench()
        documentRequest.set({ workspaceId: workspace.workspaceId, path: relative, fallback })
        return true
      },
    },
  }
}

/** Write one path to the clipboard and confirm it through the menu's notice; a refused write surfaces as the action's failure. */
async function copyToClipboard(ctx: ClientContext, copied: string, path: string): Promise<void> {
  if (!(await writeClipboard(path))) throw new Error('the host refused the clipboard write')
  ctx.contextMenus.notify(copied, true)
}

/**
 * Register the browser and picker once their slot declarations are on the
 * ledger. Inject factories return plain callbacks; data reads use the
 * framework's global hooks.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-workspace: dictionaries')
  const connection = ctx.get('connection') as ConnectionHandle
  // The entry menus' rename action names the entry here; the tree entry
  // reads the request and takes it with clearRenameRequest.
  const renameRequest = createSnapshotStore<WorkbenchRenameRequest | null>(null)
  // The tab menu's keep-open and close actions reach the workbench here.
  const tabActionRequest = createSnapshotStore<WorkbenchTabActionRequest | null>(null)
  registerEntryMenus(ctx, renameRequest, tabActionRequest)
  // The conversation's file links open documents here; the tree takes their
  // requests, and the service follows the plugin's lifetime.
  const documentRequest = createSnapshotStore<WorkbenchDocumentRequest | null>(null)
  const documents = documentOpener(ctx, documentRequest)
  ctx.provide('chatDocumentOpener', documents.opener)
  // Application shortcuts name a sidebar gesture here; the mounted browser
  // owns the dialogs and lists it opens and takes the request.
  const browserRequest = createSnapshotStore<WorkspaceBrowserRequest | null>(null)
  registerWorkspaceShortcuts(ctx, browserRequest)

  const mount = () => ctx.effect(() => machineSurfaces(ctx, connection, renameRequest, tabActionRequest, documents, browserRequest), 'ui-workspace: machine surfaces')
  let dispose = mount()
  ctx.effect(() => {
    const unsubscribe = connection.target.subscribe(() => {
      void dispose()
      dispose = mount()
    })
    return () => { unsubscribe(); void dispose() }
  }, 'ui-workspace: target subscription')
}

/** One machine's registrations own its local interaction state and callbacks. */
function* machineSurfaces(
  ctx: ClientContext,
  connection: ConnectionHandle,
  renameRequest: RenameRequestSource,
  tabActionRequest: TabActionRequestSource,
  documents: ReturnType<typeof documentOpener>,
  browserRequest: BrowserRequestSource,
): Generator<() => void, void, void> {
  const target = connection.target.getSnapshot()
  const machineKey = target.kind === 'host' ? 'host' : `remote:${target.id}`
  // Mounted once by the api-remotes assembly; the workbench create and
  // rename verbs ride it under `harniverse.operate`.
  const fileWriteRemote = ctx.get('remote.workspaceFileWrite') as ClientContext['remote']['workspaceFileWrite']
  const current = (): void => {
    if (connection.target.getSnapshot() !== target) throw new Error('workspace view belongs to a retired machine')
  }

  const searchSessions: WorkspaceBrowserInjected['searchSessions'] = async (query, signal, scope, cursor) => {
    current()
    const result = await ctx.sessions.search(query, signal, scope, cursor)
    current()
    if (result.ok) return result.value
    // A refused continuation cannot be retried: the browser restarts the search.
    if (result.error.code === 'session-search-rejected') throw new SearchRefused(result.error.message)
    throw new Error(result.error.message)
  }

  // Stable per-surface occupancy sources (the renderer's hook cache keys by
  // source identity): true while the surface's directory-flow hole is filled.
  const flowSource = (hole: 'sidebar.workspaces.directoryFlow' | 'conversation.hero.workspace.directoryFlow'): HostObservable<boolean> => ({
    getSnapshot: () => ctx.slots.entries(hole).length > 0,
    subscribe: listener => ctx.slots.subscribe(hole, listener),
  })
  const browserFlowSource = flowSource('sidebar.workspaces.directoryFlow')
  const pickerFlowSource = flowSource('conversation.hero.workspace.directoryFlow')
  const browserInjected = (): WorkspaceBrowserInjected => ({
    // Explicit group actions keep their target; unscoped New Session inherits
    // the current Session Workspace before the recent-Workspace fallback.
    startSession: (workspaceId) => { current(); void ctx.workspaces.startSession(workspaceId) },
    open: (sessionId) => { current(); ctx.sessions.open(sessionId) },
    searchSessions,
    searchResultLimit: ctx.sessions.searchResultLimit,
    renameSession: async (sessionId, title) => {
      current()
      // Row → session-face hop: rename is a per-session verb (ISession), not
      // a list-service verb; the binding resolves any listed session.
      const session = ctx.sessions.binding(sessionId)?.session
      if (session === undefined) throw new Error(`unknown session "${sessionId}"`)
      const result = await session.rename(title)
      if (!result.ok) throw new Error(result.error.message)
    },
    forkSession: (sessionId) => {
      current()
      ctx.sessions.fork({ sessionId, increaseTitle: true })
        .then((childId) => { current(); ctx.sessions.open(childId) })
        .catch(() => {
          // Fork or child-rename failure keeps the current selection.
        })
    },
    renameWorkspace: async (workspaceId, title) => { current(); await ctx.workspaces.rename(workspaceId, title) },
    deleteWorkspace: async (workspaceId) => { current(); await ctx.workspaces.delete(workspaceId) },
    insertWorkspaceBefore: async (workspaceId, beforeWorkspaceId) => {
      current()
      await ctx.workspaces.insertBefore(workspaceId, beforeWorkspaceId)
    },
    archiveSession: async (sessionId, options) => { current(); await ctx.workspaces.archiveSession(sessionId, options) },
    archiveAllSessions: async (workspaceId) => { current(); return ctx.workspaces.archiveAllSessions(workspaceId) },
    unarchiveSession: async (sessionId) => { current(); await ctx.workspaces.unarchiveSession(sessionId) },
    pinSession: async (sessionId) => { current(); await ctx.workspaces.pinSession(sessionId) },
    unpinSession: async (sessionId) => { current(); await ctx.workspaces.unpinSession(sessionId) },
    openArchive: (sessionId) => { current(); return ctx.sessions.openArchive(sessionId) },
    loadArchiveOlder: (sessionId) => { current(); return ctx.sessions.loadArchiveOlder(sessionId) },
    deleteSession: (sessionId) => { current(); return ctx.sessions.deleteSession(sessionId) },
    insertSessionBefore: async (workspaceId, sessionId, beforeSessionId) => {
      current()
      await ctx.workspaces.insertSessionBefore(workspaceId, sessionId, beforeSessionId)
    },
    createWorkspace: (input) => { current(); return ctx.workspaces.create(input) },
    clearBrowserRequest: () => { browserRequest.set(null) },
    hooks: { directoryFlow: browserFlowSource, textMask: ctx.conversation.sentUserText.mask, browserRequest },
  })
  const pickerInjected = (): WorkspacePickerInjected => ({
    createWorkspace: (input) => { current(); return ctx.workspaces.create(input) },
    hooks: { directoryFlow: pickerFlowSource },
  })
  // Occupancy of the preview-document hole (the renderSlot result for an
  // empty single slot is an empty fragment, not null, so the preview must
  // gate on occupancy before offering the seat to its document renderer).
  const documentSource: HostObservable<boolean> = {
    getSnapshot: () => ctx.slots.entries('workbench.preview.document').length > 0,
    subscribe: listener => ctx.slots.subscribe('workbench.preview.document', listener),
  }
  // Each registration declares its directory-flow child in the same call;
  // slot injection follows both the owner and declaration HMR lifetimes.
  yield ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register(
    {
      name: 'sidebar.workspaces',
      children: {
        'sidebar.workspaces.directoryFlow': { kind: 'single', scope: 'root' },
        'sidebar.workspaces.machine': { kind: 'single', scope: 'root' },
      },
      store: createWorkspaceViewStore(machineKey),
      inject: browserInjected,
      locale: NS,
    },
    WorkspaceBrowser,
  ))
  yield ctx.slots.inject('conversation.hero.workspace', () => ctx.slots.register(
    {
      name: 'conversation.hero.workspace',
      children: { 'conversation.hero.workspace.directoryFlow': { kind: 'single', scope: 'root' } },
      inject: pickerInjected,
      locale: NS,
    },
    WorkspacePicker,
  ))
  const workbenchStore = createWorkspaceWorkbenchStore()
  // The Host's native path-open capability rides the connection's
  // description source: true exactly while the connected generation reported
  // canOpenPath, absent before connect and while reconnecting.
  const canOpenPathSource: HostObservable<boolean> = {
    getSnapshot: () => connection.hostDescription.getSnapshot()?.canOpenPath === true,
    subscribe: listener => connection.hostDescription.subscribe(listener),
  }
  const openPath = (path: string): Promise<void> => {
    current()
    return ctx.workspaces.openPath(path)
  }
  // The runtime watch subscription arrives with the Host watch transport;
  // absent here, the workbench falls back to its manual refresh button.
  const boundWatchFiles = ctx.workspaces.watchFiles?.bind(ctx.workspaces)
  const watchFiles: WorkspaceWorkbenchInjected['watchFiles'] = boundWatchFiles === undefined
    ? undefined
    : (workspaceId, path, signal) => {
      current()
      return boundWatchFiles(workspaceId, path, signal)
    }
  const workbenchInjected = (): WorkspaceWorkbenchInjected => ({
    closeWorkbench: () => { ctx.layout.closeWorkbench() },
    listFiles: (workspaceId, path, signal) => { current(); return ctx.workspaces.listFiles(workspaceId, path, signal) },
    searchFiles: (workspaceId, query, filters, signal) => {
      current()
      return ctx.workspaces.searchFiles(workspaceId, query, filters, signal)
    },
    readFile: (workspaceId, path, opts, signal) => { current(); return ctx.workspaces.readFile(workspaceId, path, opts, signal) },
    readBinaryFile: (workspaceId, path, signal) => { current(); return ctx.workspaces.readBinaryFile(workspaceId, path, signal) },
    gitStatus: (workspaceId, signal) => { current(); return ctx.workspaces.gitStatus(workspaceId, signal) },
    gitCommits: (workspaceId, limit, signal) => { current(); return ctx.workspaces.gitCommits(workspaceId, limit, signal) },
    gitDiff: (workspaceId, path, staged, signal) => { current(); return ctx.workspaces.gitDiff(workspaceId, path, staged, signal) },
    gitCommitFiles: (workspaceId, hash, signal) => { current(); return ctx.workspaces.gitCommitFiles(workspaceId, hash, signal) },
    gitCommitDiff: (workspaceId, hash, path, signal) => { current(); return ctx.workspaces.gitCommitDiff(workspaceId, hash, path, signal) },
    createFile: (workspaceId, path, signal) => { current(); return fileWriteRemote.createFile(workspaceId, path, signal) },
    createDirectory: (workspaceId, path, signal) => { current(); return fileWriteRemote.createDirectory(workspaceId, path, signal) },
    renameEntry: (workspaceId, path, newPath, signal) => { current(); return fileWriteRemote.rename(workspaceId, path, newPath, signal) },
    openPath,
    clearRenameRequest: () => { renameRequest.set(null) },
    clearDocumentRequest: documents.clearRequest,
    clearTabActionRequest: () => { tabActionRequest.set(null) },
    setWorkbenchOpen: documents.setWorkbenchOpen,
    ...(watchFiles === undefined ? {} : { watchFiles }),
    hooks: {
      canOpenPath: canOpenPathSource,
      renameRequest,
      documentRequest: documents.request,
      tabActionRequest,
      previewDocumentOccupied: documentSource,
    },
  })
  yield ctx.slots.inject('workbench', () => ctx.slots.register(
    {
      name: 'workbench',
      store: workbenchStore,
      inject: workbenchInjected,
      locale: NS,
      // Contributed sections (browser, terminal, …): one tab beside the
      // shipped files/changes/search tabs, one body inside the tabpanel. The
      // preview-document hole carries the open documents' editable surface
      // (the optional editor plugin's occupant).
      children: {
        'workbench.section.tab': { kind: 'list', scope: 'root' },
        'workbench.section.panel': { kind: 'list', scope: 'root' },
        'workbench.preview.document': { kind: 'single', scope: 'root' },
      },
    },
    WorkspaceWorkbench,
  ))
  yield ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register(
    {
      name: 'conversation.session.header.utilities',
      id: 'workspace-workbench',
      order: 20,
      locale: NS,
      inject: (): WorkspaceWorkbenchButtonInjected => ({
        openWorkbench: () => { ctx.layout.openWorkbench() },
        hooks: { workbenchOpen: documents.workbenchOpen },
      }),
    },
    WorkspaceWorkbenchButton,
  ))
}
