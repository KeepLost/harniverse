/** Physical-key protocol shared by the registry and the keyboard adapter; no DOM or runtime state. */
import type { Branded } from '@deepseek-ai/dsh-brand'

/** Stable command identity owned by the registering feature. */
export type ShortcutCommandId = Branded<'ShortcutCommandId'>
/** Operating system of the device receiving input. */
export type ShortcutPlatform = 'macos' | 'windows' | 'linux'
/** Every platform a default binding may be declared for. */
export const SHORTCUT_PLATFORMS: readonly ShortcutPlatform[] = ['macos', 'windows', 'linux']
/** Application shell rendering the client; the Desktop shell exposes its bridges on `window`. */
export type ShortcutRuntime = 'web' | 'desktop'
/** Modifiers a default may name; each maps to one physical key. */
export type ShortcutModifier = ShortcutKeyModifier
/** One physical key held with an exact set of modifiers. */
export interface ShortcutBinding {
  readonly code: string
  readonly modifiers: readonly ShortcutModifier[]
}
/** Expanded modifier set in keycap order. */
export type ShortcutKeyModifier = 'control' | 'alt' | 'shift' | 'meta'
/** Canonical binding: validated physical code plus deduplicated, ordered modifiers. */
export interface NormalizedBinding {
  readonly code: string
  readonly modifiers: readonly ShortcutKeyModifier[]
}

const keyNames: Readonly<Record<string, string>> = {
  Slash: '/', Comma: ',', Period: '.', Backslash: '\\', Backquote: '`', Minus: '-', Equal: '=',
  BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Enter: 'Enter',
  Escape: 'Esc', Space: 'Space', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', End: 'End', Home: 'Home',
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
}
const modifierOrder: readonly ShortcutKeyModifier[] = ['control', 'alt', 'shift', 'meta']
const symbols = {
  macos: { control: '⌃', alt: '⌥', shift: '⇧', meta: '⌘' },
  windows: { control: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Meta' },
  linux: { control: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Meta' },
} as const

/**
 * Deduplicate, order, and validate the physical code.
 * @param binding - declared binding.
 * @returns canonical binding; unsupported codes throw.
 */
export function normalizeBinding(binding: ShortcutBinding): NormalizedBinding {
  if (!/^(Key[A-Z]|Digit[0-9]|F([1-9]|1[0-9]|2[0-4]))$/u.test(binding.code) && !Object.hasOwn(keyNames, binding.code)) {
    throw new Error(`Unsupported shortcut code: ${binding.code}`)
  }
  const declared = new Set(binding.modifiers)
  return { code: binding.code, modifiers: modifierOrder.filter(value => declared.has(value)) }
}

/**
 * Produce the exact-match index of a normalized binding.
 * @param binding - normalized physical key and modifiers.
 * @returns the index used for both matching and conflict checks.
 */
export function bindingKey(binding: NormalizedBinding): string {
  return [...binding.modifiers, binding.code].join('+')
}

/**
 * Format keycaps: word modifiers join with plus signs, macOS symbols stand adjacent.
 * @param binding - normalized binding, or null for an unbound command.
 * @param platform - receiving device platform.
 * @returns visible keycaps; an unbound command has none.
 */
export function presentBinding(binding: NormalizedBinding | null, platform: ShortcutPlatform): readonly string[] {
  if (binding === null) return []
  const names = symbols[platform]
  const keys = [...binding.modifiers.map(value => names[value]), keyNames[binding.code] ?? binding.code.replace(/^(Key|Digit)/u, '')]
  return platform === 'macos' ? keys : keys.flatMap((label, index) => index === 0 ? [label] : ['+', label])
}
