/** Read-or-unread command over the ledger mirror's manual mark. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommand, ShortcutCommandId, ShortcutModifier } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { SessionReadingController } from './controller.ts'
import { en, zh, type SessionReadingKey } from './locales.ts'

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
 * Register the toggle; the shortcuts service is an optional edge. Like the row menu, the
 * mark flips the current Session's state: an unread row is marked read, anything else unread.
 * @param ctx - client root context over the sessions service.
 * @param controller - the ledger mirror carrying the manual mark.
 */
export function registerReadingShortcuts(ctx: Context, controller: SessionReadingController): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: SessionReadingKey) => ({ zh: () => zh[key], en: () => en[key] })
    scope.effect(() => scope.shortcuts.register({
      id: 'session.toggleRead' as ShortcutCommandId, group: 'management', order: 10, label: label('shortcut.toggleRead'),
      defaults: chord('KeyU'), regions: ['page', 'editable'],
      resolve: () => {
        const current = ctx.sessions.list.getSnapshot().current
        if (current === undefined) return { status: 'pass' }
        const unread = controller.getSnapshot().unread[current] !== undefined
        return { status: 'handled', run: () => { controller.mark(current, unread ? 'read' : 'unread') } }
      },
    }), 'session-reading: session.toggleRead')
  })
}
