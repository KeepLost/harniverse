/** Cheat-sheet viewing state: whether the modal shows and the active search text. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-runtime/client'

interface ShortcutsState {
  /** Whether the cheat-sheet modal shows. */
  open: boolean
  /** Search text; empty lists every action. */
  query: string
}

type ShortcutsActions = {
  open(draft: ShortcutsState): void
  close(draft: ShortcutsState): void
  search(draft: ShortcutsState, query: string): void
}

/**
 * Create the cheat-sheet store handle.
 * @returns the store handle (spec + type + identity + factory in one).
 */
export function createShortcutsStore(): EngineStoreHandle<ShortcutsState, ShortcutsActions> {
  return defineStore<ShortcutsState, ShortcutsActions>({
    init: () => ({ open: false, query: '' }),
    actions: {
      open(draft) { draft.open = true },
      close(draft) { draft.open = false; draft.query = '' },
      search(draft, query) { draft.query = query },
    },
  })
}
