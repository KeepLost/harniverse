/**
 * Pure types of the todo domain: the ONE home of the todo projection-key
 * declarations plus their payload types, free of this package's host-side value
 * imports (dsh-tools, zod). Two namespace projections serve it — `./types`
 * for host consumers, `./client/types` (the browser half-entry's re-export)
 * for client aggregates — with zero content duplication.
 *
 * @module @deepseek-ai/dsh-tool-todo/types
 */

import type { TodoItem } from '@deepseek-ai/dsh-session/types'

export type { TodoItem } from '@deepseek-ai/dsh-session/types'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /**
     * The agent's current whole todo list (the latest `todo/write` snapshot),
     * or `null` before the first write. Whole-value rule: every `todo/write`
     * carries the complete replacement list, so the fold is last-wins.
     */
    todos: TodoItem[] | null
    /**
     * Host-only reminder schedule (the unfinished list plus the assistant
     * messages counted since the last write or reminder). The key exists so the
     * unit can fold on the registry; its wire value is always `undefined`, so no
     * `session/projection` frame or summary row carries it, serialized projection
     * blocks omit it, and clients read it as capability absence.
     */
    todoReminder: undefined
  }
}
