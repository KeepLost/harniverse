/**
 * The workspace/session browsing region filling the sidebar shell's
 * `sidebar.workspaces` hole: section header (title + view options + add
 * workspace), search, the grouped tree or flat list, and the workspace
 * dialogs. Wide state renders the full browser; rail state renders the two
 * region icons (search / add workspace) as 36px controls on the shell's shared
 * rail entry path, each requesting expansion through the owner share. Adding
 * is the header button's one action, so it raises the directory flow with no
 * menu in between; the flow and its error dialog live in WorkspacePicker
 * (same package — direct composition, no slot between them).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  Button, IconCloseFill14, IconPersonalizationOutline16,
  IconProjectAddOutline16, IconSearchOutline16, IconTrashOutline16, Menu, Modal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  SessionId, SessionListState, SessionSearchResultItem, SessionSearchScope, WorkspaceId, WorkspaceView,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionReadingFace, WorkspaceBrowserProps } from './contract/slots.ts'
import type { SessionNode, SessionOrderBy } from './tree.ts'
import { deriveFlat, deriveGroups, deriveSearchResults, SearchRefused, UNGROUPED_KEY } from './tree.ts'
import { ProjectRowItem, SearchResultItem, SessionNodeItem } from './rows/Rows.tsx'
import { SessionArchiveActiveError, WorkspaceSessionsActiveError } from '@deepseek-ai/dsh-client-runtime/client'
import { FLAT_SESSION_ORDER_KEY } from './stores.ts'
import { WorkspacePickFlow } from './WorkspacePicker.tsx'
import { ArchiveIcon, ArchivePanel } from './ArchivePanel.tsx'
import { BatchArchivePanel } from './BatchArchivePanel.tsx'
import css from './WorkspaceBrowser.module.css'

/**
 * Column slide length (--ds-transition-duration-slow): rail-search focus waits it out —
 * focus() forces a synchronous layout and would jank the slide.
 */
const EXPAND_SLIDE_MS = 300
/** Pause between the latest keystroke and a Host content-search request. */
const SEARCH_DEBOUNCE_MS = 250
/** `session.search` wire bound, measured in JavaScript UTF-16 code units. */
const SEARCH_QUERY_MAX_CODE_UNITS = 500
/** Batches of the Host page size the merged search list holds before it stops offering more. */
const SEARCH_BATCH_CAP = 5
/** Session rows visible per Workspace before the local overflow control. */
const COLLAPSED_SESSION_LIMIT = 5

/** Keep controlled input and RPC payload inside the session.search wire contract. */
function sanitizeSearchQuery(value: string): string {
  const withoutNul = value.replaceAll('\0', '')
  if (withoutNul.length <= SEARCH_QUERY_MAX_CODE_UNITS) return withoutNul
  let end = SEARCH_QUERY_MAX_CODE_UNITS
  const last = withoutNul.charCodeAt(end - 1)
  const next = withoutNul.charCodeAt(end)
  if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--
  return withoutNul.slice(0, end)
}

/** Immutable membership toggle for the local expand-all array. */
function toggled(list: readonly string[], key: string): string[] {
  return list.includes(key) ? list.filter(k => k !== key) : [...list, key]
}

/**
 * Accept the native drag at document level while a row drag is active: row
 * hover still owns the insertion marker, and releasing outside the list must
 * not be rendered as a rejected drop before dragend commits that last marker.
 */
function useNativeDragAcceptance(active: boolean): void {
  useEffect(() => {
    if (!active) return
    const acceptDrag = (event: DragEvent): void => {
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
    }
    const acceptDrop = (event: DragEvent): void => { event.preventDefault() }
    document.addEventListener('dragover', acceptDrag)
    document.addEventListener('drop', acceptDrop)
    return () => {
      document.removeEventListener('dragover', acceptDrag)
      document.removeEventListener('drop', acceptDrop)
    }
  }, [active])
}

/** Reconcile a stored view order with the Workspace's current session account. */
function reconciledSessionOrder(sessionIds: readonly SessionId[], stored: readonly string[] | undefined): SessionId[] {
  if (stored === undefined) return [...sessionIds]
  const byId = new Map(sessionIds.map(id => [id as string, id]))
  const ordered: SessionId[] = []
  const included = new Set<string>()
  for (const key of stored) {
    const id = byId.get(key)
    if (id === undefined || included.has(key)) continue
    ordered.push(id)
    included.add(key)
  }
  for (const id of sessionIds) {
    if (included.has(id)) continue
    ordered.push(id)
  }
  return ordered
}

/** Newest update first with stable Session identity as the tie-break. */
function compareSessionRecency(a: SessionId, b: SessionId, byId: SessionListState['byId']): number {
  const aUpdatedAt = byId[a]?.updatedAt ?? Number.NEGATIVE_INFINITY
  const bUpdatedAt = byId[b]?.updatedAt ?? Number.NEGATIVE_INFINITY
  if (aUpdatedAt !== bUpdatedAt) return bUpdatedAt - aUpdatedAt
  return a < b ? -1 : 1
}

/** Reconcile one editable order account and apply its activity-promotion policy. */
function nextSessionOrderAccount({
  sessionIds, previousOrder, previousUpdatedAt, list, orderBy, sortByRecency,
}: {
  sessionIds: readonly SessionId[]
  previousOrder: readonly string[] | undefined
  previousUpdatedAt: Readonly<Record<string, number>>
  list: SessionListState
  orderBy: SessionOrderBy
  sortByRecency: boolean
}): { order: SessionId[]; updatedAt: Record<string, number>; changed: boolean } {
  let order = reconciledSessionOrder(sessionIds, previousOrder)
  if (sortByRecency) {
    order.sort((a, b) => compareSessionRecency(a, b, list.byId))
  } else if (orderBy === 'updated') {
    const promoted = sessionIds
      .filter((id) => {
        const session = list.byId[id]
        return session !== undefined
          && (previousUpdatedAt[id] === undefined || session.updatedAt > previousUpdatedAt[id])
      })
      .sort((a, b) => compareSessionRecency(a, b, list.byId))
    if (promoted.length > 0) {
      const promotedIds = new Set(promoted)
      order = [...promoted, ...order.filter(id => !promotedIds.has(id))]
    }
  }
  const updatedAt: Record<string, number> = {}
  for (const id of sessionIds) {
    const session = list.byId[id]
    if (session !== undefined) updatedAt[id] = session.updatedAt
  }
  const orderChanged = previousOrder === undefined
    || order.length !== previousOrder.length
    || order.some((id, index) => id !== previousOrder[index])
  const timestampsChanged = Object.keys(updatedAt).length !== Object.keys(previousUpdatedAt).length
    || Object.entries(updatedAt).some(([id, timestamp]) => previousUpdatedAt[id] !== timestamp)
  return { order, updatedAt, changed: orderChanged || timestampsChanged }
}

/** Grouping and ordering menu; own open state so it resets with the wide chrome. */
function ViewOptionsMenu({ groupBy, orderBy, onGroupPick, onOrderPick, t }: {
  groupBy: 'workspace' | 'flat'
  orderBy: SessionOrderBy
  onGroupPick: (mode: 'workspace' | 'flat') => void
  onOrderPick: (mode: SessionOrderBy) => void
  t: WorkspaceBrowserProps['t']
}) {
  const [open, setOpen] = useState(false)
  return (
    <Menu
      open={open}
      onClose={() => { setOpen(false) }}
      items={[
        { type: 'label' as const, id: 'group-by', text: t('groupBy.label') },
        { id: 'workspace', label: t('groupBy.workspace') },
        { id: 'flat', label: t('groupBy.flat') },
        { type: 'separator' as const, id: 'order-by-separator' },
        { type: 'label' as const, id: 'order-by', text: t('orderBy.label') },
        { id: 'manual', label: t('orderBy.manual') },
        { id: 'updated', label: t('orderBy.updated') },
      ]}
      selectedIds={[groupBy, orderBy]}
      onSelect={(id) => {
        if (id === 'workspace' || id === 'flat') onGroupPick(id)
        else if (id === 'manual' || id === 'updated') onOrderPick(id)
        setOpen(false)
      }}
      align="end"
      dense
      // Portal: the section header clips overflow, so an in-place list would
      // be cut off at the header's bounds.
      portal
      anchor={(
        <Tooltip label={t('viewOptions.label')} side="bottom" delayMs={500}>
          <button
            type="button"
            className={clsx(css.iconButton, css.wide)}
            aria-label={t('viewOptions.label')}
            onClick={() => { setOpen(v => !v) }}
          >
            <IconPersonalizationOutline16 />
          </button>
        </Tooltip>
      )}
    />
  )
}

