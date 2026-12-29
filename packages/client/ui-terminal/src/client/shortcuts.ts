/** Terminal commands over the panel controller and the shared workbench column. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommand, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { TerminalPanelController } from './controller.ts'
import { en, zh, type TerminalKey } from './locales.ts'

/** Ctrl+` on every platform: the terminal key browsers and desktop shells leave alone. */
const TOGGLE: ShortcutCommand['defaults'] = {
  windows: { code: 'Backquote', modifiers: ['control'] }, linux: { code: 'Backquote', modifiers: ['control'] }, macos: { code: 'Backquote', modifiers: ['control'] },
}

/**
 * Register the terminal toggle and the always-new terminal; the shortcuts service is an optional edge.
 * @param ctx - client root context over the layout and sessions services.
 * @param controller - the plugin-lifetime panel controller.
 */
export function registerTerminalShortcuts(ctx: Context, controller: TerminalPanelController): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: TerminalKey) => ({ zh: () => zh[key], en: () => en[key] })
    const open = (forceNew: boolean): void => {
      controller.bindSession(ctx.sessions.list.getSnapshot().current)
      ctx.layout.openWorkbenchSection('terminal')
      controller.reveal(forceNew)
    }
    scope.effect(() => scope.shortcuts.register({
      id: 'terminal.toggle' as ShortcutCommandId, group: 'terminal', label: label('shortcut.toggle'), defaults: TOGGLE,
      regions: ['page', 'editable', 'terminal'], resolve: () => ({ status: 'handled', run: () => {
        if (controller.isShown()) ctx.layout.closeWorkbench()
        else open(false)
      } }),
    }), 'ui-terminal: terminal.toggle')
    scope.effect(() => scope.shortcuts.register({
      id: 'terminal.new' as ShortcutCommandId, group: 'terminal', order: 10, label: label('shortcut.new'),
      defaults: { windows: { code: 'Backquote', modifiers: ['control', 'shift'] }, linux: { code: 'Backquote', modifiers: ['control', 'shift'] }, macos: { code: 'Backquote', modifiers: ['control', 'shift'] } },
      regions: ['page', 'editable', 'terminal'], resolve: () => ({ status: 'handled', run: () => { open(true) } }),
    }), 'ui-terminal: terminal.new')
  })
}
