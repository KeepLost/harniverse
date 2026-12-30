/** Schedule-management command over the dashboard center view. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommand, ShortcutCommandId, ShortcutModifier } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { en, zh, type ScheduleKey } from './locales.ts'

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
 * Register the page command; the shortcuts service is an optional edge.
 * @param ctx - client root context over the layout service.
 */
export function registerScheduleShortcuts(ctx: Context): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: ScheduleKey) => ({ zh: () => zh[key], en: () => en[key] })
    scope.effect(() => scope.shortcuts.register({
      id: 'schedule.open' as ShortcutCommandId, group: 'select', order: 20, label: label('shortcut.open'), defaults: chord('KeyS'),
      regions: ['page', 'editable', 'terminal'],
      // The dashboard honors the request by selecting this package's tab.
      resolve: () => ({ status: 'handled', run: () => { ctx.layout.setCenterView('dashboard', 'schedules') } }),
    }), 'ui-scheduler: schedule.open')
  })
}