/** In-flight root-row drag: source identity plus the current insert marker. */
interface DragState {
  /** Workspace id, or {@link UNGROUPED_KEY} for the browser-local loose-session account. */
  accountKey: string
  sessionId: SessionNode['id']
  /** Row the marker sits on and which half (insert above/below it). */
  over: { id: SessionNode['id']; half: 'before' | 'after' } | null
}

/** In-flight Workspace-row drag: source identity plus the current marker. */
interface WorkspaceDragState {
  workspaceId: WorkspaceId
  over: { id: WorkspaceId; half: 'before' | 'after' } | null
}

/** Resolve an insertion side from the full rendered workspace group. */
function workspaceGroupHalf(e: { clientY: number; currentTarget: HTMLElement }): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect()
  return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

type SessionTreeProps = Pick<
  WorkspaceBrowserProps,
  'useSessions' | 'startSession' | 'open' | 'forkSession'
  | 'insertWorkspaceBefore' | 'insertSessionBefore' | 't'
> & {
  workspaces: readonly WorkspaceView[]
  /** Explicit persisted zero-or-five-session state by Workspace group. */
  groupExpansion: Readonly<Record<string, boolean>>
  /** Persist one Workspace group's zero-or-five-session state. */
  setGroupExpanded: (key: string, expanded: boolean) => void
  /** Shared editable orders used by Workspace groups and the flat-list account. */
  sessionOrderByAccount: Readonly<Record<string, readonly string[]>>
  /** Last update timestamps observed for one-time recent-update promotions. */
  sessionUpdatedAtByAccount: Readonly<Record<string, Readonly<Record<string, number>>>>
  /** Replace one shared order and its observed timestamps. */
  syncSessionOrderAccount: (accountKey: string, order: string[], updatedAt: Record<string, number>) => void
  /** Apply a drag to one shared order. */
  setSessionOrder: (accountKey: string, order: string[]) => void
  /** Registry-global archive set (hidden rows). */
  archivedSessionIds: readonly SessionNode['id'][]
  /** Open the browser-owned rename dialog for a real Workspace group. */
  onRenameRequest: (workspaceId: WorkspaceId, currentTitle: string) => void
  /** Open the browser-owned delete-confirmation dialog for a real Workspace group. */
  onDeleteRequest: (workspaceId: WorkspaceId, currentTitle: string) => void
  /** Open the browser-owned session rename dialog. */
  onSessionRename: (sessionId: SessionNode['id'], currentTitle: string) => void
  /** Archive a session (row menu action; the row disappears on the state echo). */
  onSessionArchive: (sessionId: SessionNode['id']) => void
  /** Archive every session of one Workspace (workspace menu action). */
  onArchiveAllSessions: (workspaceId: WorkspaceId) => void
  /** Pin or unpin a session (row menu action; pinned rows lead their section). */
  onSessionPinToggle: (sessionId: SessionNode['id'], pinned: boolean) => void
  /** Registry-global pin set (leading rows). */
  pinnedSessionIds: readonly SessionNode['id'][]
  /** Session order behavior: fixed after edits, or additionally promoted by user activity. */
  orderBy: SessionOrderBy
  /** Reading seam; absent while no session-reading plugin is composed. */
  reading: SessionReadingFace | undefined
  /** Report the session rows the list currently renders (empty once it unmounts). */
  onRowsRendered: (ids: readonly SessionId[]) => void
}

