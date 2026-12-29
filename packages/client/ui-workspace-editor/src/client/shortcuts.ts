/** The editor's own save key, listed read-only in the cheat sheet. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: pulls the ctx.shortcuts Context merge.
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import { editorDictionaries } from './locales.ts'

/**
 * List the editor's Mod-s save; the shortcuts service is an optional edge. The key
 * stays the editor's: a focused editor consumes it before any application command.
 * @param ctx - client root context.
 */
export function registerEditorShortcuts(ctx: Context): void {
  ctx.inject(['shortcuts'], (scope) => {
    scope.effect(() => scope.shortcuts.registerFixed({
      id: 'editor.save' as ShortcutCommandId, group: 'existing', order: 20, keys: scope.shortcuts.platform === 'macos' ? ['⌘', 'S'] : ['Ctrl', '+', 'S'],
      label: { zh: () => editorDictionaries.zh['editor.save'], en: () => editorDictionaries.en['editor.save'] },
    }), 'ui-workspace-editor: editor.save')
  })
}
