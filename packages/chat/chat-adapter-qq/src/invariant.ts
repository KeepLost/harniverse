/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-chat-adapter-qq`.
 * @module @deepseek-ai/dsh-chat-adapter-qq/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-chat-adapter-qq'

/** Cordis companion plugin name. */
export const name = 'chat-adapter-qq-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the gateway protocol has no event relation this package owns beyond
 * what its session and normalization tests pin; the passive-reply bookkeeping is adapter-private
 * state, and registry uniqueness is checked by the chat-adapter companion.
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
