/**
 * Package-owned runtime invariant companion for `@deepseek-ai/dsh-network-transfer`: every transfer record the storage
 * domain holds or announces is keyed by exactly the transfer id it carries. The service's record write is the one path
 * that writes the table, keyed by the record's own id, so a record under any other key means a write bypassed that
 * path, and `status`, `cancel`, and the recovery pass would then miss or misname a transfer.
 * @module @deepseek-ai/dsh-network-transfer/invariant
 */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { TRANSFER_DOMAIN } from './spec.ts'
import { parseRecord } from './wire.ts'

/** Companion plugin name. */
export const name = 'network-transfer-invariant'
/** The invariant registry owns registration lifetime. */
export const inject = ['invariants']

/** Fail unless `key` is the transfer id of exactly the record `value` describes. */
function checkKey(key: string, value: unknown, fail: InvariantFailure): void {
  let transferId: string
  try {
    transferId = parseRecord(value).transferId
  } catch {
    // Swallows the parser's own refusal only: the failure is reported in this package's own words.
    return fail(`transfer record '${key}' is not a transfer record`)
  }
  if (key !== transferId) fail(`transfer record '${key}' is keyed by another id than the one it carries`)
}

const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure): void => {
  for (const [key, record] of ctx.storageDomain.get(TRANSFER_DOMAIN)?.table('transfers').entries() ?? []) checkKey(key, record, fail)
  ctx.on('domain/changed', (change) => {
    if (change.domain !== TRANSFER_DOMAIN || change.table !== 'transfers' || change.operation !== 'put') return
    checkKey(change.key, change.value, fail)
  }, { global: true })
}, { inject: ['storageDomain'] })

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register('@deepseek-ai/dsh-network-transfer', install))
