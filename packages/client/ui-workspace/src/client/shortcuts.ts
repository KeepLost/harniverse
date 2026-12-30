/** Session and Workspace commands over the runtime services and the browser's request channel. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommand, ShortcutCommandId, ShortcutModifier } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import type { WorkspaceBrowserRequest } from './contract/slots.ts'
import { en, zh, type WorkspaceKey } from './locales.ts'

/** A writable snapshot source the browser reads a shortcut gesture from. */
export type BrowserRequestSource = { set(request: WorkspaceBrowserRequest | null): void }

/** Every focus region: these commands own no key a focused editor or terminal uses. */
const ANY_FOCUS: ShortcutCommand['regions'] = ['page', 'editable', 'terminal']

/**
 * The application chord: Alt+Shift on Windows and Linux, Cmd+Option on macOS.
 * @param code - physical key.
 * @returns the three platform defaults.
 */
function chord(code: string): ShortcutCommand['defaults'] {
  const modifiers: readonly ShortcutModifier[] = ['alt', 'shift']
  return { windows: { code, modifiers }, linux: { code, modifiers }, macos: { code, modifiers: ['meta', 'alt'] } }
}

/**
 * Read the current, non-blank Session: a blank New Session has nothing to rename, fork, or archive.
 * @param ctx - client root context over the sessions service.
 * @returns the Session id, or undefined without one.
 */
function currentSession(ctx: Context): { readonly id: NonNullable<ReturnType<Context['sessions']['list']['getSnapshot']>['current']> } | undefined {
  const list = ctx.sessions.list.getSnapshot()
  const current = list.current
  if (current === undefined || list.byId[current]?.blank !== false) return undefined
  return { id: current }
}

/**
 * Register the sidebar commands; the shortcuts service is an optional edge.
 * @param ctx - client root context over the sessions, workspaces, and layout services.
 * @param request - the gesture channel the mounted browser consumes.
 */
export function registerWorkspaceShortcuts(ctx: Context, request: BrowserRequestSource): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: WorkspaceKey) => ({ zh: () => zh[key], en: () => en[key] })
    const ask = (gesture: WorkspaceBrowserRequest): (() => void) => () => { request.set(gesture) }
    const handled = (run: () => void): ShortcutCommand['resolve'] => () => ({ status: 'handled', run })
    const register = (id: string, key: WorkspaceKey, defaults: ShortcutCommand['defaults'], regions: ShortcutCommand['regions'], resolve: ShortcutCommand['resolve']) => {
      scope.effect(() => scope.shortcuts.register({
        id: id as ShortcutCommandId, group: 'session', label: label(key), defaults, regions, resolve,
      }), `ui-workspace: ${id}`)
    }
    register('session.new', 'session.new', chord('KeyN'), ANY_FOCUS, handled(() => { void ctx.workspaces.startSession() }))
    register('session.search', 'search.sessions.aria', chord('KeyK'), ANY_FOCUS, handled(ask({ kind: 'focusSearch' })))
    register('workspace.files', 'shortcut.files', chord('KeyP'), ANY_FOCUS, handled(() => { ctx.layout.openWorkbenchSection('files') }))
    register('workspace.add', 'workspace.add', chord('KeyO'), ANY_FOCUS, handled(ask({ kind: 'addWorkspace' })))
    register('session.rename', 'rename.session.title', chord('KeyR'), ['page', 'editable'], () => {
      const session = currentSession(ctx)
      if (session === undefined) return { status: 'pass' }
      return { status: 'handled', run: () => { request.set({ kind: 'renameSession', sessionId: session.id }) } }
    })
    register('session.fork', 'menu.fork', chord('KeyF'), ['page', 'editable'], () => {
      const session = currentSession(ctx)
      if (session === undefined) return { status: 'pass' }
      return { status: 'handled', run: () => {
        ctx.sessions.fork({ sessionId: session.id, increaseTitle: true })
          .then((childId) => { ctx.sessions.open(childId) })
          .catch(() => {
            // Fork or child-rename failure keeps the current selection.
          })
      } }
    })
    register('session.archive', 'menu.archiveSession', chord('KeyA'), ['page', 'editable'], () => {
      const session = currentSession(ctx)
      if (session === undefined) return { status: 'pass' }
      return { status: 'handled', run: ask({ kind: 'archiveSession', sessionId: session.id }) }
    })
    const arrow = (code: 'ArrowUp' | 'ArrowDown'): ShortcutCommand['defaults'] => ({ windows: { code, modifiers: ['alt'] }, linux: { code, modifiers: ['alt'] }, macos: { code, modifiers: ['alt'] } })
    register('session.previous', 'shortcut.previous', arrow('ArrowUp'), ['page'], handled(ask({ kind: 'adjacentSession', direction: -1 })))
    register('session.next', 'shortcut.next', arrow('ArrowDown'), ['page'], handled(ask({ kind: 'adjacentSession', direction: 1 })))
  })
}
