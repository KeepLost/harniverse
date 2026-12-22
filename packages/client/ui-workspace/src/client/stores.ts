/**
 * The workspace browser's viewing store: the session-list grouping mode,
 * persisted across reloads. Module level exports the factory only (a
 * module-level handle would pin the store identity across plugin reloads);
 * register() receives the factory and the browser derives its PropsStore
 * share from the return type.
 */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-runtime/client'
import type {
  WorkspaceFileEntry, WorkspaceGitCommit, WorkspaceGitCommitFile, WorkspaceGitStatusEntry,
} from '@deepseek-ai/dsh-client-runtime/client'

/** Browser-local order account for the hierarchy-free flat Session list. */
export const FLAT_SESSION_ORDER_KEY = '__flat_session_order__'

/** Session-list grouping mode: workspace sections or one flat recency list. */
export type SessionGroupBy = 'workspace' | 'flat'
/** Session order: user-arranged only, or user-arranged plus activity promotion. */
export type SessionOrderBy = 'manual' | 'updated'

/** Workspace browser viewing state persisted across surface remounts and reloads. */
type WorkspaceViewState = {
  groupBy: SessionGroupBy
  orderBy: SessionOrderBy
  /** Explicit zero-or-five-session state keyed by Workspace group identity. */
  groupExpansion: Record<string, boolean>
  /** Shared editable order per Workspace group plus the browser-local flat-list account. */
  sessionOrderByAccount: Record<string, string[]>
  /** Last observed update timestamps per order account for one-time promotion events. */
  sessionUpdatedAtByAccount: Record<string, Record<string, number>>
}

/**
 * Annotation twin of the actions literal below (the export needs a declared
 * return type); drift fails assignability at the defineStore call.
 */
type WorkspaceViewActions = {
  setGroupBy: (draft: WorkspaceViewState, mode: SessionGroupBy) => void
  setOrderBy: (draft: WorkspaceViewState, mode: SessionOrderBy) => void
  setGroupExpanded: (draft: WorkspaceViewState, key: string, expanded: boolean) => void
  retainAccountKeys: (draft: WorkspaceViewState, workspaceKeys: readonly string[]) => void
  syncSessionOrderAccount: (
    draft: WorkspaceViewState,
    accountKey: string,
    order: string[],
    updatedAt: Record<string, number>,
  ) => void
  setSessionOrder: (draft: WorkspaceViewState, accountKey: string, order: string[]) => void
}

/**
 * Create the workspace browser viewing store handle.
 * @param machineKey - namespace isolating workspace ids across machines.
 * @returns the store handle (spec + type + identity + factory in one).
 */
export function createWorkspaceViewStore(machineKey = 'host'): EngineStoreHandle<WorkspaceViewState, WorkspaceViewActions> {
  return defineStore({
    init: (): WorkspaceViewState => ({
      groupBy: 'workspace',
      orderBy: 'updated',
      groupExpansion: {},
      sessionOrderByAccount: {},
      sessionUpdatedAtByAccount: {},
    }),
    persist: machineKey === 'host' ? 'dsh.workspace.view.v5' : `dsh.workspace.view.v5:${machineKey}`,
    actions: {
      setGroupBy: (d, mode: SessionGroupBy) => { d.groupBy = mode },
      setOrderBy: (d, mode: SessionOrderBy) => { d.orderBy = mode },
      setGroupExpanded: (d, key: string, expanded: boolean) => { d.groupExpansion[key] = expanded },
      retainAccountKeys: (d, workspaceKeys: readonly string[]) => {
        const retained = new Set(workspaceKeys)
        d.groupExpansion = Object.fromEntries(
          Object.entries(d.groupExpansion).filter(([key]) => retained.has(key)),
        )
        d.sessionOrderByAccount = Object.fromEntries(
          Object.entries(d.sessionOrderByAccount).filter(([key]) => retained.has(key)),
        )
        d.sessionUpdatedAtByAccount = Object.fromEntries(
          Object.entries(d.sessionUpdatedAtByAccount).filter(([key]) => retained.has(key)),
        )
      },
      syncSessionOrderAccount: (d, accountKey: string, order: string[], updatedAt: Record<string, number>) => {
        d.sessionOrderByAccount[accountKey] = order
        d.sessionUpdatedAtByAccount[accountKey] = updatedAt
      },
      setSessionOrder: (d, accountKey: string, order: string[]) => {
        d.sessionOrderByAccount[accountKey] = order
      },
    },
  })
}

