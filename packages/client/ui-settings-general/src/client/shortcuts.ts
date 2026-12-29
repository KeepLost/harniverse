/** Settings command: opens the panel through its own trigger button. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommand, ShortcutCommandId, ShortcutModifier } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import { en, zh, type SettingsKey } from './locales.ts'

/** The trigger button the settings root renders; the command presses it like a pointer would. */
export const SETTINGS_TRIGGER = '[data-shortcut-target="settings.open"]'

/**
 * The application chord: Alt+Shift on Windows and Linux, Cmd+Option on macOS.
 * @param code - physical key.
 * @returns the three platform defaults.
 */
function chord(code: string): ShortcutCommand['defaults'] {
  const modifiers: readonly ShortcutModifier[] = ['alt', 'shift']
  return { windows: { code, modifiers }, linux: { code, modifiers }, macos: { code, modifiers: ['meta', 'alt'] } }
}

/** Press the trigger when it is mounted; the rail and wide forms render the same button. */
function pressTrigger(): ReturnType<ShortcutCommand['resolve']> {
  const trigger = document.querySelector(SETTINGS_TRIGGER)
  if (!(trigger instanceof HTMLElement)) return { status: 'pass' }
  return { status: 'handled', run: () => { trigger.click() } }
}

/**
 * Register the open command; the shortcuts service is an optional edge.
 * @param ctx - client root context.
 */
export function registerSettingsShortcuts(ctx: Context): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: SettingsKey) => ({ zh: () => zh[key], en: () => en[key] })
    scope.effect(() => scope.shortcuts.register({
      id: 'settings.open' as ShortcutCommandId, group: 'help', order: 0, label: label('shortcut.open'), defaults: chord('Comma'),
      regions: ['page', 'editable', 'terminal'], resolve: pressTrigger,
    }), 'ui-settings-general: settings.open')
  })
}
