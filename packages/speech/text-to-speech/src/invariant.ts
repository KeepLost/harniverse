/** Package-owned invariant companion for `@deepseek-ai/dsh-text-to-speech`. */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-text-to-speech'

/** Cordis companion plugin name. */
export const name = 'text-to-speech-invariant'
/** The invariant service owns registration of this companion. */
export const inject = ['invariants']

/**
 * No runtime invariant: the registry is an in-memory map whose registration
 * and disposal effects are exercised by this package's suites; each provider
 * owns its credential, endpoint, and failure classification. No two
 * independently observable facts can diverge here.
 */
const install: InvariantInstaller = () => {}

/** Register the package's explained empty invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
