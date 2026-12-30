/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-client-ui-session-resume`.
 * @module @deepseek-ai/dsh-client-ui-session-resume/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-client-ui-session-resume'

/** Cordis companion plugin name. */
export const name = 'client-ui-session-resume-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the command decoration and the dock registration are
 * proven by the HMR-safety spec, while the browser half owns no host events —
 * the `resume/*` events it reads through the projection belong to
 * `@deepseek-ai/dsh-session-resume`, whose companion validates them.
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
