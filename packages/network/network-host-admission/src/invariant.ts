/** Package-owned runtime invariant companion. */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

/** Companion plugin name. */
export const name = 'network-host-admission-invariant'
/** The invariant registry owns registration lifetime. */
export const inject = ['invariants']
/**
 * No runtime invariant: the registry and its durable state belong to the host admission service, a separate process;
 * this package's own runtime surface is a client that emits no event and keeps no state between calls.
 */
const install: InvariantInstaller = () => {}

/** @param ctx - companion context registering package ownership. @returns effect-scoped disposer. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register('@deepseek-ai/dsh-network-host-admission', install))
