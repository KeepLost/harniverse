/** `dsh host-admission`: run the host account admission service until the process is told to stop. */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { HostAccountId } from '@deepseek-ai/dsh-network-governance'
import { runHostAdmission, type HostDaemonOptions } from '@deepseek-ai/dsh-network-host-admission/daemon'

/**
 * Serve the listed accounts and return once SIGINT or SIGTERM asks the service to stop.
 * @param options - the state directory, the socket root, the registration file, and the accounts.
 */
export async function runHostAdmissionCommand(
  options: Omit<HostDaemonOptions, 'accounts'> & { readonly accounts: readonly string[] },
): Promise<void> {
  const daemon = await runHostAdmission({ ...options, accounts: options.accounts.map(account => brandString<HostAccountId>(account)) })
  process.stderr.write(`host admission: serving ${options.accounts.join(', ')}\n`)
  await new Promise<void>((resolve) => {
    const stop = (): void => { resolve() }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  await daemon.close()
}