/** The scrolling session tree; unmounting drops the sessions subscription and expand-all state. */
function SessionTree({
  useSessions, startSession, open, forkSession, workspaces, archivedSessionIds,
  onRenameRequest, onDeleteRequest, onSessionRename, onSessionArchive, onArchiveAllSessions, onSessionPinToggle,
  pinnedSessionIds, insertWorkspaceBefore, insertSessionBefore, orderBy, reading, onRowsRendered,
  groupExpansion, setGroupExpanded,
  sessionOrderByAccount, sessionUpdatedAtByAccount, syncSessionOrderAccount, setSessionOrder, t,
}: SessionTreeProps) {
  const list = useSessions(s => s)
  const current = list.current
  const [expandedSessionGroups, setExpandedSessionGroups] = useState<string[]>([])
  // Transient drag marker state; the selected mode owns the resulting order.
  const [drag, setDrag] = useState<DragState | null>(null)
  const sessionDropCommitted = useRef(false)
  const [workspaceDrag, setWorkspaceDrag] = useState<WorkspaceDragState | null>(null)
  const workspaceDropCommitted = useRef(false)
  const previousOrderBy = useRef(orderBy)
  const nativeDragActive = drag !== null || workspaceDrag !== null
  useNativeDragAcceptance(nativeDragActive)
  const currentGroup = current === undefined
    ? undefined
    : (workspaces.find(w => w.sessionIds.includes(current))?.workspaceId as string | undefined)
      ?? UNGROUPED_KEY
  useEffect(() => {
    if (current === undefined || currentGroup === undefined || Object.hasOwn(groupExpansion, currentGroup)) return
    setGroupExpanded(currentGroup, true)
  }, [current, currentGroup, setGroupExpanded, groupExpansion])
  const expandedGroups = useMemo(
    () => Object.entries(groupExpansion).filter(([, expanded]) => expanded).map(([key]) => key),
    [groupExpansion],
  )
  const ungroupedSessionIds = useMemo(() => {
    const accounted = new Set(workspaces.flatMap(workspace => workspace.sessionIds))
    return list.ids.filter(id => list.byId[id] !== undefined && !accounted.has(id))
  }, [list, workspaces])
  useEffect(() => {
    if (list.phase !== 'ready') return
    const switchedToUpdated = previousOrderBy.current !== 'updated' && orderBy === 'updated'
    previousOrderBy.current = orderBy
    const accounts = [
      ...workspaces.map(workspace => ({
        key: workspace.workspaceId as string,
        sessionIds: workspace.sessionIds.filter(id => list.byId[id] !== undefined),
      })),
      { key: UNGROUPED_KEY, sessionIds: ungroupedSessionIds },
    ]
    for (const { key, sessionIds } of accounts) {
      const previousOrder = sessionOrderByAccount[key]
      const previousUpdatedAt = sessionUpdatedAtByAccount[key] ?? {}
      const next = nextSessionOrderAccount({
        sessionIds,
        previousOrder,
        previousUpdatedAt,
        list,
        orderBy,
        sortByRecency: orderBy === 'updated' && (previousOrder === undefined || switchedToUpdated),
      })
      if (next.changed) {
        syncSessionOrderAccount(key, next.order.map(id => id as string), next.updatedAt)
      }
    }
  }, [list, orderBy, sessionOrderByAccount, sessionUpdatedAtByAccount, syncSessionOrderAccount, ungroupedSessionIds, workspaces])
  const orderedWorkspaces = useMemo(() => {
    return workspaces.map((workspace) => {
      const stored = sessionOrderByAccount[workspace.workspaceId as string]
      const sessionIds = reconciledSessionOrder(workspace.sessionIds, stored)
      return { ...workspace, sessionIds }
    })
  }, [sessionOrderByAccount, workspaces])
  const orderedUngroupedSessionIds = useMemo(
    () => reconciledSessionOrder(ungroupedSessionIds, sessionOrderByAccount[UNGROUPED_KEY]),
    [sessionOrderByAccount, ungroupedSessionIds],
  )
  // A Workspace's archive-all row disables once every member it accounts is archived.
  const archiveAllDisabled = useMemo(() => {
    const archived = new Set(archivedSessionIds)
    return new Map(orderedWorkspaces.map(workspace => [
      workspace.workspaceId as string,
      workspace.sessionIds.every(id => archived.has(id)),
    ]))
  }, [orderedWorkspaces, archivedSessionIds])
  const groups = useMemo(
    () => deriveGroups(list, orderedWorkspaces, archivedSessionIds, pinnedSessionIds, {
      expandedGroups,
      ...(sessionOrderByAccount[UNGROUPED_KEY] === undefined
        ? {}
        : { ungroupedOrder: sessionOrderByAccount[UNGROUPED_KEY] }),
    }, reading?.unread),
    [list, orderedWorkspaces, archivedSessionIds, pinnedSessionIds, expandedGroups, sessionOrderByAccount, reading],
  )
  // Exactly the rows the tree mounts: every row of an expanded-overflow group,
  // otherwise only the leading slice a group shows by default.
  const renderedSessionIds = useMemo(
    () => groups.flatMap(group => (expandedSessionGroups.includes(group.key)
      ? group.sessions
      : group.sessions.slice(0, COLLAPSED_SESSION_LIMIT)).map(node => node.id)),
    [groups, expandedSessionGroups],
  )
  useEffect(() => {
    onRowsRendered(renderedSessionIds)
    return () => { onRowsRendered([]) }
  }, [onRowsRendered, renderedSessionIds])
  const now = Date.now()
  const commitSessionDrag = (activeDrag: DragState, over: NonNullable<DragState['over']>): void => {
    if (sessionDropCommitted.current) return
    sessionDropCommitted.current = true
    setDrag(null)
    const group = groups.find(candidate => candidate.key === activeDrag.accountKey)
    if (group === undefined) return
    const targetIndex = group.sessions.findIndex(session => session.id === over.id)
    if (targetIndex === -1) return
    const anchor = over.half === 'before' ? over.id : group.sessions[targetIndex + 1]?.id
    if (anchor === activeDrag.sessionId) return
    const sourceIndex = group.sessions.findIndex(session => session.id === activeDrag.sessionId)
    const anchorIndex = anchor === undefined
      ? group.sessions.length
      : group.sessions.findIndex(session => session.id === anchor)
    if (sourceIndex !== -1 && (anchorIndex === sourceIndex || anchorIndex === sourceIndex + 1)) return
    const accountSessionIds = activeDrag.accountKey === UNGROUPED_KEY
      ? orderedUngroupedSessionIds
      : orderedWorkspaces.find(workspace => workspace.workspaceId === activeDrag.accountKey)?.sessionIds
    if (accountSessionIds === undefined) return
    const nextOrder = accountSessionIds.filter(id => id !== activeDrag.sessionId)
    const insertAt = anchor === undefined ? nextOrder.length : nextOrder.indexOf(anchor)
    nextOrder.splice(insertAt === -1 ? nextOrder.length : insertAt, 0, activeDrag.sessionId)
    setSessionOrder(activeDrag.accountKey, nextOrder.map(id => id as string))
    if (orderBy === 'updated' || activeDrag.accountKey === UNGROUPED_KEY) return
    insertSessionBefore(activeDrag.accountKey as WorkspaceId, activeDrag.sessionId, anchor).catch((reason: unknown) => {
      console.warn('session reorder rejected:', reason)
    })
  }
  const commitWorkspaceDrag = (
    activeDrag: WorkspaceDragState,
    over: NonNullable<WorkspaceDragState['over']>,
  ): void => {
    if (workspaceDropCommitted.current) return
    workspaceDropCommitted.current = true
    setWorkspaceDrag(null)
    const rowIndex = workspaces.findIndex(workspace => workspace.workspaceId === over.id)
    if (rowIndex === -1) return
    const anchor = over.half === 'before' ? over.id : workspaces[rowIndex + 1]?.workspaceId
    if (anchor === activeDrag.workspaceId) return
    const sourceIndex = workspaces.findIndex(workspace => workspace.workspaceId === activeDrag.workspaceId)
    const anchorIndex = anchor === undefined
      ? workspaces.length
      : workspaces.findIndex(workspace => workspace.workspaceId === anchor)
    if (sourceIndex !== -1 && (anchorIndex === sourceIndex || anchorIndex === sourceIndex + 1)) return
    insertWorkspaceBefore(activeDrag.workspaceId, anchor).catch((reason: unknown) => {
      console.warn('workspace reorder rejected:', reason)
    })
  }
  const workspaceDropAtListStart = groups[0]?.workspaceId !== undefined
    && workspaceDrag?.over?.id === groups[0].workspaceId
    && workspaceDrag.over.half === 'before'

  return (
    <div className={clsx(css.treeBody, css.wide)}>
      {workspaceDropAtListStart && <span className={css.listTopDropIndicator} aria-hidden="true" />}
      <div
        className={clsx(css.list, workspaceDropAtListStart && css.listTopDropActive)}
        role="tree"
        aria-label={t('section.sessions')}
      >
        {groups.length === 0 && (
          <div className={css.empty}>{t('empty.none')}</div>
        )}
        {groups.map((group) => {
          const workspaceId = group.workspaceId
          const workspaceMarker = workspaceId !== undefined && workspaceDrag?.over?.id === workspaceId
            ? workspaceDrag.over.half
            : null
          const workspaceDragProps = workspaceId === undefined ? undefined : {
            start: () => {
              workspaceDropCommitted.current = false
              setWorkspaceDrag({ workspaceId, over: null })
            },
            end: () => {
              if (workspaceDrag?.over !== null && workspaceDrag?.over !== undefined) {
                commitWorkspaceDrag(workspaceDrag, workspaceDrag.over)
              } else {
                setWorkspaceDrag(null)
              }
              workspaceDropCommitted.current = false
            },
          }
          const hoverWorkspace = workspaceId === undefined
            ? undefined
            : (half: 'before' | 'after') => {
              setWorkspaceDrag(active => active === null
                ? active
                : { ...active, over: { id: workspaceId, half } })
            }
          const dropWorkspace = workspaceId === undefined
            ? undefined
            : (half: 'before' | 'after') => {
              if (workspaceDrag === null) return
              commitWorkspaceDrag(workspaceDrag, { id: workspaceId, half })
            }
          return (
          // Group section: header row + expanded top-level session rows. The
          // inter-group breathing room is the section's own margin
          // (WorkspaceBrowser.module.css).
            <div
              key={group.key}
              className={clsx(
                css.groupSection,
                workspaceMarker === 'before' && css.workspaceDropBefore,
                workspaceMarker === 'after' && css.workspaceDropAfter,
              )}
              onDragOver={workspaceDrag === null || hoverWorkspace === undefined
                ? undefined
                : (e) => {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                  hoverWorkspace(workspaceGroupHalf(e))
                }}
              onDrop={workspaceDrag === null || dropWorkspace === undefined
                ? undefined
                : (e) => {
                  e.preventDefault()
                  dropWorkspace(workspaceGroupHalf(e))
                }}
            >
              <ProjectRowItem
                group={group}
                t={t}
                onToggle={() => {
                  if (group.expanded) {
                    setExpandedSessionGroups(keys => keys.filter(key => key !== group.key))
                  }
                  setGroupExpanded(group.key, !group.expanded)
                }}
                onCreate={() => {
                  if (group.workspaceId !== undefined) {
                    setGroupExpanded(group.key, true)
                    startSession(group.workspaceId)
                  }
                }}
                drag={workspaceDragProps}
                actions={group.workspaceId === undefined
                  ? undefined
                  : {
                    rename: () => {
                    /* v8 ignore next -- narrowing guard: the actions object exists only for real-workspace groups. */
                      if (group.workspaceId !== undefined) onRenameRequest(group.workspaceId, group.label)
                    },
                    delete: () => {
                    /* v8 ignore next -- narrowing guard: the actions object exists only for real-workspace groups. */
                      if (group.workspaceId !== undefined) onDeleteRequest(group.workspaceId, group.label)
                    },
                    archiveAllSessions: () => {
                      /* v8 ignore next -- narrowing guard: the actions object exists only for real-workspace groups. */
                      if (group.workspaceId !== undefined) onArchiveAllSessions(group.workspaceId)
                    },
                    archiveAllDisabled: archiveAllDisabled.get(group.workspaceId) ?? true,
                  }}
              />
              {(expandedSessionGroups.includes(group.key)
                ? group.sessions
                : group.sessions.slice(0, COLLAPSED_SESSION_LIMIT)
              ).map((node) => {
              // Session drag never leaves its group. Ungrouped writes only the
              // browser-local account; real Workspaces may also write Host order.
                const sameGroupDrag = drag !== null && drag.accountKey === group.key
                const dragProps = {
                  start: () => {
                    sessionDropCommitted.current = false
                    setDrag({ accountKey: group.key, sessionId: node.id, over: null })
                  },
                  active: sameGroupDrag,
                  marker: sameGroupDrag && drag.over?.id === node.id ? drag.over.half : null,
                  hover: (half: 'before' | 'after') => {
                  /* v8 ignore next -- narrowing guard: Rows gates hover on `active`, which is false while the drag state is null. */
                    setDrag(d => (d === null ? d : { ...d, over: { id: node.id, half } }))
                  },
                  drop: (half: 'before' | 'after') => {
                  /* v8 ignore next -- narrowing guard: Rows gates drop on `active`, which is false while the drag state is null. */
                    if (drag === null) return
                    commitSessionDrag(drag, { id: node.id, half })
                  },
                  end: () => {
                    if (drag?.over !== null && drag?.over !== undefined) commitSessionDrag(drag, drag.over)
                    else setDrag(null)
                    sessionDropCommitted.current = false
                  },
                }
                return (
                  <SessionNodeItem
                    key={node.id}
                    node={node}
                    currentId={current}
                    now={now}
                    onOpen={open}
                    onRename={onSessionRename}
                    onFork={forkSession}
                    onArchive={onSessionArchive}
                    onPinToggle={onSessionPinToggle}
                    {...(reading === undefined ? {} : { onReadingToggle: reading.toggle })}
                    drag={dragProps}
                    t={t}
                  />
                )
              })}
              {group.sessions.length > COLLAPSED_SESSION_LIMIT && (
                <button
                  type="button"
                  className={css.sessionOverflowButton}
                  aria-expanded={expandedSessionGroups.includes(group.key)}
                  onClick={() => { setExpandedSessionGroups(keys => toggled(keys, group.key)) }}
                >
                  {expandedSessionGroups.includes(group.key)
                    ? t('sessions.collapse')
                    : t('sessions.expand', { n: group.sessions.length - COLLAPSED_SESSION_LIMIT })}
                </button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** The flat "In one list" body: every session is one draggable top-level row. */
function FlatList({
  useSessions, open, forkSession, onSessionRename, onSessionArchive, onSessionPinToggle,
  archivedSessionIds, pinnedSessionIds, reading, onRowsRendered,
  orderBy, sessionOrderByAccount, sessionUpdatedAtByAccount, syncSessionOrderAccount, setSessionOrder, t,
}: Pick<
  SessionTreeProps,
  | 'useSessions'
  | 'open'
  | 'forkSession'
  | 'onSessionRename'
  | 'onSessionArchive'
  | 'onSessionPinToggle'
  | 'archivedSessionIds'
  | 'pinnedSessionIds'
  | 'reading'
  | 'onRowsRendered'
  | 'orderBy'
  | 'sessionOrderByAccount'
  | 'sessionUpdatedAtByAccount'
  | 'syncSessionOrderAccount'
  | 'setSessionOrder'
  | 't'
>) {
  const list = useSessions(s => s)
  const baseRows = useMemo(
    () => deriveFlat(list, archivedSessionIds, pinnedSessionIds, reading?.unread),
    [list, archivedSessionIds, pinnedSessionIds, reading],
  )
  const sessionIds = useMemo(() => baseRows.map(row => row.id), [baseRows])
  const previousOrderBy = useRef(orderBy)
  useEffect(() => {
    if (list.phase !== 'ready') return
    const previousOrder = sessionOrderByAccount[FLAT_SESSION_ORDER_KEY]
    const previousUpdatedAt = sessionUpdatedAtByAccount[FLAT_SESSION_ORDER_KEY] ?? {}
    const switchedToUpdated = previousOrderBy.current !== 'updated' && orderBy === 'updated'
    previousOrderBy.current = orderBy
    const next = nextSessionOrderAccount({
      sessionIds,
      previousOrder,
      previousUpdatedAt,
      list,
      orderBy,
      sortByRecency: orderBy === 'updated' && (previousOrder === undefined || switchedToUpdated),
    })
    if (next.changed) {
      syncSessionOrderAccount(FLAT_SESSION_ORDER_KEY, next.order.map(id => id as string), next.updatedAt)
    }
  }, [list, orderBy, sessionOrderByAccount, sessionUpdatedAtByAccount, sessionIds, syncSessionOrderAccount])
  const rows = useMemo(() => {
    const byId = new Map(baseRows.map(row => [row.id, row]))
    return reconciledSessionOrder(sessionIds, sessionOrderByAccount[FLAT_SESSION_ORDER_KEY])
      .flatMap((id) => {
        const row = byId.get(id)
        return row === undefined ? [] : [row]
      })
  }, [baseRows, sessionOrderByAccount, sessionIds])
  useEffect(() => {
    onRowsRendered(rows.map(row => row.id))
    return () => { onRowsRendered([]) }
  }, [onRowsRendered, rows])
  const [drag, setDrag] = useState<DragState | null>(null)
  const dropCommitted = useRef(false)
  useNativeDragAcceptance(drag !== null)
  const commitDrag = (activeDrag: DragState, over: NonNullable<DragState['over']>): void => {
    if (dropCommitted.current) return
    dropCommitted.current = true
    setDrag(null)
    const targetIndex = rows.findIndex(row => row.id === over.id)
    if (targetIndex === -1) return
    const anchor = over.half === 'before' ? over.id : rows[targetIndex + 1]?.id
    if (anchor === activeDrag.sessionId) return
    const sourceIndex = rows.findIndex(row => row.id === activeDrag.sessionId)
    const anchorIndex = anchor === undefined ? rows.length : rows.findIndex(row => row.id === anchor)
    if (sourceIndex !== -1 && (anchorIndex === sourceIndex || anchorIndex === sourceIndex + 1)) return
    const nextOrder = rows.map(row => row.id).filter(id => id !== activeDrag.sessionId)
    const insertAt = anchor === undefined ? nextOrder.length : nextOrder.indexOf(anchor)
    nextOrder.splice(insertAt === -1 ? nextOrder.length : insertAt, 0, activeDrag.sessionId)
    setSessionOrder(FLAT_SESSION_ORDER_KEY, nextOrder.map(id => id as string))
  }
  const now = Date.now()
  return (
    <div className={clsx(css.treeBody, css.wide)}>
      <div className={clsx(css.list, css.flatList)} role="tree" aria-label={t('section.sessions')}>
        {rows.length === 0 && (
          <div className={css.empty}>{t('empty.none')}</div>
        )}
        {rows.map((node) => {
          const active = drag !== null
          return (
            <SessionNodeItem
              key={node.id}
              node={node}
              currentId={list.current}
              now={now}
              onOpen={open}
              onRename={onSessionRename}
              onFork={forkSession}
              onArchive={onSessionArchive}
              onPinToggle={onSessionPinToggle}
              {...(reading === undefined ? {} : { onReadingToggle: reading.toggle })}
              flat
              drag={{
                start: () => {
                  dropCommitted.current = false
                  setDrag({ accountKey: FLAT_SESSION_ORDER_KEY, sessionId: node.id, over: null })
                },
                active,
                marker: active && drag.over?.id === node.id ? drag.over.half : null,
                hover: (half) => {
                  setDrag(current => current === null ? current : { ...current, over: { id: node.id, half } })
                },
                drop: (half) => {
                  if (drag !== null) commitDrag(drag, { id: node.id, half })
                },
                end: () => {
                  if (drag?.over !== null && drag?.over !== undefined) commitDrag(drag, drag.over)
                  else setDrag(null)
                  dropCommitted.current = false
                },
              }}
              t={t}
            />
          )
        })}
      </div>
    </div>
  )
}

/** Locale keys for the activity families this build knows; unknown families fall to the generic line. */
const ARCHIVE_ACTIVITY_FAMILY_LABEL_KEYS = {
  turn: 'archiveActive.family.turn',
  job: 'archiveActive.family.job',
  subagent: 'archiveActive.family.subagent',
  schedule: 'archiveActive.family.schedule',
} as const

interface RemoteSearchState {
  scope: SessionSearchScope
  query: string
  status: 'idle' | 'loading' | 'ready' | 'error'
  items: readonly SessionSearchResultItem[]
  hasMore: boolean
  /** Host continuation for the next batch; present while `hasMore`. */
  nextCursor?: string
  /** The next batch is in flight; the loaded rows stay visible. */
  loadingMore: boolean
  /**
   * Outcome of the last batch request: `retry` after a failure the same batch
   * can repeat, `restart` when the Host refused the continuation.
   */
  failure: 'none' | 'retry' | 'restart'
}

/** A search whose Host results are not loaded (yet): no rows, nothing pending. */
function unloadedSearch(query: string, scope: SessionSearchScope, status: RemoteSearchState['status']): RemoteSearchState {
  return { scope, query, status, items: [], hasMore: false, loadingMore: false, failure: 'none' }
}

/** Flat search body: local metadata matches plus the Host batches loaded so far. */
function SearchResults({
  useSessions,
  open,
  workspaces,
  archivedSessionIds,
  query,
  scope,
  useTextMask,
  remote,
  resultLimit,
  loadMore,
  restartSearch,
  reading,
  t,
}: Pick<SessionTreeProps, 'useSessions' | 'open' | 't' | 'reading'> & Pick<WorkspaceBrowserProps, 'useTextMask'> & {
  workspaces: readonly WorkspaceView[]
  archivedSessionIds: readonly SessionNode['id'][]
  query: string
  scope: SessionSearchScope
  remote: RemoteSearchState
  resultLimit: number
  /** Request the next batch and append it. */
  loadMore: () => void
  /** Request the first batch again, replacing the loaded rows. */
  restartSearch: () => void
}) {
  const list = useSessions(s => s)
  const mask = useTextMask(value => value)
  const currentRemote = remote.query === query && remote.scope === scope
    ? remote
    : unloadedSearch(query, scope, 'loading')
  const rowCap = resultLimit * SEARCH_BATCH_CAP
  const results = useMemo(
    () => deriveSearchResults(list, workspaces, query, archivedSessionIds, currentRemote, rowCap, reading?.unread),
    [list, workspaces, query, archivedSessionIds, currentRemote, rowCap, reading],
  )
  const pending = currentRemote.status === 'loading'
  const failed = currentRemote.status === 'error'
  // The Host's `hasMore` offers the next batch until the merged list holds five batches.
  const canLoadMore = currentRemote.status === 'ready' && currentRemote.hasMore
    && currentRemote.nextCursor !== undefined && results.items.length < rowCap

  return (
    <div className={clsx(css.treeBody, css.wide)}>
      <div className={css.list}>
        <div className={css.searchTree} role="tree" aria-label={t('search.results.aria')}>
          {results.items.map(result => (
            <SearchResultItem
              key={result.id}
              result={result}
              query={query}
              mask={mask}
              currentId={list.current}
              onOpen={open}
              t={t}
            />
          ))}
        </div>
        {pending && (
          <div className={css.searchStatus} role="status">{t('search.pending')}</div>
        )}
        {failed && (
          <div className={css.searchWarning} role="status">
            {t(scope === 'calls' || scope === 'results' ? 'search.toolUnavailable' : 'search.unavailable')}
          </div>
        )}
        {!pending && !failed && results.items.length === 0 && (
          <div className={css.empty}>{t('search.noMatches')}</div>
        )}
        {canLoadMore && (
          <div className={css.searchStatus}>
            {currentRemote.loadingMore
              ? <div role="status">{t('search.loadMorePending')}</div>
              : currentRemote.failure === 'none'
                ? null
                : (
                  <div className={css.searchWarning} role="status">
                    {t(currentRemote.failure === 'restart' ? 'search.loadMoreStale' : 'search.loadMoreFailed')}
                  </div>
                )}
            <Button
              variant="outline"
              disabled={currentRemote.loadingMore}
              onClick={currentRemote.failure === 'restart' ? restartSearch : loadMore}
            >
              {t(currentRemote.failure === 'restart' ? 'search.loadMoreRestart' : 'search.loadMore')}
            </Button>
          </div>
        )}
        {results.hasMore && !canLoadMore && results.items.length >= rowCap && (
          <div className={css.searchStatus}>{t('search.capped', { n: rowCap })}</div>
        )}
      </div>
    </div>
  )
}

/** The optional reading root hook and the ledger snapshot it publishes. */
type ReadingHook = NonNullable<WorkspaceBrowserProps['useSessionReading']>
type ReadingState = Parameters<Parameters<ReadingHook>[0]>[0]

/**
 * Render the browsing region.
 * @param props - composed slot props (shell owner share + store + injected actions).
 * @returns the region element tree.
 */
export function WorkspaceBrowser(props: WorkspaceBrowserProps) {
  return <WorkspaceBrowserBody {...props} />
}

/**
 * Read the optional `useSessionReading` root hook and report its snapshot
 * upward. The bridge is keyed on the hook's presence, so a session-reading
 * plugin that loads or unloads under a mounted browser remounts this stateless
 * bridge only; the browser body and its local state stay mounted.
 * @param props - the hook (absent while no session-reading plugin is composed) and the snapshot sink.
 * @returns nothing.
 */
function ReadingBridge({ hook, report }: { hook: ReadingHook | undefined; report: (state: ReadingState | undefined) => void }) {
  const state = hook?.(snapshot => snapshot)
  useEffect(() => { report(state) }, [report, state])
  return null
}

function WorkspaceBrowserBody({
  wide,
  expandSidebar,
  useSessions,
  useSessionReading,
  useWorkspaces,
  useStore,
  actions,
  startSession,
  open,
  renameSession,
  forkSession,
  renameWorkspace,
  deleteWorkspace,
  insertWorkspaceBefore,
  archiveSession,
  archiveAllSessions,
  unarchiveSession,
  pinSession,
  unpinSession,
  openArchive,
  loadArchiveOlder,
  deleteSession,
  insertSessionBefore,
  createWorkspace,
  searchSessions,
  searchResultLimit,
  useTextMask,
  useDirectoryFlow,
  useBrowserRequest,
  clearBrowserRequest,
  renderSlot,
  t,
}: WorkspaceBrowserProps) {
  const workspaces = useWorkspaces(state => state.items)
  const workspacePhase = useWorkspaces(state => state.phase)
  const archivedSessionIds = useWorkspaces(state => state.archivedSessionIds)
  const pinnedSessionIds = useWorkspaces(state => state.pinnedSessionIds)
  const sessionList = useSessions(state => state)
  // The optional reading seam: the unread ledger for every row list, the row
  // menu's manual mark, and the selected row's visibility report. All three
  // stay absent while the session-reading plugin is not composed.
  const [reading, setReading] = useState<ReadingState | undefined>(undefined)
  const readingFace = useMemo<SessionReadingFace | undefined>(() => reading === undefined
    ? undefined
    : {
      unread: reading.unread,
      toggle: (sessionId, unread) => { reading.mark(sessionId, unread ? 'read' : 'unread') },
    }, [reading])
  const current = sessionList.current
  const reportRows = reading?.report
  // The rows a list rendered last, in display order: the adjacent-session
  // gesture steps through exactly the order the operator sees.
  const renderedRows = useRef<readonly SessionId[]>([])
  const onRowsRendered = useCallback((ids: readonly SessionId[]) => {
    renderedRows.current = ids
    if (current !== undefined) reportRows?.(current, ids.includes(current))
  }, [current, reportRows])
  const archivedItems = useMemo(() => archivedSessionIds.flatMap((id) => {
    const item = sessionList.byId[id]
    return item === undefined ? [] : [item]
  }).sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)), [archivedSessionIds, sessionList.byId])
  // Live account for the batch picker: every session the archive set has not
  // swallowed yet, newest first.
  const batchArchiveItems = useMemo(() => {
    const archived = new Set(archivedSessionIds)
    return sessionList.ids.flatMap((id) => {
      const item = sessionList.byId[id]
      return item === undefined || archived.has(id) ? [] : [item]
    }).sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
  }, [sessionList, archivedSessionIds])
  // Live occupancy of this surface's directory-flow hole (the same source the
  // flow reads): a composition without a picking affordance can add nothing.
  const directoryFlowAvailable = useDirectoryFlow(occupied => occupied)
  const groupBy = useStore(s => s.groupBy)
  const orderBy = useStore(s => s.orderBy)
  const groupExpansion = useStore(s => s.groupExpansion)
  const sessionOrderByAccount = useStore(s => s.sessionOrderByAccount)
  const sessionUpdatedAtByAccount = useStore(s => s.sessionUpdatedAtByAccount)
  useEffect(() => {
    if (workspacePhase !== 'ready') return
    actions.retainAccountKeys([
      UNGROUPED_KEY,
      FLAT_SESSION_ORDER_KEY,
      ...workspaces.map(workspace => workspace.workspaceId as string),
    ])
  }, [actions.retainAccountKeys, workspacePhase, workspaces])
  // The query outlives the tree and the input (both wide-only) so collapsing
  // does not silently drop an in-progress filter.
  const [query, setQuery] = useState('')
  const [searchExpanded, setSearchExpanded] = useState(false)
  const [scope, setScope] = useState<SessionSearchScope>('messages')
  const normalizedQuery = sanitizeSearchQuery(query).trim()
  const [remoteSearch, setRemoteSearch] = useState<RemoteSearchState>(() => unloadedSearch('', scope, 'idle'))
  // Bumped to request the first batch again (a refused continuation); the
  // search effect re-runs exactly as it does for a new query.
  const [searchAttempt, setSearchAttempt] = useState(0)
  const loadMoreController = useRef<AbortController | null>(null)
  const restartSearch = useCallback((): void => { setSearchAttempt(attempt => attempt + 1) }, [])
  const searchRoot = useRef<HTMLDivElement | null>(null)
  const searchInput = useRef<HTMLInputElement | null>(null)
  // Section-header ＋ opens the picker menu (same popover in wide and rail
  // states; the menu anchors on this button).
  const [wsPickerOpen, setWsPickerOpen] = useState(false)
  const [archiveMode, setArchiveMode] = useState(false)
  // Batch picker mirrors archiveMode: while active it owns the body and the
  // header, and the two archive surfaces are mutually exclusive.
  const [batchArchiveMode, setBatchArchiveMode] = useState(false)
  const wsPlusRef = useRef<HTMLButtonElement>(null)
  const composingRef = useRef(false)

  // Rail search = expand + land in the search box: the flag arms before the
  // expand request; once the shell flips wide the input mounts and takes focus.
  const [searchOnExpand, setSearchOnExpand] = useState(false)
  useEffect(() => {
    if (wide && searchOnExpand) {
      const timer = window.setTimeout(() => {
        searchInput.current?.focus({ preventScroll: true })
        setSearchOnExpand(false)
      }, EXPAND_SLIDE_MS)
      return () => { window.clearTimeout(timer) }
    }
  }, [wide, searchOnExpand])

  useEffect(() => {
    if (!wide || !searchExpanded || searchOnExpand) return
    searchInput.current?.focus({ preventScroll: true })
  }, [wide, searchExpanded, searchOnExpand])

  useEffect(() => {
    if (!wide || !searchExpanded) return
    const onClick = (event: MouseEvent): void => {
      if (!(event.target instanceof Node) || searchRoot.current?.contains(event.target) === true) return
      searchInput.current?.blur()
      if (normalizedQuery !== '') return
      setScope('messages')
      setSearchExpanded(false)
    }
    document.addEventListener('click', onClick)
    return () => { document.removeEventListener('click', onClick) }
  }, [normalizedQuery, wide, searchExpanded])

  useEffect(() => {
    // A new attempt supersedes a batch in flight; its late result is also
    // dropped below because the fresh state carries no continuation.
    loadMoreController.current?.abort()
    if (normalizedQuery === '' || !wide) {
      setRemoteSearch(unloadedSearch('', scope, 'idle'))
      return
    }
    const controller = new AbortController()
    setRemoteSearch(unloadedSearch(normalizedQuery, scope, 'loading'))
    const timer = window.setTimeout(() => {
      searchSessions(normalizedQuery, controller.signal, scope).then((result) => {
        if (controller.signal.aborted) return
        setRemoteSearch({
          scope,
          query: normalizedQuery,
          status: 'ready',
          items: result.items,
          hasMore: result.hasMore,
          loadingMore: false,
          failure: 'none',
          ...result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor },
        })
      }).catch(() => {
        if (controller.signal.aborted) return
        setRemoteSearch(unloadedSearch(normalizedQuery, scope, 'error'))
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [normalizedQuery, scope, wide, searchSessions, searchAttempt])

  const loadMore = (): void => {
    const { nextCursor, query: batchQuery, scope: batchScope } = remoteSearch
    if (remoteSearch.status !== 'ready' || !remoteSearch.hasMore || nextCursor === undefined || remoteSearch.loadingMore) return
    const controller = new AbortController()
    loadMoreController.current = controller
    setRemoteSearch(prev => ({ ...prev, loadingMore: true, failure: 'none' }))
    searchSessions(batchQuery, controller.signal, batchScope, nextCursor).then((result) => {
      if (controller.signal.aborted) return
      setRemoteSearch((prev) => {
        if (prev.nextCursor !== nextCursor || prev.query !== batchQuery || prev.scope !== batchScope) return prev
        return {
          scope: batchScope,
          query: batchQuery,
          status: 'ready',
          items: [...prev.items, ...result.items],
          hasMore: result.hasMore,
          loadingMore: false,
          failure: 'none',
          ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
        }
      })
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return
      setRemoteSearch((prev) => {
        if (prev.nextCursor !== nextCursor || prev.query !== batchQuery || prev.scope !== batchScope) return prev
        return { ...prev, loadingMore: false, failure: error instanceof SearchRefused ? 'restart' : 'retry' }
      })
    })
  }

  // Rename dialog (browser-owned so it outlives row unmounts during collapse).
  const [renameTarget, setRenameTarget] = useState<{ workspaceId: WorkspaceId; currentTitle: string } | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  const renameTrimmed = renameDraft.trim()
  const renameDuplicate = renameTarget !== null && renameTrimmed !== '' && renameTrimmed !== renameTarget.currentTitle
    && workspaces.some(w => w.title === renameTrimmed)
  const renameBlocked = renaming || renameTrimmed === ''
    || renameTarget === null || renameTrimmed === renameTarget.currentTitle || renameDuplicate
  const closeRename = () => {
    if (renaming) return
    setRenameTarget(null)
    setRenameError(null)
  }
  const confirmRename = () => {
    if (renameBlocked) return
    setRenaming(true)
    setRenameError(null)
    renameWorkspace(renameTarget.workspaceId, renameTrimmed).then(() => {
      setRenaming(false)
      setRenameTarget(null)
    }).catch((reason: unknown) => {
      setRenaming(false)
      setRenameError(reason instanceof Error ? reason.message : String(reason))
    })
  }

  // Session rename dialog (same browser-owned pattern as workspace rename;
  // sessions have no client-side name-conflict rule — the host normalizes).
  // Unlike workspace rename, an unchanged title is NOT blocked: confirming
  // the current automatic title is the gesture that pins it.
  const [sessionRenameTarget, setSessionRenameTarget] = useState<{ sessionId: SessionNode['id']; currentTitle: string } | null>(null)
  const [sessionRenameDraft, setSessionRenameDraft] = useState('')
  const [sessionRenaming, setSessionRenaming] = useState(false)
  const [sessionRenameError, setSessionRenameError] = useState<string | null>(null)
  const sessionRenameTrimmed = sessionRenameDraft.trim()
  const sessionRenameBlocked = sessionRenaming || sessionRenameTrimmed === '' || sessionRenameTarget === null
  const closeSessionRename = () => {
    if (sessionRenaming) return
    setSessionRenameTarget(null)
    setSessionRenameError(null)
  }
  const confirmSessionRename = () => {
    if (sessionRenameBlocked) return
    setSessionRenaming(true)
    setSessionRenameError(null)
    renameSession(sessionRenameTarget.sessionId, sessionRenameTrimmed).then(() => {
      setSessionRenaming(false)
      setSessionRenameTarget(null)
    }).catch((reason: unknown) => {
      setSessionRenaming(false)
      setSessionRenameError(reason instanceof Error ? reason.message : String(reason))
    })
  }
  const onSessionRename = (sessionId: SessionNode['id'], currentTitle: string) => {
    setSessionRenameTarget({ sessionId, currentTitle })
    setSessionRenameDraft(currentTitle)
    setSessionRenameError(null)
  }

  // Archive is dialog-free for a quiet session: not destructive (the log and
  // the accounting slot remain), so the menu action commits directly and the
  // row disappears when the archive-set echo lands. A SESSION_ACTIVE refusal
  // is the confirmation: it opens the stop-and-archive dialog listing the
  // host's answer, and confirming retries with stopActivity. Any other
  // rejection surfaces as an inline alert and the row stays until a
  // successful retry clears it.
  const [sessionArchiveError, setSessionArchiveError] = useState<string | null>(null)
  const [archiveActiveTarget, setArchiveActiveTarget] = useState<{
    sessionId: SessionNode['id']
    activities: readonly { kind: string; items?: { id: string; label?: string }[] }[]
  } | null>(null)
  const [archiveActiveBusy, setArchiveActiveBusy] = useState(false)
  const onSessionArchive = (sessionId: SessionNode['id']) => {
    setSessionArchiveError(null)
    archiveSession(sessionId).catch((reason: unknown) => {
      if (reason instanceof SessionArchiveActiveError) {
        setArchiveActiveTarget({ sessionId: reason.sessionId, activities: reason.activities })
        return
      }
      setSessionArchiveError(reason instanceof Error ? reason.message : String(reason))
    })
  }
  // An application shortcut names a gesture; the browser opens the same
  // dialog or list its own controls open and takes the request at once.
  const requested = useBrowserRequest(request => request)
  useEffect(() => {
    if (requested === null) return
    clearBrowserRequest()
    if (requested.kind === 'focusSearch') {
      expandSidebar()
      setSearchExpanded(true)
      setSearchOnExpand(true)
      return
    }
    if (requested.kind === 'addWorkspace') {
      if (!directoryFlowAvailable) return
      expandSidebar()
      setWsPickerOpen(true)
      return
    }
    if (requested.kind === 'renameSession') {
      const summary = sessionList.byId[requested.sessionId]
      if (summary !== undefined) onSessionRename(summary.id, summary.displayTitle)
      return
    }
    if (requested.kind === 'archiveSession') {
      onSessionArchive(requested.sessionId)
      return
    }
    const rows = renderedRows.current
    const index = current === undefined ? -1 : rows.indexOf(current)
    const adjacent = index < 0 ? undefined : rows[index + requested.direction]
    if (adjacent !== undefined) open(adjacent)
  }, [
    clearBrowserRequest, current, directoryFlowAvailable, expandSidebar, onSessionArchive, onSessionRename, open, requested,
    sessionList.byId,
  ])
  // Archive-all is the Workspace menu's counterpart of the row archive:
  // every member goes in one Host write, so a refusal reports how many
  // members still run and leaves every row in place. Like the batch picker,
  // it never stops work for a Workspace: stopping stays a per-session choice.
  const onArchiveAllSessions = (workspaceId: WorkspaceId) => {
    setSessionArchiveError(null)
    archiveAllSessions(workspaceId).catch((reason: unknown) => {
      if (reason instanceof WorkspaceSessionsActiveError) {
        setSessionArchiveError(t('menu.archiveAllSessionsActive', { n: reason.sessions.length }))
        return
      }
      setSessionArchiveError(reason instanceof Error ? reason.message : String(reason))
    })
  }
  const closeArchiveActive = () => {
    if (archiveActiveBusy) return
    setArchiveActiveTarget(null)
  }
  const confirmArchiveActive = () => {
    /* v8 ignore next -- the Modal is absent without a target and its button is disabled while busy. */
    if (archiveActiveBusy || archiveActiveTarget === null) return
    setArchiveActiveBusy(true)
    archiveSession(archiveActiveTarget.sessionId, { stopActivity: true })
      .then(() => { setArchiveActiveTarget(null) })
      .catch((reason: unknown) => {
        setSessionArchiveError(reason instanceof Error ? reason.message : String(reason))
        setArchiveActiveTarget(null)
      })
      .finally(() => { setArchiveActiveBusy(false) })
  }
  // Pinning is dialog-free: the row jumps to the head of its section, and
  // unpinning restores its kept slot; failures surface through the same
  // inline alert as archive.
  const onSessionPinToggle = (sessionId: SessionNode['id'], pinned: boolean) => {
    setSessionArchiveError(null)
    const request = pinned ? unpinSession(sessionId) : pinSession(sessionId)
    request.catch((reason: unknown) => {
      setSessionArchiveError(reason instanceof Error ? reason.message : String(reason))
    })
  }

  // Delete dialog is separate from the row so a successful removal can
  // unmount that row without tearing down the in-flight confirmation state.
  const [deleteTarget, setDeleteTarget] = useState<{ workspaceId: WorkspaceId; title: string } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteCommittedId, setDeleteCommittedId] = useState<WorkspaceId | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  useEffect(() => {
    if (deleteCommittedId === null
      || workspaces.some(workspace => workspace.workspaceId === deleteCommittedId)) return
    setDeleting(false)
    setDeleteCommittedId(null)
    setDeleteTarget(null)
  }, [deleteCommittedId, workspaces])
  const closeDelete = () => {
    if (deleting) return
    setDeleteTarget(null)
    setDeleteError(null)
  }
  const confirmDelete = () => {
    /* v8 ignore next -- the Modal is absent without a target and its button is disabled while deleting. */
    if (deleting || deleteTarget === null) return
    setDeleting(true)
    setDeleteCommittedId(null)
    setDeleteError(null)
    deleteWorkspace(deleteTarget.workspaceId).then(() => {
      // Keep the confirmation pending until this component has rendered the
      // committed list projection without the deleted id. Closing earlier
      // exposes one stale React frame to the next Create Workspace gesture.
      setDeleteCommittedId(deleteTarget.workspaceId)
    }).catch((reason: unknown) => {
      setDeleting(false)
      setDeleteError(reason instanceof Error ? reason.message : String(reason))
    })
  }

  return (
    <div className={clsx(css.root, !wide && css.rail)}>
      <ReadingBridge
        key={useSessionReading === undefined ? 'session-reading-absent' : 'session-reading-present'}
        hook={useSessionReading}
        report={setReading}
      />
      {renderSlot('sidebar.workspaces.machine', { wide })}
      <div className={css.sectionHeader}>
        {wide && !archiveMode && !batchArchiveMode && (
          <span className={clsx(css.sectionLabel, css.wide, searchExpanded && css.sectionLabelHidden)}>
            {groupBy === 'flat' ? t('section.sessions') : t('section.workspaces')}
          </span>
        )}
        {wide && archiveMode && <span className={css.sectionLabel}>{t('archive.title')}</span>}
        {wide && batchArchiveMode && <span className={css.sectionLabel}>{t('batchArchive.title')}</span>}
        {wide && !archiveMode && !batchArchiveMode && (
          <div className={clsx(css.searchSlot, searchExpanded && css.searchSlotExpanded)}>
            <div
              ref={searchRoot}
              className={clsx(css.search, searchExpanded && css.searchExpanded)}
              onClick={() => {
                setWsPickerOpen(false)
                setSearchExpanded(true)
                searchInput.current?.focus()
              }}
            >
              <Tooltip label={t('search')} side="bottom" delayMs={500} disabled={searchExpanded}>
                <button
                  type="button"
                  className={css.searchButton}
                  aria-label={t('search.sessions.aria')}
                  aria-expanded={searchExpanded}
                  onClick={() => {
                    setWsPickerOpen(false)
                    setSearchExpanded(true)
                  }}
                >
                  <IconSearchOutline16 size={searchExpanded ? 11 : 14} />
                </button>
              </Tooltip>
              <input
                ref={searchInput}
                className={css.searchInput}
                type="text"
                placeholder={t('search.placeholder')}
                maxLength={SEARCH_QUERY_MAX_CODE_UNITS}
                value={query}
                tabIndex={searchExpanded ? 0 : -1}
                onChange={(e) => { setQuery(sanitizeSearchQuery(e.target.value)) }}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape') return
                  setQuery('')
                  setScope('messages')
                  setSearchExpanded(false)
                }}
              />
              {searchExpanded && (
                <select
                  className={css.searchScope}
                  aria-label={t('search.scope')}
                  value={scope}
                  onClick={(event) => { event.stopPropagation() }}
                  onChange={(event) => { setScope(event.target.value as SessionSearchScope) }}
                >
                  {(['messages', 'calls', 'results', 'all'] as const).map(value => (
                    <option key={value} value={value}>{t(`search.scope.${value}`)}</option>
                  ))}
                </select>
              )}
              {searchExpanded && (
                <button
                  type="button"
                  className={css.clearButton}
                  aria-label={t('search.clear')}
                  onClick={(e) => {
                    e.stopPropagation()
                    setQuery('')
                    setScope('messages')
                    setSearchExpanded(false)
                  }}
                >
                  <IconCloseFill14 />
                </button>
              )}
            </div>
          </div>
        )}
        <div className={clsx(css.headerActions, wide && searchExpanded && css.headerActionsHidden)}>
          {wide && !archiveMode && !batchArchiveMode && (
            <ViewOptionsMenu
              groupBy={groupBy}
              orderBy={orderBy}
              onGroupPick={(mode) => { actions.setGroupBy(mode) }}
              onOrderPick={(mode) => { actions.setOrderBy(mode) }}
              t={t}
            />
          )}
          {/* Adding is the button's one action, so a composition with no
              picking affordance has nothing to offer here: the region hides the
              button rather than leaving a dead one in the header. */}
          {!archiveMode && !batchArchiveMode && directoryFlowAvailable && (
            <Tooltip label={t('workspace.add')} side="bottom" delayMs={500}>
              <button
                ref={wsPlusRef}
                type="button"
                className={css.iconButton}
                aria-label={t('workspace.add')}
                onClick={() => {
                  setWsPickerOpen(v => !v)
                }}
              >
                <IconProjectAddOutline16 size={wide ? 16 : 18} />
              </button>
            </Tooltip>
          )}
          {/* Batch picker: archives checked sessions in place. Hidden inside
              the archive viewer; the archive-view toggle hides while the
              picker owns the body. */}
          {!archiveMode && (
            <Tooltip label={batchArchiveMode ? t('archive.close') : t('batchArchive.open')} side="bottom" delayMs={500}>
              <button
                type="button"
                className={css.iconButton}
                aria-label={batchArchiveMode ? t('archive.close') : t('batchArchive.open')}
                aria-pressed={batchArchiveMode}
                onClick={() => {
                  if (!batchArchiveMode && !wide) expandSidebar()
                  setBatchArchiveMode(value => !value)
                }}
              >
                {batchArchiveMode ? <IconCloseFill14 /> : <ArchiveIcon />}
              </button>
            </Tooltip>
          )}
          {!batchArchiveMode && (
            <Tooltip label={archiveMode ? t('archive.close') : t('archive.open')} side="bottom" delayMs={500}>
              <button
                type="button"
                className={css.iconButton}
                aria-label={archiveMode ? t('archive.close') : t('archive.open')}
                aria-pressed={archiveMode}
                onClick={() => {
                  if (!archiveMode && !wide) expandSidebar()
                  setArchiveMode(value => !value)
                }}
              >
                {archiveMode ? <IconCloseFill14 /> : <IconTrashOutline16 />}
              </button>
            </Tooltip>
          )}
        </div>
        {/* Add flow + its error dialog (same package — direct composition). */}
        <WorkspacePickFlow
          t={t}
          open={wsPickerOpen}
          anchorRef={wsPlusRef}
          useWorkspaces={useWorkspaces}
          createWorkspace={createWorkspace}
          useDirectoryFlow={useDirectoryFlow}
          renderDirectoryFlow={owner => renderSlot('sidebar.workspaces.directoryFlow', owner)}
          addOnly
          side="right"
          onPick={(workspaceId) => {
            setWsPickerOpen(false)
            startSession(workspaceId)
          }}
          onClose={() => { setWsPickerOpen(false) }}
        />
      </div>

      {/* The collapsed rail keeps search as its own 36px control. */}
      {!wide && <div className={css.search}>
        <Tooltip label={t('search')}>
          <button
            type="button"
            className={css.searchButton}
            aria-label={t('search.sessions.aria')}
            onClick={() => {
              setSearchExpanded(true)
              setSearchOnExpand(true)
              expandSidebar()
            }}
          >
            <IconSearchOutline16 size={18} />
          </button>
        </Tooltip>
      </div>}

      {/* Always-mounted seat keeps the region's flex slot while the list
          itself is wide-only. */}
      <div className={css.listArea}>
        {wide && searchExpanded && (scope === 'calls' || scope === 'all') && (
          <div className={css.searchStatus}>{t('search.callsHint')}</div>
        )}
        {wide && !archiveMode && !batchArchiveMode && sessionArchiveError !== null && (
          <div className={css.renameError} role="alert">{sessionArchiveError}</div>
        )}
        {wide && (archiveMode
          ? (
            <ArchivePanel
              items={archivedItems}
              currentId={sessionList.current}
              openArchive={openArchive}
              loadArchiveOlder={loadArchiveOlder}
              unarchiveSession={unarchiveSession}
              deleteSession={deleteSession}
              t={t}
            />
          )
          : batchArchiveMode
            ? (
              <BatchArchivePanel
                items={batchArchiveItems}
                archiveSession={archiveSession}
                t={t}
              />
            )
            : normalizedQuery !== ''
              ? (
                <SearchResults
                  useSessions={useSessions}
                  open={open}
                  workspaces={workspaces}
                  archivedSessionIds={archivedSessionIds}
                  query={normalizedQuery}
                  scope={scope}
                  useTextMask={useTextMask}
                  remote={remoteSearch}
                  resultLimit={searchResultLimit}
                  loadMore={loadMore}
                  restartSearch={restartSearch}
                  reading={readingFace}
                  t={t}
                />
              )
              : groupBy === 'flat'
                ? (
                  <FlatList
                    useSessions={useSessions} open={open} forkSession={forkSession}
                    onSessionRename={onSessionRename} onSessionArchive={onSessionArchive}
                    onSessionPinToggle={onSessionPinToggle}
                    archivedSessionIds={archivedSessionIds}
                    pinnedSessionIds={pinnedSessionIds}
                    orderBy={orderBy}
                    sessionOrderByAccount={sessionOrderByAccount}
                    sessionUpdatedAtByAccount={sessionUpdatedAtByAccount}
                    syncSessionOrderAccount={actions.syncSessionOrderAccount}
                    setSessionOrder={actions.setSessionOrder}
                    reading={readingFace}
                    onRowsRendered={onRowsRendered}
                    t={t}
                  />
                )
                : (
                  <SessionTree
                    useSessions={useSessions}
                    onSessionRename={onSessionRename}
                    onSessionArchive={onSessionArchive}
                    onArchiveAllSessions={onArchiveAllSessions}
                    onSessionPinToggle={onSessionPinToggle}
                    forkSession={forkSession}
                    workspaces={workspaces}
                    pinnedSessionIds={pinnedSessionIds}
                    reading={readingFace}
                    onRowsRendered={onRowsRendered}
                    groupExpansion={groupExpansion}
                    setGroupExpanded={actions.setGroupExpanded}
                    sessionOrderByAccount={sessionOrderByAccount}
                    sessionUpdatedAtByAccount={sessionUpdatedAtByAccount}
                    syncSessionOrderAccount={actions.syncSessionOrderAccount}
                    setSessionOrder={actions.setSessionOrder}
                    archivedSessionIds={archivedSessionIds}
                    startSession={startSession}
                    open={open}
                    insertWorkspaceBefore={insertWorkspaceBefore}
                    insertSessionBefore={insertSessionBefore}
                    orderBy={orderBy}
                    t={t}
                    onRenameRequest={(workspaceId, currentTitle) => {
                      setRenameTarget({ workspaceId, currentTitle })
                      setRenameDraft(currentTitle)
                      setRenameError(null)
                    }}
                    onDeleteRequest={(workspaceId, title) => {
                      setDeleteTarget({ workspaceId, title })
                      setDeleteError(null)
                    }}
                  />
                ))}
      </div>

      <Modal
        open={archiveActiveTarget !== null}
        onClose={closeArchiveActive}
        closeLabel={t('close')}
        title={t('archiveActive.title')}
        footer={(
          <>
            <Button variant="outline" disabled={archiveActiveBusy} onClick={closeArchiveActive}>
              {t('archiveActive.cancel')}
            </Button>
            <Button variant="primary" disabled={archiveActiveBusy} onClick={confirmArchiveActive}>
              {t('archiveActive.confirm')}
            </Button>
          </>
        )}
      >
        <p className={css.deleteConfirmText}>{t('archiveActive.body')}</p>
        <ul className={css.archiveActivityList}>
          {archiveActiveTarget?.activities.map((activity, index) => {
            // Every key below exists in the locale dict; the cast only widens
            // the host's opaque family vocabulary back into that fixed set.
            const labelKey = (ARCHIVE_ACTIVITY_FAMILY_LABEL_KEYS as Record<string, string | undefined>)[activity.kind]
              ?? 'archiveActive.family.other'
            const items = activity.items ?? []
            return (
              <li key={`${activity.kind}:${index}`}>
                <span className={css.deleteConfirmText}>{t(labelKey as Parameters<typeof t>[0])}</span>
                {items.length > 0 && (
                  <ul className={css.archiveActivityItems}>
                    {items.map(item => (
                      <li key={item.id}>{item.label === undefined ? item.id : `${item.label} (${item.id})`}</li>
                    ))}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      </Modal>

      <Modal
        open={renameTarget !== null}
        onClose={closeRename}
        closeLabel={t('close')}
        title={t('rename.workspace.title')}
        footer={(
          <>
            <Button variant="outline" disabled={renaming} onClick={closeRename}>{t('cancel')}</Button>
            <Button variant="primary" disabled={renameBlocked} onClick={confirmRename}>{t('rename')}</Button>
          </>
        )}
      >
        <input
          className={css.renameInput}
          value={renameDraft}
          aria-label={t('field.workspaceName')}
          autoFocus
          disabled={renaming}
          onFocus={(e) => { e.target.select() }}
          onChange={(e) => { setRenameDraft(e.target.value); setRenameError(null) }}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => { composingRef.current = false }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !composingRef.current) {
              e.preventDefault()
              confirmRename()
            }
          }}
        />
        {renameDuplicate && (
          <div className={css.renameError} role="alert">{t('conflict.named', { name: renameTrimmed })}</div>
        )}
        {renameError !== null && <div className={css.renameError} role="alert">{renameError}</div>}
      </Modal>

      <Modal
        open={sessionRenameTarget !== null}
        onClose={closeSessionRename}
        closeLabel={t('close')}
        title={t('rename.session.title')}
        footer={(
          <>
            <Button variant="outline" disabled={sessionRenaming} onClick={closeSessionRename}>{t('cancel')}</Button>
            <Button variant="primary" disabled={sessionRenameBlocked} onClick={confirmSessionRename}>{t('rename')}</Button>
          </>
        )}
      >
        <input
          className={css.renameInput}
          value={sessionRenameDraft}
          aria-label={t('field.sessionName')}
          autoFocus
          disabled={sessionRenaming}
          onFocus={(e) => { e.target.select() }}
          onChange={(e) => { setSessionRenameDraft(e.target.value); setSessionRenameError(null) }}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => { composingRef.current = false }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !composingRef.current) {
              e.preventDefault()
              confirmSessionRename()
            }
          }}
        />
        {sessionRenameError !== null && <div className={css.renameError} role="alert">{sessionRenameError}</div>}
      </Modal>
      <Modal
        open={deleteTarget !== null}
        onClose={closeDelete}
        closeLabel={t('close')}
        title={t('delete.workspace')}
        {...deleteTarget === null
          ? {}
          : { description: t('delete.desc', { name: deleteTarget.title }) }}
        footer={(
          <>
            <Button variant="outline" disabled={deleting} onClick={closeDelete}>{t('cancel')}</Button>
            <Button
              variant="outline"
              className={css.deleteAction}
              disabled={deleting}
              onClick={confirmDelete}
            >
              {t('delete.workspace')}
            </Button>
          </>
        )}
      >
        {deleting && <div className={css.deleteStatus} role="status">{t('delete.pending')}</div>}
        {deleteError !== null && <div className={css.renameError} role="alert">{deleteError}</div>}
      </Modal>
    </div>
  )
}