/** Primary navigation section in the Workspace workbench. */
export type WorkbenchSection = 'files' | 'search' | 'changes'
/** Renderer selected for one read-only document tab. */
export type WorkbenchPreviewKind = 'markdown' | 'html' | 'code' | 'text' | 'csv' | 'tsv' | 'image' | 'pdf' | 'diff'
/** Git status side whose diff entries are visible. */
export type WorkbenchGitArea = 'worktree' | 'staged'
/** Which surface an editable document tab shows: its rendered preview or the composed editor. */
export type WorkbenchPreviewMode = 'preview' | 'edit'

/** One open file or Git diff, including its ephemeral request result. */
export interface WorkbenchTab {
  id: string
  path: string
  title: string
  kind: WorkbenchPreviewKind
  loading: boolean
  language?: string
  content?: string
  dataBase64?: string
  mediaType?: string
  bytes?: number
  truncated?: boolean
  error?: string
  /** Canonical encoding name the content was decoded with (text tabs). */
  encoding?: string
  /** Which decode candidate produced `encoding`. */
  encodingSource?: 'explicit' | 'sticky' | 'bom' | 'utf8' | 'host' | 'locale' | 'fallback'
  /** Whether the file's bytes began with the encoding's byte order mark. */
  bom?: boolean
  /** Dominant line-ending style of the decoded content. */
  eol?: 'LF' | 'CRLF'
  /**
   * Pinned tabs keep their place: a newly opened document never replaces
   * one. Absent means a preview tab, replaced in place by the next document
   * opened. The first edit, the tab menu's keep-open action, and a
   * double-click pin a tab.
   */
  pinned?: boolean
}

/** One lazily loaded directory level. */
export interface WorkbenchDirectory {
  entries: WorkspaceFileEntry[]
  truncated: boolean
  loading: boolean
  error?: string
}

/**
 * Current file-name query, its glob scoping, and its bounded result.
 *
 * Filters are kept as the raw comma-separated strings the operator typed so an
 * in-progress pattern is never lost on a re-render; splitting happens at the
 * request boundary.
 */
export interface WorkbenchSearch {
  query: string
  /** Comma-separated include globs, e.g. `*.py, src/**` — empty means every file. */
  include: string
  /** Comma-separated exclude globs; empty applies the Host's default skips. */
  exclude: string
  /** Whether the glob fields are revealed (a filter in force keeps them open). */
  filtersOpen: boolean
  entries: WorkspaceFileEntry[]
  truncated: boolean
  loading: boolean
  error?: string
}

/** Current read-only Git status and recent history. */
export interface WorkbenchGit {
  branch: string | null
  /** Upstream short name the branch tracks, when it tracks one. */
  upstream: string | null
  /** Commits the local branch is ahead of its upstream by; null without an upstream. */
  ahead: number | null
  /** Commits the local branch is behind its upstream by; null without an upstream. */
  behind: number | null
  entries: WorkspaceGitStatusEntry[]
  commits: WorkspaceGitCommit[]
  loading: boolean
  /** Whether the status entry list hit its display bound. */
  truncated: boolean
  /** Whether the loaded commit history window ends before the branch root. */
  historyTruncated: boolean
  error?: string
}

/** One commit's lazily loaded changed-file list. */
export interface WorkbenchCommitFiles {
  files: WorkspaceGitCommitFile[]
  truncated: boolean
  loading: boolean
  error?: string
}

