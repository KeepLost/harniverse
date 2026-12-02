/**
 * The workbench's document view: a `center.view` entry rendering the
 * Workspace's open documents in the center column, left of the workbench's
 * navigation column. It shares the workbench store with the tree entry, so
 * the file the tree opens is the document this view shows; dismissing the
 * surface or closing its last tab hands the column back to the conversation.
 */
import { useCallback, useEffect } from 'react'
import { resolveWorkspacePath } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceDocumentProps } from './contract/slots.ts'
import { previewType } from './preview-kind.ts'
import { usePreviewDocumentGuard } from './preview-document-guard.ts'
import { useRequestFence } from './use-request-fence.ts'
import { basename, fileTabId, readTab } from './workbench-tab.ts'
import { useWorkbenchAccount } from './workbench-account.ts'
import { WorkbenchPreview } from './WorkbenchPreview.tsx'
import type { WorkbenchTab } from './stores.ts'

/**
 * Render the open documents of the current Session's Workspace.
 * @param props - the center-view owner share, the shared workbench store, the document callbacks, and locale.
 * @returns the document surface, or nothing while no Workspace resolves.
 */
export function WorkspaceDocument(props: WorkspaceDocumentProps) {
  const { workspace, workspaceId, account, activeTab } = useWorkbenchAccount(props)
  const runRequest = useRequestFence(workspaceId)
  // The tree entry owns the account's lifecycle; without a document the view
  // is chrome over nothing, so it hands the column back.
  const tabCount = account?.tabs.length ?? 0
  useEffect(() => {
    if (tabCount === 0) props.closeDocument()
  }, [props.closeDocument, tabCount])
  const canOpenPath = props.useCanOpenPath(capable => capable)
  const documentOccupied = props.usePreviewDocumentOccupied(occupied => occupied)
  const openExternal = useCallback((relativePath: string) => {
    /* v8 ignore next -- the action renders only after a Workspace account resolves. */
    if (workspace === undefined) return
    // Open failures are non-fatal diagnostics; the document stays usable.
    void props.openPath(resolveWorkspacePath(workspace.path, relativePath)).catch((error: unknown) => {
      console.warn('open in default application failed:', error)
    })
  }, [props.openPath, workspace])

  // Re-read a file the editor just saved so the rendered preview shows the
  // saved text. Silent: the tab never enters the loading state, so the open
  // editor and the tab strip do not flash.
  const refreshSaved = useCallback((entryPath: string) => {
    /* v8 ignore next -- the editor occupant renders only after a Workspace account resolves. */
    if (workspaceId === undefined || workspace === undefined) return
    runRequest(
      signal => props.readFile(workspace.workspaceId, entryPath, undefined, signal),
      (value) => { props.actions.updateTab(workspaceId, readTab(entryPath, value)) },
      (error) => { console.warn('refresh after save failed:', error) },
      `tab:${fileTabId(entryPath)}`,
    )
  }, [props.actions, props.readFile, runRequest, workspace, workspaceId])

  // "Reopen with encoding": re-reads the active text tab with an explicit
  // encoding (or re-detects), keeping the tab identity so the view does not move.
  const reopenWithEncoding = useCallback((entryPath: string, encoding: string | undefined) => {
    /* v8 ignore next -- the selector renders only after a Workspace account resolves. */
    if (workspaceId === undefined || workspace === undefined) return
    const id = fileTabId(entryPath)
    const descriptor = previewType(entryPath)
    const pending: WorkbenchTab = {
      id, path: entryPath, title: basename(entryPath), kind: descriptor.kind, loading: true,
      ...(descriptor.language === undefined ? {} : { language: descriptor.language }),
      ...(encoding === undefined ? {} : { encoding, encodingSource: 'explicit' as const }),
    }
    props.actions.openTab(workspaceId, pending)
    runRequest(
      signal => props.readFile(workspace.workspaceId, entryPath, encoding === undefined ? undefined : { encoding }, signal),
      (value) => {
        props.actions.updateTab(workspaceId, {
          ...pending, content: value.content, bytes: value.bytes, truncated: value.truncated, loading: false,
          encoding: value.encoding, encodingSource: value.encodingSource, bom: value.bom, eol: value.eol,
        })
      },
      (error) => { props.actions.updateTab(workspaceId, { ...pending, loading: false, error }) },
      `tab:${id}`,
    )
  }, [props.actions, props.readFile, runRequest, workspace, workspaceId])

  const activeMode = activeTab === undefined ? undefined : account?.previewMode[activeTab.id]
  const openExternalAction = canOpenPath && activeTab !== undefined && activeTab.kind !== 'diff' && !activeTab.loading
    && activeTab.error === undefined
    ? () => { openExternal(activeTab.path) }
    : undefined
  const documentGuard = usePreviewDocumentGuard({
    workspaceId,
    occupied: documentOccupied,
    renderPreviewDocument: owner => props.renderSlot('workbench.preview.document', owner),
    dirtyTabs: account?.documentDirty,
    actions: props.actions,
    refreshSaved,
    t: props.t,
    dismiss: props.closeDocument,
  })
  if (workspaceId === undefined || account === undefined) return null
  return (
    <WorkbenchPreview
      tabs={account.tabs}
      activeTabId={account.activeTabId}
      {...(activeTab?.path === undefined ? {} : { focusReturnPath: activeTab.path })}
      {...(openExternalAction === undefined ? {} : { onOpenExternal: openExternalAction })}
      workbenchOpen={props.workbenchOpen}
      onToggleWorkbench={() => { props.setWorkbenchOpen(!props.workbenchOpen) }}
      t={props.t}
      onSelect={(id) => { props.actions.selectTab(workspaceId, id) }}
      onClose={(id) => {
        const closing = account.tabs.find(tab => tab.id === id)
        /* v8 ignore next -- the close control renders only for a tab of this account, so the lookup always resolves. */
        const title = closing?.title ?? id
        if (!documentGuard.confirmPath(closing?.path, title)) return
        props.actions.closeTab(workspaceId, id)
      }}
      onDismiss={() => { documentGuard.guardedDismiss(activeTab) }}
      onReopenEncoding={reopenWithEncoding}
      mode={activeMode}
      onModeChange={(tabId, mode) => { props.actions.setPreviewMode(workspaceId, tabId, mode) }}
      {...(documentGuard.seat === undefined ? {} : { editor: documentGuard.seat })}
    />
  )
}
