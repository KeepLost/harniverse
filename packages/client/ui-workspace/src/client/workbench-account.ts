/**
 * The Workspace account both workbench entries resolve. The current Session
 * names the Workspace (membership first, its cwd second), and the shared
 * workbench store holds that Workspace's viewing account: the tree entry
 * opens documents into it, the document view entry renders them from it.
 */
import type { SessionId, WorkspaceView } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceWorkbenchProps } from './contract/slots.ts'
import type { WorkspaceWorkbenchAccount, WorkbenchTab } from './stores.ts'

/**
 * The Workspace that accounts for one Session: explicit membership first,
 * its cwd second — the resolution every workbench surface agrees on.
 * @param items - the registered Workspaces.
 * @param sessionId - the Session to place.
 * @param sessionCwd - the Session's working directory, when it names one.
 * @returns the accounting Workspace, or undefined when none accounts for the Session.
 */
export function accountingWorkspace(
  items: readonly WorkspaceView[], sessionId: SessionId, sessionCwd: string | undefined,
): WorkspaceView | undefined {
  return items.find(item => item.sessionIds.includes(sessionId)) ?? items.find(item => item.path === sessionCwd)
}

/** The three framework seats the account resolution reads. */
type AccountSeats = Pick<WorkspaceWorkbenchProps, 'useSessions' | 'useWorkspaces' | 'useStore'>

/** One resolved Workspace account: the Workspace, its id, its store account, and the active tab. */
export interface WorkbenchAccount {
  /** Current Session id; undefined while the frame has no current Session. */
  sessionId: SessionId | undefined
  /** The Workspace the current Session belongs to; undefined without a Session or Workspace. */
  workspace: WorkspaceView | undefined
  /** `workspace`'s id, narrowed for store addressing. */
  workspaceId: string | undefined
  /** The Workspace's viewing account; undefined until the tree entry ensured it. */
  account: WorkspaceWorkbenchAccount | undefined
  /** The account's active tab, when one is selected. */
  activeTab: WorkbenchTab | undefined
}

/**
 * Resolve the current Session's Workspace account from the framework seats.
 * @param props - the entry's `useSessions`, `useWorkspaces`, and `useStore` seats.
 * @returns the resolved account.
 */
export function useWorkbenchAccount(props: AccountSeats): WorkbenchAccount {
  const sessionId = props.useSessions((state) => {
    const current = state.current
    return current !== undefined && state.byId[current] !== undefined ? current : undefined
  })
  const sessionCwd = props.useSessions(state => sessionId === undefined ? undefined : state.byId[sessionId]?.cwd)
  const workspace = props.useWorkspaces(state => (
    sessionId === undefined ? undefined : accountingWorkspace(state.items, sessionId, sessionCwd)
  ))
  const workspaceId = workspace?.workspaceId as string | undefined
  const account = props.useStore(state => workspaceId === undefined ? undefined : state.byWorkspace[workspaceId])
  const activeTab = account?.tabs.find(tab => tab.id === account.activeTabId)
  return { sessionId, workspace, workspaceId, account, activeTab }
}
