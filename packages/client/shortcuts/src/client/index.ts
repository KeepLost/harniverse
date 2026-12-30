/** Window-local application shortcut service with one keyboard adapter per plugin lifetime. */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { ShortcutRegistry } from './registry.ts'
import { detectPlatform, detectRuntime, installKeyboard } from './dom.ts'
import type { Shortcuts } from './contract.ts'

export type {
  ShortcutCatalogEntry, ShortcutCommand, ShortcutContext, ShortcutFixedCommand, ShortcutFixedEntry, ShortcutGroup,
  ShortcutNames, ShortcutRegion, ShortcutResolution, Shortcuts,
} from './contract.ts'
export type {
  NormalizedBinding, ShortcutBinding, ShortcutCommandId, ShortcutKeyModifier, ShortcutModifier, ShortcutPlatform, ShortcutRuntime,
} from './binding.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Window-local application commands and the effective keycap catalog. */
    shortcuts: Shortcuts
  }
}

/** Required localization service: catalog names follow the active locale. */
export const inject = ['locale']

/**
 * Provide `ctx.shortcuts` and install the window keyboard adapter for this plugin's lifetime.
 * @param ctx - plugin-owned Client context.
 */
export function apply(ctx: Context): void {
  const registry = new ShortcutRegistry(detectPlatform(navigator), () => ctx.locale.getLocale().active)
  const shortcuts: Shortcuts = {
    runtime: detectRuntime(window),
    platform: registry.platform,
    catalog: registry.catalog,
    fixedCatalog: registry.fixedCatalog,
    register: command => registry.register(command),
    registerFixed: command => registry.registerFixed(command),
  }
  ctx.provide('shortcuts', shortcuts)
  ctx.effect(() => installKeyboard(window, registry), 'shortcuts: keyboard')
  ctx.effect(() => ctx.locale.subscribe(() => { registry.setLocale() }), 'shortcuts: locale')
}
