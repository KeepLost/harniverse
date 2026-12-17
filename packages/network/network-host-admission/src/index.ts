/**
 * Host admission client plugin: binds an admitted process to its host service for the plugins that reserve, release, and report revisions.
 * The boot-time half lives in `@deepseek-ai/dsh-network-host-admission/boot`; this row only publishes what an admitted start obtained.
 * @module @deepseek-ai/dsh-network-host-admission
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { currentAccount, readRegistration, registrationPath } from './admit.ts'
import { HostClient, socketPath } from './protocol.ts'

export type * from './types.ts'

/** Cordis plugin name. */
export const name = 'network-host-admission'

/** Plugin configuration. */
export interface Config {
  /** Registration file to read; absent means the system path or `$DSH_HOST_ADMISSION`. */
  readonly registration?: string
}

/** Config schema. */
export const Config: z<Config> = z.object({ registration: z.string() })

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Restricted client of the host admission service; present only where a provider is installed for this account. */
    networkHostClient: HostClient
  }
}

/**
 * Publish the host client when a provider is installed for this account.
 * @param ctx - owning Cordis Context.
 * @param config - validated plugin configuration.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const registration = await readRegistration(config.registration ?? registrationPath())
  const account = currentAccount()
  if (registration === undefined || account === undefined || !registration.accounts.includes(account)) return
  const client = new HostClient(socketPath(registration.socketRoot, account))
  ctx.provide('networkHostClient', client)
  ctx.effect(() => () => { client.close() })
}
