/** Editor-occupant seat plus the dirty-document guard of the document view. */
import { useCallback } from 'react'
import type { ReactNode } from 'react'
import type { PreviewDocumentOwnerProps, WorkspaceDocumentProps } from './contract/slots.ts'
import type { WorkbenchTab } from './stores.ts'
import type { EditorSeat } from './WorkbenchPreview.tsx'
import { fileTabId } from './workbench-tab.ts'

type WorkbenchTranslate = WorkspaceDocumentProps['t']

/** Editor-occupant seat plus the dirty-document guard of the document view. */
export interface PreviewDocumentGuard {
  /** The seat threaded into the preview; undefined while no Workspace resolves or the hole is unoccupied. */
  seat: EditorSeat | undefined
  /** Whether closing one document may proceed; a dirty document confirms first. */
  confirmPath: (path: string | undefined, title: string) => boolean
  /** Dismiss the document view; a dirty active document confirms first. */
  guardedDismiss: (active: WorkbenchTab | undefined) => void
}

/**
 * Gate every close path behind one confirmation over the Workspace account's
 * unsaved-edit facts. The facts live in the shared store, so they stand while
 * the occupant is unmounted (Preview mode, another tab, a closed document view).
 * @param options - the Workspace account, the hole occupancy and render seat,
 * the unsaved-edit facts with their store action, the post-save re-read, the
 * translator, and the view's dismissal.
 * @returns the editor seat and the two guarded close paths.
 */
export function usePreviewDocumentGuard(options: {
  workspaceId: string | undefined
  occupied: boolean
  renderPreviewDocument: (owner: PreviewDocumentOwnerProps) => ReactNode
  /** Unsaved-edit facts of the Workspace account, keyed by tab id. */
  dirtyTabs: Record<string, true> | undefined
  actions: Pick<WorkspaceDocumentProps['actions'], 'setDocumentDirty'>
  /** Re-read one saved file so the rendered preview shows its saved text. */
  refreshSaved: (path: string) => void
  t: WorkbenchTranslate
  dismiss: () => void
}): PreviewDocumentGuard {
  const { t, dismiss, dirtyTabs, actions, workspaceId } = options
  const isDirty = useCallback((path: string) => dirtyTabs?.[fileTabId(path)] === true, [dirtyTabs])
  const confirmPath = useCallback((path: string | undefined, title: string) => {
    if (path === undefined || !isDirty(path)) return true
    return window.confirm(t('workbench.dirtyConfirm', { name: title }))
  }, [isDirty, t])
  const guardedDismiss = useCallback((active: WorkbenchTab | undefined) => {
    if (active !== undefined && !confirmPath(active.path, active.title)) return
    dismiss()
  }, [confirmPath, dismiss])
  const seat: EditorSeat | undefined = workspaceId === undefined || !options.occupied ? undefined : {
    workspaceId,
    render: owner => options.renderPreviewDocument(owner),
    isDirty,
    onDirtyChange: (path, dirty) => { actions.setDocumentDirty(workspaceId, fileTabId(path), dirty) },
    onSaved: options.refreshSaved,
    onRequestClose: (path, title) => {
      if (!confirmPath(path, title)) return
      dismiss()
    },
  }
  return { seat, confirmPath, guardedDismiss }
}