/** Complete ephemeral viewing account for one Workspace id. */
export interface WorkspaceWorkbenchAccount {
  directories: Record<string, WorkbenchDirectory>
  expandedDirectories: Record<string, boolean>
  tabs: WorkbenchTab[]
  activeTabId: string | null
  /** Per-tab surface choice of the document; a tab without an entry shows its preview. */
  previewMode: Record<string, WorkbenchPreviewMode>
  /**
   * Tabs whose editor occupant holds unsaved edits. The tab row's close
   * confirmation and the stale-preview notice both read it, so they agree
   * while the editor is unmounted (Preview mode, another tab showing, the
   * document hidden).
   */
  documentDirty: Record<string, true>
  /**
   * Whether the Files section shows the workspace directory: beside the
   * open documents in a wide column, in place of them in a narrow one.
   */
  showTree: boolean
  search: WorkbenchSearch
  gitArea: WorkbenchGitArea
  git: WorkbenchGit | null
  /** Changed-file lists for expanded history commits, keyed by commit hash. */
  commitFiles: Record<string, WorkbenchCommitFiles>
  /** Which history commits stand expanded, keyed by commit hash. */
  expandedCommits: Record<string, boolean>
  /**
   * File-tree refresh mode: `'auto'` while watch frames drive relists;
   * `'manual'` after the change feed exhausted its stream retries — the
   * manual refresh button is the only relist trigger then.
   */
  fileWatch: 'auto' | 'manual'
  /**
   * Workspace activity watermark already reflected in the loaded directories
   * and Git data (null until first data lands). Session activity beyond this
   * mark revalidates the loaded surfaces; see WorkspaceWorkbench.
   */
  syncedActivity: number | null
}

/** Ephemeral read-only workbench state, explicitly isolated by Workspace id. */
export interface WorkspaceWorkbenchState {
  byWorkspace: Record<string, WorkspaceWorkbenchAccount>
}

type WorkspaceWorkbenchActions = {
  ensureWorkspace: (draft: WorkspaceWorkbenchState, workspaceId: string) => void
  retainWorkspaces: (draft: WorkspaceWorkbenchState, workspaceIds: readonly string[]) => void
  setDirectory: (draft: WorkspaceWorkbenchState, workspaceId: string, path: string, value: WorkbenchDirectory) => void
  setDirectoryExpanded: (draft: WorkspaceWorkbenchState, workspaceId: string, path: string, expanded: boolean) => void
  /** Collapse every directory, leaving only the workspace root expanded. */
  collapseAllDirectories: (draft: WorkspaceWorkbenchState, workspaceId: string) => void
  openTab: (draft: WorkspaceWorkbenchState, workspaceId: string, tab: WorkbenchTab) => void
  updateTab: (draft: WorkspaceWorkbenchState, workspaceId: string, tab: WorkbenchTab) => void
  selectTab: (draft: WorkspaceWorkbenchState, workspaceId: string, tabId: string) => void
  closeTab: (draft: WorkspaceWorkbenchState, workspaceId: string, tabId: string) => void
  /** Keep one tab in place: the next document opened no longer replaces it. */
  pinTab: (draft: WorkspaceWorkbenchState, workspaceId: string, tabId: string) => void
  /** Show or hide the workspace directory in the Files section. */
  setShowTree: (draft: WorkspaceWorkbenchState, workspaceId: string, show: boolean) => void
  /** Carry the open tab of a renamed file over to its new path and title. */
  renameFileTab: (draft: WorkspaceWorkbenchState, workspaceId: string, oldPath: string, newPath: string, title: string) => void
  /** Carry everything under a renamed directory over to its new path: open file tabs, their per-tab facts, expansions, and listings. */
  renameDirectory: (draft: WorkspaceWorkbenchState, workspaceId: string, oldPath: string, newPath: string) => void
  setSearch: (draft: WorkspaceWorkbenchState, workspaceId: string, value: WorkbenchSearch) => void
  setPreviewMode: (draft: WorkspaceWorkbenchState, workspaceId: string, tabId: string, mode: WorkbenchPreviewMode) => void
  setDocumentDirty: (draft: WorkspaceWorkbenchState, workspaceId: string, tabId: string, dirty: boolean) => void
  setGitArea: (draft: WorkspaceWorkbenchState, workspaceId: string, area: WorkbenchGitArea) => void
  setGit: (draft: WorkspaceWorkbenchState, workspaceId: string, value: WorkbenchGit) => void
  setCommitFiles: (draft: WorkspaceWorkbenchState, workspaceId: string, hash: string, value: WorkbenchCommitFiles) => void
  setCommitExpanded: (draft: WorkspaceWorkbenchState, workspaceId: string, hash: string, expanded: boolean) => void
  setFileWatch: (draft: WorkspaceWorkbenchState, workspaceId: string, mode: 'auto' | 'manual') => void
  setSyncedActivity: (draft: WorkspaceWorkbenchState, workspaceId: string, value: number) => void
}

