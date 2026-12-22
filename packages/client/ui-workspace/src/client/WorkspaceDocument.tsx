/**
 * The workbench's document surface: the document the Files section's tab row
 * selects, rendered beside the workspace directory in a wide column or in
 * place of it in a narrow one. The workbench entry hands it the resolved
 * Workspace account, the editor seat, and the close paths, so the tab row,
 * the close confirmation, and the document agree on one account.
 */
import { useCallback } from 'react'
import { resolveWorkspacePath } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceWorkbenchProps } from './contract/slots.ts'
import { previewType } from './preview-kind.ts'
import { useRequestFence } from './use-request-fence.ts'
import { basename, fileTabId } from './workbench-tab.ts'
import { WorkbenchPreview, type EditorSeat } from './WorkbenchPreview.tsx'
import type { WorkbenchTab, WorkspaceWorkbenchAccount } from './stores.ts'

/** Props of the document surface the workbench entry renders inside its Files section. */
export interface WorkspaceDocumentProps {
  workspace: WorkspaceView
  /** `workspace`'s id, narrowed for store addressing. */
  workspaceId: string
  account: WorkspaceWorkbenchAccount
  /** The account's active tab; the surface renders only while one is selected. */
  activeTab: WorkbenchTab
  actions: WorkspaceWorkbenchProps['actions']
  readFile: WorkspaceWorkbenchProps['readFile']
  openPath: WorkspaceWorkbenchProps['openPath']
  /** Whether the connected Host can open paths with a native application. */
  canOpenPath: boolean
  /** Editor-occupant wiring; absent keeps every family on its read-only renderer. */
  editor?: EditorSeat
  /** Close the showing document's tab; a dirty document confirms first. */
  onClose: () => void
  /** Dismiss the showing document on Escape; absent leaves the key to the shell. */
  onDismiss: (() => void) | undefined
  /** Whether the directory stands in for the document, as in a narrow column; the surface stays mounted. */
  hidden: boolean
  t: WorkspaceWorkbenchProps['t']
}

/**
 * Render the active document of the handed Workspace account.
 * @param props - the resolved account, the document callbacks, the editor seat, and locale.
 * @returns the document surface.
 */
export function WorkspaceDocument(props: WorkspaceDocumentProps) {
  const { workspace, workspaceId, account, activeTab, actions } = props
  const runRequest = useRequestFence(workspaceId)
  const openExternal = useCallback((relativePath: string) => {
    // Open failures are non-fatal diagnostics; the document stays usable.
    void props.openPath(resolveWorkspacePath(workspace.path, relativePath)).catch((error: unknown) => {
      console.warn('open in default application failed:', error)
    })
  }, [props.openPath, workspace])

  // "Reopen with encoding": re-reads the active text tab with an explicit
  // encoding (or re-detects), keeping the tab identity so the tab row does
  // not move.
  const reopenWithEncoding = useCallback((entryPath: string, encoding: string | undefined) => {
    const id = fileTabId(entryPath)
    const descriptor = previewType(entryPath)
    const pending: WorkbenchTab = {
      id, path: entryPath, title: basename(entryPath), kind: descriptor.kind, loading: true,
      ...(descriptor.language === undefined ? {} : { language: descriptor.language }),
      ...(encoding === undefined ? {} : { encoding, encodingSource: 'explicit' as const }),
    }
    actions.openTab(workspaceId, pending)
    runRequest(
      signal => props.readFile(workspace.workspaceId, entryPath, encoding === undefined ? undefined : { encoding }, signal),
      (value) => {
        actions.updateTab(workspaceId, {
          ...pending, content: value.content, bytes: value.bytes, truncated: value.truncated, loading: false,
          encoding: value.encoding, encodingSource: value.encodingSource, bom: value.bom, eol: value.eol,
        })
      },
      (error) => { actions.updateTab(workspaceId, { ...pending, loading: false, error }) },
      `tab:${id}`,
    )
  }, [actions, props.readFile, runRequest, workspace, workspaceId])

  const activeMode = account.previewMode[activeTab.id]
  const openExternalAction = props.canOpenPath && activeTab.kind !== 'diff' && !activeTab.loading
    && activeTab.error === undefined
    ? () => { openExternal(activeTab.path) }
    : undefined
  return (
    <WorkbenchPreview
      tab={activeTab}
      hidden={props.hidden}
      {...(openExternalAction === undefined ? {} : { onOpenExternal: openExternalAction })}
      onClose={props.onClose}
      {...(props.onDismiss === undefined ? {} : { onDismiss: props.onDismiss })}
      onReopenEncoding={reopenWithEncoding}
      mode={activeMode}
      onModeChange={(tabId, mode) => { actions.setPreviewMode(workspaceId, tabId, mode) }}
      {...(props.editor === undefined ? {} : { editor: props.editor })}
      t={props.t}
    />
  )
}
