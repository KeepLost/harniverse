/**
 * Package-owned runtime invariant companion for `@deepseek-ai/dsh-network-queue`: every inbox entry the storage
 * domain holds or announces is keyed by exactly the queue and offset it carries and by this home as its recipient.
 * The inbox append is the one path that writes the table, on the inbox chain and only under a governed authority, so
 * an entry under any other key means a write bypassed that path; a repeated delivery then lands twice.
 * @module @deepseek-ai/dsh-network-queue/invariant
 */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type {} from '@deepseek-ai/dsh-network-authority'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { NETWORK_QUEUE_DOMAIN } from './spec.ts'
import type { InboxEntry } from './types.ts'
import { inboxKey, parseInboxEntry, queueKey } from './wire.ts'

/** Companion plugin name. */
export const name = 'network-queue-invariant'
/** The invariant registry owns registration lifetime. */
export const inject = ['invariants']

/** Fail unless `key` is the inbox key of exactly the entry `value` describes, this home being its recipient. */
function checkInboxKey(ctx: Context, key: string, value: unknown, fail: InvariantFailure): void {
  const self = ctx.get('networkAuthority')?.self
  if (self === undefined) fail(`inbox entry '${key}' was written while no network is registered here`)
  let entry: InboxEntry
  try {
    entry = parseInboxEntry(value)
  } catch {
    // Swallows the parser's own refusal only: the failure is reported in this package's own words.
    return fail(`inbox entry '${key}' is not an inbox entry`)
  }
  if (key !== inboxKey(queueKey(entry.queueRef), entry.offset, self)) {
    fail(`inbox entry '${key}' does not name the queue, offset, and recipient it carries`)
  }
}

const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure): void => {
  for (const [key, entry] of ctx.storageDomain.get(NETWORK_QUEUE_DOMAIN)?.table('inbox').entries() ?? []) checkInboxKey(ctx, key, entry, fail)
  ctx.on('domain/changed', (change) => {
    if (change.domain !== NETWORK_QUEUE_DOMAIN || change.table !== 'inbox' || change.operation !== 'put') return
    checkInboxKey(ctx, change.key, change.value, fail)
  }, { global: true })
}, { inject: ['storageDomain'] })

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register('@deepseek-ai/dsh-network-queue', install))
