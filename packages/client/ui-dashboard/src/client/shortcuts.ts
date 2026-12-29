/** Dashboard command over the layout's center-view occupancy. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { en, zh, type DashboardKey } from './locales.ts'

/**
 * Register the open command; the shortcuts service is an optional edge.
 * macOS adds Shift: Cmd+Option+D toggles Dock hiding system-wide.
 * @param ctx - client root context over the layout service.
 */
export function registerDashboardShortcuts(ctx: Context): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: DashboardKey) => ({ zh: () => zh[key], en: () => en[key] })
    scope.effect(() => scope.shortcuts.register({
      id: 'dashboard.open' as ShortcutCommandId, group: 'conversation', label: label('shortcut.open'),
      defaults: {
        windows: { code: 'KeyD', modifiers: ['alt', 'shift'] }, linux: { code: 'KeyD', modifiers: ['alt', 'shift'] },
        macos: { code: 'KeyD', modifiers: ['meta', 'alt', 'shift'] },
      },
      regions: ['page', 'editable', 'terminal'], resolve: () => ({ status: 'handled', run: () => { ctx.layout.setCenterView('dashboard') } }),
    }), 'ui-dashboard: dashboard.open')
  })
}
