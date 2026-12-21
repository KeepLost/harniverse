/**
 * Browser half of the instance network management surface: the dashboard 实例网络
 * tab over the network authority's owner-administered Remotes, refreshed by the
 * forwarded network decision and acknowledgement events.
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-network-authority/remote'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-dashboard/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { NetworkAuditRequest, NetworkRelationRequest } from '@deepseek-ai/dsh-network-authority/types'
import { NetworkView } from './NetworkView.tsx'
import { en, NS, zh, type NetworkAdminKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' { interface LocaleNamespaceMap { networkAdmin: NetworkAdminKey } }

export const inject = ['slots', 'locale', 'remote', 'remote.network']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'ui-network-admin: dictionaries')
  const t = ctx.locale.bind(NS)
  // Forwarded network events bump this tick; the view re-reads the overview on every bump.
  const listeners = new Set<() => void>()
  let tick = 0
  const networkTick = {
    getSnapshot: (): number => tick,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const bump = (): void => {
    tick += 1
    for (const listener of listeners) listener()
  }
  ctx.effect(() => ctx.remote.$on('network/decision', bump), 'ui-network-admin: decision refresh')
  ctx.effect(() => ctx.remote.$on('network/ack', bump), 'ui-network-admin: ack refresh')
  ctx.slots.inject('dashboard.center.tab', () => ctx.slots.register({
    name: 'dashboard.center.tab', id: 'network', order: 50, locale: NS, label: () => t('nav'),
    inject: () => ({
      hooks: { networkTick },
      overview: () => ctx.remote.network.overview(),
      relation: (input: NetworkRelationRequest) => ctx.remote.network.relation(input),
      audit: (input: NetworkAuditRequest) => ctx.remote.network.audit(input),
      create: (input: {}) => ctx.remote.network.create(input),
    }),
  }, NetworkView))
}
