/**
 * Host account admission at boot: the one adjudication every entry runs before it takes a lease.
 * The provider's verdict decides whether the start may proceed and whether the process must first confine itself;
 * nothing here branches on a profile name.
 * @module @deepseek-ai/dsh-app-boot/admission
 */

import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { admitStart, confineIfNeeded, type BootAdmission } from '@deepseek-ai/dsh-network-host-admission/boot'

export { assertGovernanceComposed, bindAdmission, GOVERNANCE_ROW } from '@deepseek-ai/dsh-network-host-admission/boot'
export type { BootAdmission } from '@deepseek-ai/dsh-network-host-admission/boot'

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
