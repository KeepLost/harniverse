/** Package-owned invariant companion for `@deepseek-ai/dsh-remote-peers`. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-remote-peers'

/** Cordis companion plugin name. */
export const name = 'remote-peers-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the service owns no session events or durable ledger
 * of its own. It writes only the shared `peer-targets.json` store, whose shape
 * the client library validates on every read, and every pairing it records is
 * confirmed by the remote runtime's own `peer/hello` readback.
 */
const install: InvariantInstaller = () => {}

/** Register the package invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
