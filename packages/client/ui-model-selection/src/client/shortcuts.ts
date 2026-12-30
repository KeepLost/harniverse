/** Model selector command: opens the seat's menu through its own trigger button. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommand, ShortcutCommandId, ShortcutModifier } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import { en, zh } from './locales.ts'

/** The composer seat's trigger; the command presses it like a pointer would. */
export const MODEL_TRIGGER = '[data-shortcut-target="model.open"]'

/**
 * The application chord: Alt+Shift on Windows and Linux, Cmd+Option on macOS.
 * macOS adds Shift: Cmd+Option+M minimizes every window of the application.
 * @param code - physical key.
 * @returns the three platform defaults.
 */
function chord(code: string): ShortcutCommand['defaults'] {
  const modifiers: readonly ShortcutModifier[] = ['alt', 'shift']
  return { windows: { code, modifiers }, linux: { code, modifiers }, macos: { code, modifiers: ['meta', 'alt', 'shift'] } }
}

/** Press the trigger while the seat is mounted and selectable; a locked or absent seat passes the key. */
function pressTrigger(): ReturnType<ShortcutCommand['resolve']> {
  const trigger = document.querySelector(MODEL_TRIGGER)
  if (!(trigger instanceof HTMLButtonElement) || trigger.disabled) return { status: 'pass' }
  return { status: 'handled', run: () => { trigger.click() } }
}

/**
 * Register the open command; the shortcuts service is an optional edge.
 * @param ctx - client root context.
 */
export function registerModelShortcuts(ctx: Context): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: 'trigger.selectAria') => ({ zh: () => zh[key], en: () => en[key] })
    scope.effect(() => scope.shortcuts.register({
      id: 'model.open' as ShortcutCommandId, group: 'select', order: 0, label: label('trigger.selectAria'), defaults: chord('KeyM'),
      regions: ['page', 'editable', 'terminal'], resolve: pressTrigger,
    }), 'ui-model-selection: model.open')
  })
}
