/** Shortcut cheat sheet plugin; the open command and the shell overlay share one declared store. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutBinding, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the shell.overlay SlotMap entry.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { createShortcutsStore } from './store.ts'
import { ShortcutSheet } from './ShortcutSheet.tsx'
import type { ShortcutSheetInjected } from './ShortcutSheet.tsx'
import { en, NS, zh } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Shortcut cheat sheet copy. */
    shortcuts: keyof typeof zh
  }
}

/** Required command, locale, and slot services. */
export const inject = ['shortcuts', 'locale', 'slots']

/**
 * Register the open command and the single shell overlay.
 * @param ctx - plugin-owned client context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-shortcuts: dictionaries')
  const handle = createShortcutsStore()
  const instance = handle.create()
  const store: typeof handle = { ...handle, create: () => instance }
  ctx.effect(() => ctx.shortcuts.register({
    id: 'shortcuts.open' as ShortcutCommandId,
    group: 'help',
    order: 10,
    label: { zh: () => zh.open, en: () => en.open },
    defaults: {
      windows: { code: 'Slash', modifiers: ['control'] } satisfies ShortcutBinding,
      linux: { code: 'Slash', modifiers: ['control'] } satisfies ShortcutBinding,
      macos: { code: 'Slash', modifiers: ['meta'] } satisfies ShortcutBinding,
    },
    regions: ['page', 'editable', 'terminal'],
    inDialog: true,
    resolve: () => ({ status: 'handled', run: () => {
      if (instance.getSnapshot().open) instance.actions.close()
      else instance.actions.open()
    } }),
  }), 'ui-shortcuts: shortcuts.open')
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'shortcuts',
    locale: NS,
    store,
    inject: (): ShortcutSheetInjected => ({
      platform: ctx.shortcuts.platform,
      runtime: ctx.shortcuts.runtime,
      hooks: { catalog: ctx.shortcuts.catalog, fixedCatalog: ctx.shortcuts.fixedCatalog },
    }),
  }, ShortcutSheet))
}