function defaultWorkbenchAccount(): WorkspaceWorkbenchAccount {
  return {
    directories: {},
    expandedDirectories: { '': true },
    tabs: [],
    activeTabId: null,
    previewMode: {},
    documentDirty: {},
    showTree: true,
    search: emptyWorkbenchSearch(),
    gitArea: 'worktree',
    git: null,
    commitFiles: {},
    expandedCommits: {},
    fileWatch: 'auto',
    syncedActivity: null,
  }
}

/** A search account with no query, no filters, and no result. */
function emptyWorkbenchSearch(): WorkbenchSearch {
  return { query: '', include: '', exclude: '', filtersOpen: false, entries: [], truncated: false, loading: false }
}

/** A copy of `record` without `key`. */
function omitKey<V>(record: Record<string, V>, key: string): Record<string, V> {
  const { [key]: _omitted, ...rest } = record
  return rest
}

/**
 * A copy of `record` with every key naming `oldPath` or something below it
 * re-keyed onto `newPath`; `idPrefix` is the key family's lead-in (a tab id
 * starts with `file:`, a tree path with nothing).
 */
function rekeyUnder<V>(record: Record<string, V>, idPrefix: string, oldPath: string, newPath: string): Record<string, V> {
  const from = `${idPrefix}${oldPath}`
  const to = `${idPrefix}${newPath}`
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [
    key === from || key.startsWith(`${from}/`) ? `${to}${key.slice(from.length)}` : key,
    value,
  ]))
}

function workbenchAccount(draft: WorkspaceWorkbenchState, workspaceId: string): WorkspaceWorkbenchAccount {
  return draft.byWorkspace[workspaceId] ??= defaultWorkbenchAccount()
}

/**
 * Create the page-lifetime Workspace workbench store; file and Git data are never persisted.
 * @returns a root-scoped store handle partitioned by Workspace id.
 */
