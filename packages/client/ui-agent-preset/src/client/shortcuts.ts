/** Agent preset selector command: opens the hero chip's menu through its own trigger button. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommand, ShortcutCommandId, ShortcutModifier } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import { en, zh } from './locales.ts'

/** The hero chip's trigger; the command presses it like a pointer would. */
export const AGENT_PRESET_TRIGGER = '[data-shortcut-target="agentPreset.open"]'

/**
 * The application chord: Alt+Shift on Windows and Linux, Cmd+Option on macOS.
 * @param code - physical key.
 * @returns the three platform defaults.
 */
function chord(code: string): ShortcutCommand['defaults'] {
  const modifiers: readonly ShortcutModifier[] = ['alt', 'shift']
  return { windows: { code, modifiers }, linux: { code, modifiers }, macos: { code, modifiers: ['meta', 'alt'] } }
}

/** Press the chip while the seat is mounted and idle; a busy or absent chip passes the key. */
function pressTrigger(): ReturnType<ShortcutCommand['resolve']> {
  const trigger = document.querySelector(AGENT_PRESET_TRIGGER)
  if (!(trigger instanceof HTMLButtonElement) || trigger.disabled) return { status: 'pass' }
  return { status: 'handled', run: () => { trigger.click() } }
}

/**
 * Register the open command; the shortcuts service is an optional edge.
 * @param ctx - client root context.
 */
export function registerAgentPresetShortcuts(ctx: Context): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: 'shortcutOpen') => ({ zh: () => zh[key], en: () => en[key] })
    scope.effect(() => scope.shortcuts.register({
      id: 'agentPreset.open' as ShortcutCommandId, group: 'select', order: 10, label: label('shortcutOpen'), defaults: chord('KeyG'),
      regions: ['page', 'editable', 'terminal'], resolve: pressTrigger,
    }), 'ui-agent-preset: agentPreset.open')
  })
}
