/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-mcp-resources`.
 * @module @deepseek-ai/dsh-mcp-resources/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-mcp-resources'

/** Cordis companion plugin name. */
export const name = 'mcp-resources-invariant'

/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: providers, shared tools, and the server-name runtime
 * context are effect-owned with disposal proven by their plugin spec; this
 * package owns no session events or durable state.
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
