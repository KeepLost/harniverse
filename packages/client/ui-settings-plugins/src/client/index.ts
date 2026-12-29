/**
 * Plugins settings surface, browser half — one section whose feature-owned
 * tabs include configurable Host plugin cards and read-only inventory.
 *
 * The section declares `settings.plugins.tab`; its own `configurable` tab then
 * declares `settings.plugin.item` and renders whatever cards were registered
 * into it. The five cards this package ships are the host-plane sections the
 * deployment already exposes; each binds its namespace through the client
 * settings scope, which keeps them unaware of one another and of other tabs.
 * The Web search and Web fetch cards read one staged form, so a vendor that
 * serves both capabilities is configured once.
 */

import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
// Type-only: pulls the web Remote namespace merge (ctx.remote.web) onto the
// client assembly's TypertClientRemote.
import type {} from '@deepseek-ai/dsh-web/remote'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the settings shell's SlotMap merge (the 'settings.section' and
// 'settings.nav.icon' entries) and the ctx.settingsScope Context merge.
// Cross-plugin collaboration goes through the service, never a value import
// (client bundle purity gate).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: the ctx.remote Context merge and the forwarded-event key face.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { AgentLoopCard } from './AgentLoopCard.tsx'
import { BashCard } from './BashCard.tsx'
import { CompactionCard } from './CompactionCard.tsx'
import { ConfigurablePluginsTab } from './ConfigurablePluginsTab.tsx'
import type { ConfigurablePluginsTabInjected } from './ConfigurablePluginsTab.tsx'
import { PluginsNavIcon } from './NavIcon.tsx'
import { PluginsSettingsSection } from './PluginsSettingsSection.tsx'
import type { PluginsSettingsSectionInjected, PluginsSettingsTabEntry } from './PluginsSettingsSection.tsx'
import { SessionTitleCard } from './SessionTitleCard.tsx'
import { MODEL_POLICY_NS, SESSION_TITLE_NS, SessionTitleCardController } from './session-title-card-controller.ts'
import { WebFetchCard } from './WebFetchCard.tsx'
import { WebSearchCard } from './WebSearchCard.tsx'
import { AGENT_LOOP_NS, AgentLoopCardController } from './agent-loop-card-controller.ts'
import { SHELL_NS, BashCardController } from './bash-card-controller.ts'
import { COMPACTION_NS, CompactionCardController } from './compaction-card-controller.ts'
import {
  WEB_FIRECRAWL_NS, WEB_NS, WEB_SEARCH_BRAVE_NS, WEB_SEARCH_CLOUDFLARE_NS, WEB_SEARCH_DEEPSEEK_NS,
  WEB_SEARCH_EXA_NS, WEB_SEARCH_KAGI_NS, WEB_SEARCH_PERPLEXITY_NS, WEB_SEARCH_TAVILY_NS,
  WebSearchCardController,
} from './web-search-card-controller.ts'
import { en, zh } from './locales.ts'

export type { PluginsSettingsSectionInjected, PluginsSettingsSectionProps } from './PluginsSettingsSection.tsx'
export type { ConfigurablePluginsTabInjected, ConfigurablePluginsTabProps } from './ConfigurablePluginsTab.tsx'
export type { PluginCardProps } from './PluginCard.tsx'
export type { SettingsPluginItemOwnerProps } from './slot-contract.ts'
export type { FieldProps } from './fields.tsx'
export type {
  CardActions, CardFieldSpec, CardFieldState, CardSecretSpec, CardShell,
} from './card-form.ts'
export type { AgentLoopCardFace, AgentLoopCardState } from './agent-loop-card-controller.ts'
export type { BashCardFace, BashCardState } from './bash-card-controller.ts'
export type { CompactionCardFace, CompactionCardState } from './compaction-card-controller.ts'
export type { SessionTitleCardFace, SessionTitleCardState } from './session-title-card-controller.ts'
export type { WebSearchCardFace, WebSearchCardState } from './web-search-card-controller.ts'

/** Dictionary namespace owned by this plugin. */
const NS = 'settings.plugins'

/** Required services (cordis fiber inject). */
export const inject = ['slots', 'locale', 'connection', 'remote', 'settingsScope']

