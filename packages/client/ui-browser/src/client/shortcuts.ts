/** Browser command over the panel controller and the shared workbench column. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommand, ShortcutCommandId, ShortcutModifier } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { BrowserPanelController } from './controller.ts'
import { en, zh, type BrowserKey } from './locales.ts'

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
 * Register the new-tab command; the shortcuts service is an optional edge.
 * @param ctx - client root context over the layout and sessions services.
 * @param controller - the plugin-lifetime panel controller.
 */
export function registerBrowserShortcuts(ctx: Context, controller: BrowserPanelController): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: BrowserKey) => ({ zh: () => zh[key], en: () => en[key] })
    scope.effect(() => scope.shortcuts.register({
      id: 'browser.newTab' as ShortcutCommandId, group: 'workspace', order: 10, label: label('tabs.new'), defaults: chord('KeyT'),
      regions: ['page', 'editable', 'terminal'], resolve: () => ({ status: 'handled', run: () => {
        controller.bindSession(ctx.sessions.list.getSnapshot().current)
        ctx.layout.openWorkbenchSection('browser')
        controller.create()
      } }),
    }), 'ui-browser: browser.newTab')
  })
}
