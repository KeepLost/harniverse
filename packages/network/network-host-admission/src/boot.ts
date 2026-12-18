/**
 * The boot-time half of host admission: the launcher asks it about this start before taking any lease, and binds the answer to the tree.
 * @module @deepseek-ai/dsh-network-host-admission/boot
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-network-authority'
import { currentAccount, type BootAdmission } from './admit.ts'
export { admitStart, confineIfNeeded, currentAccount, DEFAULT_REGISTRATION, isAlive, processGeneration, readRegistration, REGISTRATION_ENV, registrationPath, type BootAdmission } from './admit.ts'
export { HostClient, socketPath } from './protocol.ts'
export { HostRefused } from './registry.ts'

/** Id of the row that holds the governance provider a governed account must compose. */
export const GOVERNANCE_ROW = 'network-authority'

/** One composed row as far as this check reads it: its id and whether the Loader skips it. */
export interface ComposedRow {
  readonly id: string
  readonly disabled?: boolean | null
}

/**
 * Refuse to boot a governed account without its governance provider.
 * A disabled row mounts nothing, so it is no provider.
 * @param admission - the adjudicated start.
 * @param rows - the rows the composition mounts.
 */
export function assertGovernanceComposed(admission: BootAdmission, rows: readonly ComposedRow[]): void {
  if (admission.kind === 'admitted' && admission.verdict.kind === 'managed' && !rows.some(row => row.id === GOVERNANCE_ROW && row.disabled !== true)) {
    throw new Error(`host admission: this account is governed and must compose the ${GOVERNANCE_ROW} row enabled`)
  }
}

/**
 * Publish what the host decided for this boot where every plugin can read it.
 * An unmanaged start publishes nothing; an admitted one names its account and reaches the host's revision memory.
 * @param ctx - the host context, before any entry mounts.
 * @param admission - the adjudicated start.
 */
export function bindAdmission(ctx: Context, admission: BootAdmission): void {
  if (admission.kind !== 'admitted') return
  const { client } = admission
  const hostAccountId = currentAccount()
  ctx.effect(() => () => { client.close() })
  /* v8 ignore next -- only a platform without a numeric identity takes the other branch */
  if (hostAccountId !== undefined) {
    const { verdict } = admission
    const slot = verdict.kind === 'managed'
      ? { networkId: verdict.placeholder.networkId, rootId: verdict.placeholder.rootId, rootKey: verdict.placeholder.rootKey }
      : undefined
    ctx.provide('networkHost', { hostAccountId, launch: verdict.kind, ...(slot === undefined ? {} : { slot }) })
  }
  ctx.provide('networkWatermark', {
    highestRevision: async networkId => Number(await client.call('host.watermark', { networkId })),
    observed: async (networkId, revision) => { await client.call('host.observe', { networkId, revision }) },
  })
}