/**
 * Mount the plugin configuration section and the cards this package ships.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const { api } = ctx.get('connection') as ConnectionHandle
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-settings-plugins: section dictionaries')

  const bash = new BashCardController(ctx.settingsScope.bind({ namespace: SHELL_NS }))
  const agentLoop = new AgentLoopCardController(ctx.settingsScope.bind({ namespace: AGENT_LOOP_NS }))
  const compaction = new CompactionCardController(ctx.settingsScope.bind({ namespace: COMPACTION_NS }))
  const sessionTitle = new SessionTitleCardController({
    scope: ctx.settingsScope.bind({ namespace: SESSION_TITLE_NS }),
    policy: ctx.settingsScope.bind({ namespace: MODEL_POLICY_NS }),
    api,
    describe: ctx.settingsScope.describe(),
  })
  const webSearch = new WebSearchCardController({
    selector: ctx.settingsScope.bind({ namespace: WEB_NS }),
    deepseek: ctx.settingsScope.bind({ namespace: WEB_SEARCH_DEEPSEEK_NS }),
    exa: ctx.settingsScope.bind({ namespace: WEB_SEARCH_EXA_NS }),
    perplexity: ctx.settingsScope.bind({ namespace: WEB_SEARCH_PERPLEXITY_NS }),
    tavily: ctx.settingsScope.bind({ namespace: WEB_SEARCH_TAVILY_NS }),
    brave: ctx.settingsScope.bind({ namespace: WEB_SEARCH_BRAVE_NS }),
    kagi: ctx.settingsScope.bind({ namespace: WEB_SEARCH_KAGI_NS }),
    cloudflare: ctx.settingsScope.bind({ namespace: WEB_SEARCH_CLOUDFLARE_NS }),
    firecrawl: ctx.settingsScope.bind({ namespace: WEB_FIRECRAWL_NS }),
  }, api, {
    list: async () => {
      const result = await ctx.remote.web.listProviders()
      return result.ok ? result.value : []
    },
  })

  // The provider topology changes with plugin lifetimes, not settings writes;
  // the forwarded registry event is the one signal to re-enumerate the menus.
  ctx.effect(
    () => ctx.remote.$on('web/providers-changed', () => { webSearch.providersChanged() }),
    'ui-settings-plugins: web provider directory changes',
  )

  // The credential a card reports is not part of any settings section, so its
  // scope publishes nothing when one is written. This is the only signal that
  // a key written on another surface reached the Host.
  ctx.effect(
    () => ctx.remote.$on('credentials/updated', (ref) => { webSearch.refreshCredential(ref) }),
    'ui-settings-plugins: credential invalidations',
  )

  // The model catalog moves with adapter topology and with edits to a
  // configurable provider's model list; both reach the browser as forwarded events.
  ctx.effect(() => {
    const disposers = [
      ctx.remote.$on('llm/adapters-updated', () => { sessionTitle.catalogChanged() }),
      ctx.remote.$on('settings/document-updated', () => { sessionTitle.catalogChanged() }),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'ui-settings-plugins: model catalog changes')

  let tabsVersion = -1
  let tabsRevision = -1
  let tabs: readonly PluginsSettingsTabEntry[] = []
  const sectionInjected = (): PluginsSettingsSectionInjected => ({
    hooks: {
      tabs: {
        getSnapshot: () => {
          const version = ctx.slots.getVersion('settings.plugins.tab')
          const revision = ctx.locale.getSnapshot().revision
          if (version !== tabsVersion || revision !== tabsRevision) {
            tabsVersion = version
            tabsRevision = revision
            tabs = ctx.slots.entries('settings.plugins.tab')
              .map(entry => ({
                /* v8 ignore next -- list-slot registration requires id */
                id: entry.options.id ?? '',
                order: entry.options.order ?? 0,
                label: resolveSlotLabel(entry.options.label) ?? '',
              }))
              .sort((a, b) => a.order - b.order)
          }
          return tabs
        },
        subscribe: (listener) => {
          const offLedger = ctx.slots.subscribe('settings.plugins.tab', listener)
          const offLocale = ctx.locale.subscribe(listener)
          return () => {
            offLedger()
            offLocale()
          }
        },
      },
    },
  })

  // This package owns the one Plugins navigation entry and the tab chrome;
  // feature plugins contribute pages without competing for Settings nav rows.
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'plugins',
    order: 15,
    label: () => t('nav'),
    locale: NS,
    inject: sectionInjected,
    children: { 'settings.plugins.tab': { kind: 'list', scope: 'root' } },
  }, PluginsSettingsSection))
  ctx.slots.inject('settings.nav.icon', () => ctx.slots.register({
    name: 'settings.nav.icon',
    key: 'plugins',
  }, PluginsNavIcon))

  // The existing configuration page is one ordinary tab. It keeps ownership
  // of the card slot and the shipped card contributions below.
  ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
    name: 'settings.plugins.tab',
    id: 'configurable',
    order: 0,
    label: () => t('configurableTab'),
    locale: NS,
    inject: (): ConfigurablePluginsTabInjected => ({
      cardCount: ctx.slots.entries('settings.plugin.item').length,
    }),
    children: { 'settings.plugin.item': { kind: 'list', scope: 'root' } },
  }, ConfigurablePluginsTab))

  ctx.slots.inject('settings.plugin.item', function* () {
    yield ctx.slots.register({
      name: 'settings.plugin.item',
      id: 'bash',
      order: 0,
      locale: NS,
      inject: () => bash.inject(),
    }, BashCard)
    yield ctx.slots.register({
      name: 'settings.plugin.item',
      id: 'agent-loop',
      order: 10,
      locale: NS,
      inject: () => agentLoop.inject(),
    }, AgentLoopCard)
    yield ctx.slots.register({
      name: 'settings.plugin.item',
      id: 'compaction',
      order: 20,
      locale: NS,
      inject: () => compaction.inject(),
    }, CompactionCard)
    yield ctx.slots.register({
      name: 'settings.plugin.item',
      id: 'web-search',
      order: 30,
      locale: NS,
      inject: () => webSearch.inject(),
    }, WebSearchCard)
    // The fetch card reads the same staged form: one controller, one Save.
    yield ctx.slots.register({
      name: 'settings.plugin.item',
      id: 'web-fetch',
      order: 40,
      locale: NS,
      inject: () => webSearch.inject(),
    }, WebFetchCard)
    yield ctx.slots.register({
      name: 'settings.plugin.item',
      id: 'session-title',
      order: 50,
      locale: NS,
      inject: () => sessionTitle.inject(),
    }, SessionTitleCard)
  })
}
