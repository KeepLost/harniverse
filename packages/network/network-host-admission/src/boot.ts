/**
 * The boot-time half of host admission: the launcher asks it about this start before taking any lease, and binds the answer to the tree.
 * @module @deepseek-ai/dsh-network-host-admission/boot
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-network-authority'
import { currentAccount, type BootAdmission } from './admit.ts'
export { admitStart, confineIfNeeded, currentAccount, DEFAULT_REGISTRATION, isAlive, processGeneration, readRegistration, REGISTRATION_ENV, registrationPath, type BootAdmission } from './admit.ts'

/** Id of the row that holds the governance provider a governed account must compose. */
export const GOVERNANCE_ROW = 'network-authority'

/**
 * Refuse to boot a governed account without its governance provider.
 * @param admission - the adjudicated start.
 * @param rows - ids of the rows the composition mounts.
 */
export function assertGovernanceComposed(admission: BootAdmission, rows: ReadonlySet<string>): void {
  if (admission.kind === 'admitted' && admission.verdict.kind === 'managed' && !rows.has(GOVERNANCE_ROW)) {
    throw new Error(`host admission: this account is governed and must compose the ${GOVERNANCE_ROW} row`)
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
  if (hostAccountId !== undefined) ctx.provide('networkHost', { hostAccountId })
  ctx.provide('networkWatermark', {
    highestRevision: async networkId => Number(await client.call('host.watermark', { networkId })),
    observed: async (networkId, revision) => { await client.call('host.observe', { networkId, revision }) },
  })
}
