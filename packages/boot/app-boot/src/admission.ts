/**
 * Host account admission at boot: the one adjudication every entry runs before it takes a lease.
 * The provider's verdict decides whether the start may proceed and whether the process must first confine itself;
 * nothing here branches on a profile name.
 * @module @deepseek-ai/dsh-app-boot/admission
 */

import { join } from 'node:path'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { admitStart, confineIfNeeded, GOVERNANCE_ROW, type BootAdmission, type ComposedRow } from '@deepseek-ai/dsh-network-host-admission/boot'

export { assertGovernanceComposed, bindAdmission, GOVERNANCE_ROW } from '@deepseek-ai/dsh-network-host-admission/boot'
export type { BootAdmission, ComposedRow } from '@deepseek-ai/dsh-network-host-admission/boot'

/** Id of the row that binds the restricted host admission client of a managed start. */
const HOST_ADMISSION_ROW = 'network-host-admission'

/** Id of the row that mounts the network gate beside the authority of a managed start. */
const GATE_ROW = 'network-gate'

/** One row a managed start layers over the composition: its id, its plugin, and the config it is given. */
interface LayeredRow {
  readonly id: string
  readonly name: string
  readonly config?: Record<string, string>
}

/** One governance row a managed start configures in place where the composition already holds it. */
interface GovernanceRow extends LayeredRow {
  readonly config: Record<string, string>
}

/** What the entry knows about itself when it asks the host. */
export interface BootAdmissionOptions {
  /** The configured Harness home; absent means standard `DSH_HOME` resolution. */
  readonly home?: string
  /** Absolute path of the installation's `package.json`; the execution domain grants it read-only. */
  readonly installAnchor?: string
  /** The registration file to read; absent means the system path or `$DSH_HOST_ADMISSION`. */
  readonly registration?: string
}

/**
 * Adjudicate this start against the host admission provider.
 * Where no provider is installed for this account the start is unmanaged and nothing changes.
 * A governed start that is not yet confined never returns here: the process is run again inside its execution domain.
 * @param options - the home, the installation, and the registration file.
 * @returns the verdict the entry binds to its tree.
 * @throws `HostRefused` when the host refused the start, and an error naming `HOST_UNAVAILABLE` when it cannot be reached.
 */
export async function admitBoot(options: BootAdmissionOptions = {}): Promise<BootAdmission> {
  const admission = await admitStart({
    home: options.home ?? resolveDshHome(),
    ...(options.registration === undefined ? {} : { registration: options.registration }),
    process: { node: process.execPath, anchor: options.installAnchor ?? process.cwd(), directory: process.cwd() },
  })
  confineIfNeeded(admission)
  return admission
}

/**
 * Layer the rows a managed start must mount over the composition patches.
 * A managed start is the governed instance of its OS account: its network authority serves the resolved home, its
 * network gate enforces that authority where the process sends and receives, and its restricted host client reads the
 * registration file the boot was adjudicated against.
 * The authority injects `storageDomain`, so the storage rows the web-app bundle composes are layered first where the
 * composition holds none: `storage`, `storage-json` with its root under the home, and `storage-domain` over the `json` backend.
 * A governance row the composition already holds is configured in place, a storage row it already holds stays untouched,
 * and an absent one is inserted, so the layer never duplicates a row.
 * @param patches - composition patches of the entry, extended in place.
 * @param admission - the host's verdict for this start.
 * @param home - the resolved Harness home.
 * @param registration - the registration file the boot read.
 * @param rows - the composition as it stands before this layer.
 * @returns the patches the Loader receives; every start but a managed one gets them back unchanged.
 */
export function composeGovernance(
  patches: PatchOptions[], admission: BootAdmission, home: string, registration: string, rows: readonly ComposedRow[],
): PatchOptions[] {
  if (admission.kind !== 'admitted' || admission.verdict.kind !== 'managed') return patches
  for (const { id, name, config } of storageRows(home)) {
    if (rows.some(row => row.id === id)) continue
    patches.push({ insert: [{ id, name, ...(config === undefined ? {} : { config }) }] })
  }
  const governed: readonly GovernanceRow[] = [
    { id: GOVERNANCE_ROW, name: '@deepseek-ai/dsh-network-authority', config: { dshHome: home } },
    { id: GATE_ROW, name: '@deepseek-ai/dsh-network-gate', config: { dshHome: home } },
    { id: HOST_ADMISSION_ROW, name: '@deepseek-ai/dsh-network-host-admission', config: { registration } },
  ]
  for (const { id, name, config } of governed) {
    patches.push(rows.some(row => row.id === id) ? { id, config } : { insert: [{ id, name, config }] })
  }
  return patches
}

/**
 * The storage rows a managed start layers where its composition holds none, in the order the web-app bundle composes them.
 * @param home - the resolved Harness home, whose `storages` directory holds the JSON backend's records.
 * @returns the rows by id, each with the config the bundle gives it.
 */
function storageRows(home: string): readonly LayeredRow[] {
  return [
    { id: 'storage', name: '@deepseek-ai/dsh-storage' },
    { id: 'storage-json', name: '@deepseek-ai/dsh-storage-json', config: { root: join(home, 'storages') } },
    { id: 'storage-domain', name: '@deepseek-ai/dsh-storage-domain', config: { backend: 'json' } },
  ]
}
