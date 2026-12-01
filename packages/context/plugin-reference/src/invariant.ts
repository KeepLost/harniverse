/** Package-owned invariant companion for `@deepseek-ai/dsh-plugin-reference`. */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-plugin-reference'

/** Cordis companion plugin name. */
export const name = 'plugin-reference-invariant'
/** The invariant service owns registration of this companion. */
export const inject = ['invariants']

/**
 * No runtime invariant: the resolver is a stateless function of the Loader entries
 * and the user text of one step; its grammar, roster, and pre-step expansion are
 * exercised by this package's suites against a real Loader composition.
 */
const install: InvariantInstaller = () => {}

/** Register the package's explained empty invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
