/** Layout commands over the panel-action face the visible controls use. */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: pulls the ctx.shortcuts Context merge and the command types.
import type { ShortcutCommand, ShortcutCommandId, ShortcutModifier } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ILayout } from './service.ts'
import { en, zh } from './locales.ts'

/**
 * The application chord: Alt+Shift on Windows and Linux, Cmd+Option on macOS.
 * @param code - physical key.
 * @param mac - macOS modifiers; the two-letter chord unless an Apple menu owns it.
 * @returns the three platform defaults.
 */
function chord(code: string, mac: readonly ShortcutModifier[] = ['meta', 'alt']): ShortcutCommand['defaults'] {
  return { windows: { code, modifiers: ['alt', 'shift'] }, linux: { code, modifiers: ['alt', 'shift'] }, macos: { code, modifiers: mac } }
}

/**
 * Register the sidebar and workbench toggles; the shortcuts service is an optional edge.
 * @param ctx - client root context.
 * @param layout - the provided panel-action face.
 */
export function registerLayoutShortcuts(ctx: Context, layout: ILayout): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: 'shortcut.sidebarToggle' | 'shortcut.workbenchToggle') => ({ zh: () => zh[key], en: () => en[key] })
    const register = (id: string, key: 'shortcut.sidebarToggle' | 'shortcut.workbenchToggle', code: string, run: () => void) => {
      scope.effect(() => scope.shortcuts.register({
        id: id as ShortcutCommandId, group: 'workspace', label: label(key), defaults: chord(code),
        regions: ['page', 'editable', 'terminal'], resolve: () => ({ status: 'handled', run }),
      }), `ui-layout: ${id}`)
    }
    register('sidebar.left.toggle', 'shortcut.sidebarToggle', 'KeyB', () => { layout.toggleSidebar() })
    register('workbench.toggle', 'shortcut.workbenchToggle', 'KeyW', () => { layout.toggleWorkbench() })
  })
}
