/**
 * The model's provider list for one web capability: the usable providers by id
 * with the one-line description each registration declared, and the choice and
 * retry rule that applies to them.
 * @module @deepseek-ai/dsh-tool-web
 */

import type { Context } from '@deepseek-ai/cordis'
import type { WebProviderCapability } from '@deepseek-ai/dsh-web'

/**
 * Render the provider-list context line for one capability. Only providers
 * usable right now are named — a provider the deployment has not configured or
 * allowed is not a choice, so the model never spends a call on it — and they
 * are named in id order: the registry lists in registration order, which is
 * plugin activation timing, and a prompt line must not move with it.
 * @param ctx - context whose `web` seam lists providers.
 * @param capability - the capability the list is for.
 * @returns the `Current web_<capability> providers: …` line.
 */
export function providerListLine(ctx: Context, capability: WebProviderCapability): string {
  const providers = ctx.web.listProviders(capability)
    .filter(provider => provider.available.includes(capability))
    .sort((left, right) => left.id < right.id ? -1 : 1)
    .map(provider => provider.descriptions[capability] === undefined
      ? provider.id
      : `${provider.id} (${provider.descriptions[capability]})`)
  return `Current web_${capability} providers: ${providers.join(', ') || 'none'}. Pass one of these ids as the optional provider parameter; omitting it uses the configured default. A provider result or failure is returned as is, never retried through another provider; when a provider fails or returns a blocked page, you may retry once with a different listed provider.`
}
