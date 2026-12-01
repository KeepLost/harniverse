/** Read-only projection of the Loader entries, shared by the `@` menu and the model context. */
import type { Context, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { PluginFiberPhase, PluginReferenceRow } from './types.ts'

/** One non-group Loader entry. */
export interface InventoryRow extends PluginReferenceRow {
  readonly moduleName: string
}

/** Runtime mirror: FiberState is a cross-package const enum. */
const FIBER_STATE = {
  PENDING: 0 as FiberState.PENDING,
  LOADING: 1 as FiberState.LOADING,
  ACTIVE: 2 as FiberState.ACTIVE,
  FAILED: 3 as FiberState.FAILED,
  DISPOSED: 4 as FiberState.DISPOSED,
  UNLOADING: 5 as FiberState.UNLOADING,
} as const

/** Complete public projection of Cordis Fiber states. */
const FIBER_PHASE = {
  [FIBER_STATE.PENDING]: 'pending',
  [FIBER_STATE.LOADING]: 'loading',
  [FIBER_STATE.ACTIVE]: 'active',
  [FIBER_STATE.FAILED]: 'failed',
  [FIBER_STATE.DISPOSED]: null,
  [FIBER_STATE.UNLOADING]: 'unloading',
} as const satisfies Record<FiberState, PluginFiberPhase>

/**
 * List every non-group Loader entry in Loader order, as the plugin inventory does.
 * @param ctx - host context carrying `ctx.loader`.
 * @returns the rows; group entries contribute their children only.
 */
export function pluginInventory(ctx: Context): InventoryRow[] {
  const rows: InventoryRow[] = []
  for (const entry of ctx.loader.entries()) {
    if (entry.options.group) continue
    rows.push({
      entryId: entry.id,
      moduleName: entry.options.name,
      enabled: !entry.disabled,
      fiberPhase: entry.fiber === undefined ? null : FIBER_PHASE[entry.fiber.state],
    })
  }
  return rows
}
