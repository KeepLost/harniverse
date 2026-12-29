/** Window keyboard adapter; focused controls, input methods, and modal layers arbitrate before application commands. */
import { ShortcutRegistry } from './registry.ts'
import type { ShortcutRegion } from './contract.ts'
import type { ShortcutPlatform, ShortcutRuntime } from './binding.ts'

/** Device identification the platform is read from: client hints before the legacy platform string. */
export type PlatformSource = {
  readonly platform?: string
  readonly userAgentData?: { readonly platform?: string }
}

/** Dialogs and menus that own foreground keyboard input while open; same marker contract as the modal layer. */
const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], [role="menu"]'
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]'

/**
 * Read the visiting device's operating system, never the server's.
 * @param source - the browser's platform identification.
 * @returns the platform selecting the default bindings.
 */
export function detectPlatform(source: PlatformSource): ShortcutPlatform {
  const device = source.userAgentData?.platform ?? source.platform ?? ''
  return /darwin|mac|iphone|ipad/iu.test(device) ? 'macos' : /win/iu.test(device) ? 'windows' : 'linux'
}

/**
 * Recognize the Desktop shell by the bridges its preload exposes; a plain browser page exposes neither.
 * @param window - the input window.
 * @returns the application shell rendering the client.
 */
export function detectRuntime(window: Window): ShortcutRuntime {
  return 'harniverseDirectory' in window || 'harniverseDesktop' in window ? 'desktop' : 'web'
}

/**
 * Resolve the focused input owner of one keydown.
 * @param event - the dispatched keydown.
 * @returns the innermost element on the composed path, or null without one.
 */
function targetOf(event: KeyboardEvent): Element | null {
  return event.composedPath().find((value): value is Element => value instanceof Element) ?? null
}

/**
 * Install the one window keydown listener; it runs after every focused control's own handlers.
 * @param window - input window owned by the client plugin.
 * @param registry - command registry for this window.
 * @returns disposer releasing the listener.
 */
export function installKeyboard(window: Window, registry: ShortcutRegistry): () => void {
  const keydown = (event: KeyboardEvent): void => {
    // A consumed key belongs to the focused editor, terminal, or menu; composition and AltGraph input belong to the input method.
    // oxlint-disable-next-line typescript/no-deprecated -- keyCode 229 covers engines without isComposing.
    if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.getModifierState('AltGraph')) return
    const target = targetOf(event)
    let region: ShortcutRegion = 'page'
    if (target !== null && target.closest('.xterm') !== null) region = 'terminal'
    else if (target !== null && target.closest(EDITABLE_SELECTOR) !== null) region = 'editable'
    const modal = window.document.querySelector(MODAL_SELECTOR) !== null
    registry.dispatch(event, { region, target, modal }, () => { event.preventDefault() })
  }
  window.addEventListener('keydown', keydown)
  return () => { window.removeEventListener('keydown', keydown) }
}
