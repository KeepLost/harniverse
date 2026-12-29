/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-client-ui-shortcuts`.
 * @module @deepseek-ai/dsh-client-ui-shortcuts/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-client-ui-shortcuts'

/** Cordis companion plugin name. */
export const name = 'ui-shortcuts-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: a pure-consumer browser plugin registering one
 * application command, one shell overlay, and locale dictionaries. Its
 * plugin-level store carries the open and query view state only, and tests
 * prove every registration's disposal.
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
