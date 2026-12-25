/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-client-ui-jobs`.
 * @module @deepseek-ai/dsh-client-ui-jobs/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-client-ui-jobs'

/** Cordis companion plugin name. */
export const name = 'client-ui-jobs-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: a pure-consumer browser plugin registering the header
 * entry, the panel occupant, a notice Definition with its keyed renderer, and
 * locale dictionaries. Its plugin-level snapshot stores carry view state only,
 * the job mirror it renders is owned by the runtime, its one wire write is the
 * Host's `jobs.kill` contract, and tests prove every registration's disposal.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
