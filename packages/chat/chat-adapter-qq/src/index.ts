/**
 * QQ provider for the unified chat adapter registry. It registers the QQ platform descriptor
 * and one adapter per configured app; the AppSecret is a credential reference resolved at every
 * token fetch, never configuration.
 * @module @deepseek-ai/dsh-chat-adapter-qq
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { mountApp, qqDescriptor } from './platform.ts'

/** One configured app as the row accepts it. */
export interface AppRow {
  /** Bot AppID; a number is accepted because YAML reads an unquoted AppID as one. */
  appId: string | number
  /** Credential reference holding the AppSecret. */
  secretRef: string
  /** Talk to the sandbox API instead of the production one. */
  sandbox: boolean
}

/** Provider configuration. */
export interface Config {
  /** One adapter is registered per configured app. */
  apps: AppRow[]
}

/** Loader validation for the provider row. */
export const Config: z<Config> = z.object({
  apps: z.array(z.object({
    appId: z.union([z.string(), z.number()]).required(),
    secretRef: z.string().required(),
    sandbox: z.boolean().default(false),
  })).default([]),
})

/** Stable Cordis plugin name. */
export const name = 'chat-adapter-qq'
/** Services required before the provider can register. */
export const inject = ['chatAdapters', 'credentials']

/**
 * Register the QQ platform descriptor and one adapter per configured app. The secret must
 * resolve now: a missing credential or a malformed AppID fails the mount instead of a later
 * connection attempt.
 * @param ctx - plugin context owning the registrations.
 * @param config - configured apps; an empty list registers the platform only.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  ctx.effect(() => ctx.chatAdapters.registerPlatform(qqDescriptor))
  for (const app of config.apps) await mountApp(ctx, { appId: String(app.appId), secretRef: app.secretRef, sandbox: app.sandbox })
}
