/**
 * Conversation commands over the resident conversation DOM, plus the composer's own fixed keys.
 *
 * A command acts on the current Session's conversation the way a pointer would: it presses the
 * control the surface already renders (a view tab, a pending card's toggle, the last reply's copy
 * button) or moves the scrollport, so every dialog, focus return, and ledger the components own
 * stays theirs. Elements address their Session through `[data-conversation-session]`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-client-runtime/client'
import type { ShortcutCommand, ShortcutCommandId, ShortcutFixedCommand, ShortcutModifier } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import { en, zh, type ConversationKey } from './locales.ts'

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
 * Every element matching a selector that lies in the current Session's conversation, in document
 * order, skipping the ones a collapsed region hides: the one control to press is always shown.
 */
function controlsOf(sessions: ISessions, selector: string): Element[] {
  const current = sessions.list.getSnapshot().current
  if (current === undefined) return []
  return [...document.querySelectorAll(selector)]
    .filter(node => node.closest<HTMLElement>('[data-conversation-session]')?.dataset.conversationSession === current)
    .filter(node => node.closest('[hidden]') === null)
}

/** Press one control of the current Session's conversation; without one the key passes. */
function press(sessions: ISessions, selector: string, pick: (nodes: readonly Element[]) => Element | undefined): ShortcutCommand['resolve'] {
  return () => {
    const control = pick(controlsOf(sessions, selector))
    if (!(control instanceof HTMLElement)) return { status: 'pass' }
    return { status: 'handled', run: () => { control.click() } }
  }
}

/** Focus the first control a selector names in the current Session's conversation; without one the key passes. */
function focusFirst(sessions: ISessions, selector: string): ShortcutCommand['resolve'] {
  return () => {
    const [control] = controlsOf(sessions, selector)
    return control instanceof HTMLElement ? { status: 'handled', run: () => { control.focus() } } : { status: 'pass' }
  }
}

/** Run an effect over the current Session's conversation scrollport; without one the key passes. */
function scrollport(sessions: ISessions, run: (element: HTMLElement) => void): ShortcutCommand['resolve'] {
  return () => {
    const [element] = controlsOf(sessions, '[data-conversation-scroll]')
    return element instanceof HTMLElement ? { status: 'handled', run: () => { run(element) } } : { status: 'pass' }
  }
}

/**
 * Register the conversation commands and list the composer's fixed keys; the shortcuts service is an optional edge.
 * @param ctx - client root context over the sessions service.
 * @param sessions - the session feed naming the current Session.
 */
export function registerConversationShortcuts(ctx: Context, sessions: ISessions): void {
  ctx.inject(['shortcuts'], (scope) => {
    const label = (key: ConversationKey) => ({ zh: () => zh[key], en: () => en[key] })
    const mac = scope.shortcuts.platform === 'macos'
    const anyFocus: ShortcutCommand['regions'] = ['page', 'editable', 'terminal']
    const register = (id: string, group: 'conversation' | 'navigation', key: ConversationKey, defaults: ShortcutCommand['defaults'], regions: ShortcutCommand['regions'], resolve: ShortcutCommand['resolve']) => {
      scope.effect(() => scope.shortcuts.register({
        id: id as ShortcutCommandId, group, label: label(key), defaults, regions, resolve,
      }), `ui-conversation: ${id}`)
    }
    const last = (nodes: readonly Element[]) => nodes[nodes.length - 1]
    const first = (nodes: readonly Element[]) => nodes[0]
    register('conversation.focusInput', 'conversation', 'shortcut.focusInput', chord('KeyI'), anyFocus,
      focusFirst(sessions, '[data-conversation-region="composer"] textarea'))
    register('conversation.pendingToggle', 'conversation', 'shortcut.pendingToggle', chord('KeyE'), anyFocus,
      press(sessions, '[data-pending-toggle]', last))
    for (const [view, key, code] of [
      ['chat', 'shortcut.viewChat', 'Digit1'], ['trajectory', 'shortcut.viewTrajectory', 'Digit2'], ['stats', 'shortcut.viewStats', 'Digit3'],
    ] as const) {
      register(`conversation.view.${view}`, 'navigation', key, chord(code), ['page', 'editable'], press(sessions, `[data-conversation-view="${view}"]`, first))
    }
    register('conversation.scrollToLatest', 'navigation', 'shortcut.scrollToLatest', {
      windows: { code: 'End', modifiers: ['control'] }, linux: { code: 'End', modifiers: ['control'] }, macos: { code: 'ArrowDown', modifiers: ['meta'] },
    }, ['page'], scrollport(sessions, (element) => { element.scrollTop = element.scrollHeight }))
    register('conversation.copyReply', 'conversation', 'shortcut.copyReply', chord('KeyC'), anyFocus,
      press(sessions, '[data-turn-tail] [data-message-copy]', last))
    const fixed: readonly ShortcutFixedCommand[] = [
      { id: 'input.send' as ShortcutCommandId, group: 'existing', label: label('input.send'), keys: ['Enter'] },
      { id: 'input.newline' as ShortcutCommandId, group: 'existing', label: label('shortcut.newline'), keys: mac ? ['⇧', 'Enter'] : ['Shift', '+', 'Enter'] },
      { id: 'input.steer' as ShortcutCommandId, group: 'existing', label: label('shortcut.steer'), keys: mac ? ['⌘', 'Enter'] : ['Ctrl', '+', 'Enter'] },
      { id: 'input.stop' as ShortcutCommandId, group: 'existing', order: 10, label: label('input.stop'), keys: ['Esc', 'Esc'] },
      { id: 'input.slash' as ShortcutCommandId, group: 'existing', label: label('shortcut.slash'), keys: ['/'] },
      { id: 'input.mention' as ShortcutCommandId, group: 'existing', label: label('shortcut.mention'), keys: ['@'] },
    ]
    for (const command of fixed) {
      scope.effect(() => scope.shortcuts.registerFixed(command), `ui-conversation: ${command.id}`)
    }
  })
}
