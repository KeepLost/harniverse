/** Package-owned runtime invariant companion. */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

/** Companion plugin name. */
export const name = 'network-gate-invariant'
/** The invariant registry owns registration lifetime. */
export const inject = ['invariants']
/**
 * No runtime invariant: the gate owns no record and emits no event; it decides through the network authority's records
 * and closes links whose stores belong to the peer host and the peer client.
 */
const install: InvariantInstaller = () => {}

/** @param ctx - companion context registering package ownership. @returns effect-scoped disposer. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register('@deepseek-ai/dsh-network-gate', install))
