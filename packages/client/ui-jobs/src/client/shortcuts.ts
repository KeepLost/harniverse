/** Background-tasks command over the layout's pin toggle. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommand, ShortcutCommandId, ShortcutModifier } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { en, zh, type JobKey } from './locales.ts'

/**
 * The application chord: Alt+Shift on Windows and Linux, Cmd+Option on macOS.
 * @param code - physical key.
 * @param mac - macOS modifiers; the two-letter chord unless an Apple menu owns it.
 * @returns the three platform defaults.
 */
function chord(code: string, mac: readonly ShortcutModifier[] = ['meta', 'alt']): ShortcutCommand['defaults'] {
  const modifiers: readonly ShortcutModifier[] = ['alt', 'shift']
  return { windows: { code, modifiers }, linux: { code, modifiers }, macos: { code, modifiers: mac } }
}

/**
 * Register the panel toggle; the shortcuts service is an optional edge.
 * @param ctx - client root context over the layout service.
 */
export function registerJobsShortcuts(ctx: Context): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: JobKey) => ({ zh: () => zh[key], en: () => en[key] })
    scope.effect(() => scope.shortcuts.register({
      id: 'jobs.toggle' as ShortcutCommandId, group: 'conversation', label: label('shortcut.togglePanel'),
      defaults: chord('KeyJ'), regions: ['page', 'editable', 'terminal'],
      resolve: () => ({ status: 'handled', run: () => { ctx.layout.toggleJobsPinned() } }),
    }), 'ui-jobs: jobs.toggle')
  })
}