export function createWorkspaceWorkbenchStore(): EngineStoreHandle<WorkspaceWorkbenchState, WorkspaceWorkbenchActions> {
  return defineStore({
    init: (): WorkspaceWorkbenchState => ({ byWorkspace: {} }),
    actions: {
      ensureWorkspace: (d, workspaceId) => {
        const account = workbenchAccount(d, workspaceId)
        const interruptedDirectories = Object.entries(account.directories)
          .filter(([, directory]) => directory.loading)
          .map(([path]) => path)
        account.directories = Object.fromEntries(
          Object.entries(account.directories).filter(([, directory]) => !directory.loading),
        )
        if (interruptedDirectories.length > 0) {
          account.expandedDirectories = Object.fromEntries(
            Object.entries(account.expandedDirectories).filter(([path]) => !interruptedDirectories.some(root => (
              root === '' || path === root || path.startsWith(`${root}/`)
            ))),
          )
        }
        account.tabs = account.tabs.filter(tab => !tab.loading)
        const openTabIds = new Set(account.tabs.map(tab => tab.id))
        account.previewMode = Object.fromEntries(
          Object.entries(account.previewMode).filter(([tabId]) => openTabIds.has(tabId)),
        )
        account.documentDirty = Object.fromEntries(
          Object.entries(account.documentDirty).filter(([tabId]) => openTabIds.has(tabId)),
        )
        if (account.activeTabId !== null && !account.tabs.some(tab => tab.id === account.activeTabId)) {
          account.activeTabId = account.tabs.at(-1)?.id ?? null
        }
        if (account.search.loading) account.search = { ...account.search, entries: [], truncated: false, loading: false }
        if (account.git?.loading === true) account.git = null
        account.commitFiles = Object.fromEntries(
          Object.entries(account.commitFiles).filter(([, files]) => !files.loading),
        )
      },
      retainWorkspaces: (d, workspaceIds) => {
        const retained = new Set(workspaceIds)
        if (Object.keys(d.byWorkspace).every(key => retained.has(key))) return
        d.byWorkspace = Object.fromEntries(Object.entries(d.byWorkspace).filter(([key]) => retained.has(key)))
      },
      setDirectory: (d, workspaceId, path, value) => { workbenchAccount(d, workspaceId).directories[path] = value },
      setDirectoryExpanded: (d, workspaceId, path, expanded) => {
        workbenchAccount(d, workspaceId).expandedDirectories[path] = expanded
      },
      collapseAllDirectories: (d, workspaceId) => {
        workbenchAccount(d, workspaceId).expandedDirectories = { '': true }
      },
      openTab: (d, workspaceId, tab) => {
        const account = workbenchAccount(d, workspaceId)
        const previous = account.tabs.find(entry => entry.id === tab.id)
        if (previous !== undefined) {
          // A document read again under its own id (an encoding re-read) keeps its pin.
          account.tabs[account.tabs.indexOf(previous)] = tab.pinned === true || previous.pinned !== true ? tab : { ...tab, pinned: true }
          account.activeTabId = tab.id
          return
        }
        // A preview takes the current preview tab's place; a pinned tab is appended.
        const preview = account.tabs.find(entry => entry.pinned !== true)
        if (tab.pinned === true || preview === undefined) {
          account.tabs.push(tab)
        } else {
          account.previewMode = omitKey(account.previewMode, preview.id)
          account.tabs[account.tabs.indexOf(preview)] = tab
        }
        account.activeTabId = tab.id
      },
      updateTab: (d, workspaceId, tab) => {
        const account = workbenchAccount(d, workspaceId)
        const index = account.tabs.findIndex(entry => entry.id === tab.id)
        if (index !== -1) account.tabs[index] = tab
      },
      selectTab: (d, workspaceId, tabId) => {
        workbenchAccount(d, workspaceId).activeTabId = tabId
      },
      closeTab: (d, workspaceId, tabId) => {
        const account = workbenchAccount(d, workspaceId)
        const index = account.tabs.findIndex(entry => entry.id === tabId)
        if (index === -1) return
        account.tabs.splice(index, 1)
        account.previewMode = omitKey(account.previewMode, tabId)
        account.documentDirty = omitKey(account.documentDirty, tabId)
        if (account.activeTabId === tabId) {
          account.activeTabId = account.tabs[Math.min(index, account.tabs.length - 1)]?.id ?? null
        }
        // With no document left, the workspace directory is what the Files section shows.
        if (account.tabs.length === 0) account.showTree = true
      },
      pinTab: (d, workspaceId, tabId) => {
        const tab = workbenchAccount(d, workspaceId).tabs.find(entry => entry.id === tabId)
        if (tab !== undefined) tab.pinned = true
      },
      setShowTree: (d, workspaceId, show) => { workbenchAccount(d, workspaceId).showTree = show },
      renameFileTab: (d, workspaceId, oldPath, newPath, title) => {
        const account = workbenchAccount(d, workspaceId)
        const oldId = `file:${oldPath}`
        const newId = `file:${newPath}`
        const tab = account.tabs.find(entry => entry.id === oldId)
        if (tab === undefined) return
        account.tabs[account.tabs.indexOf(tab)] = { ...tab, id: newId, path: newPath, title }
        const mode = account.previewMode[oldId]
        if (mode !== undefined) {
          account.previewMode = { ...omitKey(account.previewMode, oldId), [newId]: mode }
        }
        if (account.documentDirty[oldId] === true) {
          account.documentDirty = { ...omitKey(account.documentDirty, oldId), [newId]: true }
        }
        if (account.activeTabId === oldId) account.activeTabId = newId
      },
      renameDirectory: (d, workspaceId, oldPath, newPath) => {
        const account = workbenchAccount(d, workspaceId)
        const prefix = `${oldPath}/`
        // Everything below the renamed directory maps onto the same path
        // below its new name.
        const moved = (path: string): string => `${newPath}${path.slice(oldPath.length)}`
        account.tabs = account.tabs.map((tab) => {
          // A diff tab is an immutable snapshot of the path it opened at; it stays.
          if (tab.kind === 'diff' || !tab.path.startsWith(prefix)) return tab
          const path = moved(tab.path)
          return { ...tab, id: `file:${path}`, path, title: path.slice(path.lastIndexOf('/') + 1) }
        })
        const active = account.activeTabId
        if (active !== null && active.startsWith(`file:${prefix}`)) {
          account.activeTabId = `file:${moved(active.slice('file:'.length))}`
        }
        account.previewMode = rekeyUnder(account.previewMode, 'file:', oldPath, newPath)
        account.documentDirty = rekeyUnder(account.documentDirty, 'file:', oldPath, newPath)
        account.expandedDirectories = rekeyUnder(account.expandedDirectories, '', oldPath, newPath)
        const directories: Record<string, WorkbenchDirectory> = {}
        for (const [path, directory] of Object.entries(account.directories)) {
          if (path !== oldPath && !path.startsWith(prefix)) {
            directories[path] = directory
            continue
          }
          directories[path === oldPath ? newPath : moved(path)] = {
            ...directory,
            entries: directory.entries.map(entry => ({ ...entry, path: moved(entry.path) })),
          }
        }
        account.directories = directories
      },
      setSearch: (d, workspaceId, value) => { workbenchAccount(d, workspaceId).search = value },
      setPreviewMode: (d, workspaceId, tabId, mode) => { workbenchAccount(d, workspaceId).previewMode[tabId] = mode },
      setDocumentDirty: (d, workspaceId, tabId, dirty) => {
        const account = workbenchAccount(d, workspaceId)
        if (dirty) {
          account.documentDirty[tabId] = true
          // An edited document is kept: no later open replaces its tab.
          const tab = account.tabs.find(entry => entry.id === tabId)
          if (tab !== undefined) tab.pinned = true
        } else if (tabId in account.documentDirty) account.documentDirty = omitKey(account.documentDirty, tabId)
      },
      setGitArea: (d, workspaceId, area) => { workbenchAccount(d, workspaceId).gitArea = area },
      setGit: (d, workspaceId, value) => {
        const account = workbenchAccount(d, workspaceId)
        account.git = value
        const visible = new Set(value.commits.map(commit => commit.hash))
        account.commitFiles = Object.fromEntries(
          Object.entries(account.commitFiles).filter(([hash, files]) => visible.has(hash) || files.loading),
        )
      },
      setCommitFiles: (d, workspaceId, hash, value) => { workbenchAccount(d, workspaceId).commitFiles[hash] = value },
      setCommitExpanded: (d, workspaceId, hash, expanded) => {
        const account = workbenchAccount(d, workspaceId)
        account.expandedCommits[hash] = expanded
      },
      setFileWatch: (d, workspaceId, mode) => { workbenchAccount(d, workspaceId).fileWatch = mode },
      setSyncedActivity: (d, workspaceId, value) => { workbenchAccount(d, workspaceId).syncedActivity = value },
    },
  })
}
