/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-client-shortcuts`.
 * @module @deepseek-ai/dsh-client-shortcuts/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-client-shortcuts'

/** Cordis companion plugin name. */
export const name = 'client-shortcuts-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the shortcut registry is window-local presentation
 * state with no event stream; duplicate-command and overlapping-default
 * rejection at registration and every registration's disposal are enforced
 * by unit tests.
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
