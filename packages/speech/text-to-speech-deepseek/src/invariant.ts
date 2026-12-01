/** Package-owned invariant companion for `@deepseek-ai/dsh-text-to-speech-deepseek`. */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-text-to-speech-deepseek'

/** Cordis companion plugin name. */
export const name = 'text-to-speech-deepseek-invariant'
/** The invariant service owns registration of this companion. */
export const inject = ['invariants']

/**
 * No runtime invariant: the provider is a stateless function of the credential
 * resolved per request and the configured endpoint over the wire; its request
 * classification, idle deadline, and failure reporting are exercised by this
 * package's suites against a loopback double of the service.
 */
const install: InvariantInstaller = () => {}

/** Register the package's explained empty invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
