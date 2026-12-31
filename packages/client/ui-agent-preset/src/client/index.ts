/**
 * Agent-preset surface plugin, browser half — four surfaces over one roster:
 * a General-settings row for the default preset, a chip on the new-session
 * screen for the session about to start, a read-only label in the session
 * header, and a settings section that manages the roster (copy, delete,
 * default, and the way into a preset's own files). A preset that asks
 * something before a session starts — which external agent to drive — asks
 * it from the chip, one choice at a time.
 *
 * A running session keeps the composition it began with (the host refuses to
 * adopt an existing session under a different preset). That is what splits
 * the choice from the display: the General row and the hero chip are both
 * before-the-fact, while the header only reports what a session already runs.
 */

import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the ctx.remote merge and the forwarded-event key face
// (the settings invalidation rides the allowlist) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the settings shell's SlotMap merge (the 'settings.section' and 'settings.nav.icon' entries).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: pulls the roster's `presetDetail` projection key, the qualifier the
// session header reads after a preset's name.
import type {} from '@deepseek-ai/dsh-agent-presets/types'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { AgentPresetNavIcon } from './NavIcon.tsx'
import { AgentPresetLabel } from './AgentPresetLabel.tsx'
import type { AgentPresetLabelInjected } from './AgentPresetLabel.tsx'
import { AgentPresetRow } from './AgentPresetRow.tsx'
import type { AgentPresetRowInjected } from './AgentPresetRow.tsx'
import { AgentPresetSeat } from './AgentPresetSeat.tsx'
import { ToolPlanButton } from './ToolPlanDialog.tsx'
import type { ToolPlanInjected } from './ToolPlanDialog.tsx'
import { ToolPlanController } from './tool-plan-store.ts'
import type { AgentPresetSeatInjected } from './AgentPresetSeat.tsx'
import { AgentPresetSection } from './AgentPresetSection.tsx'
import type { AgentPresetSectionInjected } from './AgentPresetSection.tsx'
import { AgentPresetSeatController } from './seat-store.ts'
import type { SeatSessionSummary } from './seat-store.ts'
import { AgentPresetSectionController } from './section-store.ts'
import { en, zh } from './locales.ts'
import { registerAgentPresetShortcuts } from './shortcuts.ts'
import { AGENT_PRESET_SETTINGS_NS, AgentPresetSettingsController } from './settings-store.ts'

export type { AgentPresetLabelInjected, AgentPresetLabelProps } from './AgentPresetLabel.tsx'
export type { AgentPresetRowInjected, AgentPresetRowProps } from './AgentPresetRow.tsx'
export type { AgentPresetSeatInjected, AgentPresetSeatProps } from './AgentPresetSeat.tsx'
export type { AgentPresetSectionInjected, AgentPresetSectionProps } from './AgentPresetSection.tsx'
export type { ToolPlanButtonProps, ToolPlanDialogProps, ToolPlanInjected } from './ToolPlanDialog.tsx'
export type { ToolPlanMemberMode, ToolPlanMemberView, ToolPlanOverride, ToolPlanState, ToolPlanView } from './tool-plan-store.ts'
export type {
  AgentPresetAsking, AgentPresetChoiceOption, AgentPresetChoiceValueOption, AgentPresetSeatState, SeatSessionSummary,
} from './seat-store.ts'
export {
  draftBlocker, type AgentPresetSectionState, type CopyDraft, type PresetRow, type PresetView,
} from './section-store.ts'
export type { AgentPresetOption, AgentPresetSettingsState } from './settings-store.ts'
export { AGENT_PRESET_SETTINGS_NS, writeDefaultPreset } from './settings-store.ts'

/** Required services (cordis fiber inject). */
export const inject = ['slots', 'locale', 'connection', 'remote', 'settingsScope']

/**
 * Mount the General-settings row.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const { api } = ctx.get('connection') as ConnectionHandle
  registerAgentPresetShortcuts(ctx)
  const describeFace = ctx.settingsScope.describe()
  const controller = new AgentPresetSettingsController(api, describeFace)
  // One roster, four surfaces. The chip is registered in a later scope, so it
  // subscribes here rather than being reached from this one.
  const rosterReaders = new Set<() => void>()
  const section = new AgentPresetSectionController(api, describeFace)
  const principalConsumers = new Set<{
    active(): boolean
    reset(): void
    load(): Promise<void>
    reload: boolean
  }>([
    {
      active: () => controller.store.getSnapshot().status !== 'idle',
      reset: () => { controller.reset() },
      load: () => controller.load(),
      reload: false,
    },
    {
      active: () => section.store.getSnapshot().status !== 'idle',
      reset: () => { section.reset() },
      load: () => section.load(),
      reload: false,
    },
  ])
  ctx.effect(() => {
    let fence = describeFace.writeFence()
    return describeFace.subscribe(() => {
      const next = describeFace.writeFence()
      if (next === fence) return
      fence = next
      for (const consumer of principalConsumers) {
        consumer.reload ||= consumer.active()
        consumer.reset()
      }
      if (!describeFace.isCurrent(next)) return
      for (const consumer of principalConsumers) {
        if (!consumer.reload) continue
        consumer.reload = false
        void consumer.load()
      }
    })
  }, 'ui-agent-preset: authenticated principal reset')

  ctx.effect(() => ctx.locale.register('settings.agentPreset', { zh, en }), 'ui-agent-preset: settings row dictionaries')

  const injected = (): AgentPresetRowInjected => ({
    hooks: { agentPreset: controller.store },
    load: () => controller.load(),
    select: (id: string) => controller.select(id),
  })

  ctx.effect(() => {
    // The roster is a live directory and the default is a settings field, so
    // both an external settings edit and a reconnect can move this row.
    const refresh = (): void => {
      void controller.load()
      // The section reads the same roster and marks the same default, so a
      // change made from either surface converges both.
      if (section.store.getSnapshot().status !== 'idle') void section.load()
    }
    const disposers = [
      ctx.remote.$on('settings/document-updated', (ns) => {
        if (ns !== AGENT_PRESET_SETTINGS_NS) return
        refresh()
      }),
      ctx.remote.$on('agent-presets/change', () => {
        if (controller.store.getSnapshot().status !== 'idle') void controller.load()
        if (section.store.getSnapshot().status !== 'idle') void section.load()
        for (const read of rosterReaders) read()
      }),
    ]
    return () => { for (const dispose of disposers) dispose() }
  }, 'ui-agent-preset: settings refresh')

  // The settings section's conversational authoring entry: stage the
  // self-referential preset and land a new session on it. Bound inside the
  // conversation scope below (the seat and the session flow live there) and
  // unbound with it, so the section's face reads the current binding per
  // render and simply hides the button while no flow exists.
  let creatorDraft: (() => void) | undefined

  // The new-session chip and the header label: one controller, because the
  // staged choice belongs to the flow rather than to any one session.
  ctx.inject(['slots', 'conversation', 'sessions', 'workspaces'], (scope: ClientContext) => {
    const api = (scope.get('connection') as ConnectionHandle).api
    const seat = new AgentPresetSeatController(api, (): SeatSessionSummary | undefined => {
      const state = scope.sessions.list.getSnapshot()
      const summary = state.current === undefined ? undefined : state.byId[state.current]
      return summary === undefined
        ? undefined
        : {
          id: summary.id,
          blank: summary.blank,
          ...summary.agentProfile === undefined ? {} : { agentProfile: summary.agentProfile },
        }
    }, (agentProfile, choices) => scope.workspaces.startSession(undefined, agentProfile, undefined, undefined, choices), describeFace)
    const seatPrincipal = {
      active: () => seat.store.getSnapshot().options.length > 0 || seat.store.getSnapshot().current !== '',
      reset: () => { seat.reset() },
      load: () => seat.load(),
      reload: false,
    }
    principalConsumers.add(seatPrincipal)

    const seatInjected = (): AgentPresetSeatInjected => ({
      hooks: { agentPresetSeat: seat.store },
      load: () => seat.load(),
      select: (id: string) => seat.select(id),
      choose: (choiceId: string, value: string) => seat.choose(choiceId, value),
      reask: () => seat.reask(),
      cancelAsking: () => { seat.cancelAsking() },
      introduced: () => { seat.introduced() },
    })

    const labelInjected = (): AgentPresetLabelInjected => ({
      hooks: { agentPresets: controller.store },
      load: () => controller.load(),
    })

    // The tool plan editor belongs to the open session, so it lives with the
    // header label: one controller, one open editor at a time.
    const plan = new ToolPlanController(api)
    const planPrincipal = {
      active: () => plan.store.getSnapshot().status !== 'idle',
      reset: () => { plan.reset() },
      load: () => Promise.resolve(),
      reload: false,
    }
    principalConsumers.add(planPrincipal)
    const planInjected = (): ToolPlanInjected => ({
      hooks: { toolPlan: plan.store },
      open: (id: string) => plan.open(id),
      close: () => { plan.close() },
      load: () => plan.load(),
      setTemplate: (template: string) => plan.setTemplate(template),
      setMember: (id: string, mode, native) => plan.setMember(id, mode, native),
      resetModule: (module: string) => plan.resetModule(module),
      apply: () => plan.apply(),
    })

    scope.effect(() => {
      // Connecting a workspace either creates a blank session or reuses one,
      // and either way the chip's pick predates it — so the stage is applied
      // when the session arrives, not when it was made.
      const stop = scope.sessions.list.subscribe(() => { void seat.apply() })
      // The chip opens on the deployment default, so a default changed from
      // the settings surface moves it too — otherwise the screen that starts
      // the next session keeps offering the previous default until a reload,
      // which is exactly the session the setting claims to govern. A staged
      // pick survives: `load()` prefers it over the refreshed fallback.
      const settingsMoved = scope.remote.$on('settings/document-updated', (ns) => {
        if (ns !== AGENT_PRESET_SETTINGS_NS) return
        void seat.load()
      })
      // Authoring writes a FILE, not a setting, so nothing on the wire
      // announces it — without this the screen that starts the next session
      // keeps offering the roster as it stood when the chip first loaded, and
      // a preset authored to be used is missing from the one place it is used.
      const readRoster = (): void => { void seat.load() }
      rosterReaders.add(readRoster)
      // Stage the creator profile, then mint a distinct Session with it.
      creatorDraft = () => {
        // The introduce cue makes the chip announce the pick the user never
        // made on this screen — the stage happened back in settings.
        seat.stage('cordis', true)
        void scope.workspaces.startSession(undefined, 'cordis')
      }
      const chip = scope.slots.register({
        name: 'conversation.hero.agentPreset',
        locale: 'settings.agentPreset',
        inject: seatInjected,
      }, AgentPresetSeat)
      const label = scope.slots.register({
        name: 'conversation.session.header.actions',
        id: 'agent-preset',
        // Static session context occupies the header's leading negative-order band.
        order: -10,
        locale: 'settings.agentPreset',
        inject: labelInjected,
      }, AgentPresetLabel)
      const editor = scope.slots.register({
        name: 'conversation.session.header.actions',
        id: 'tool-plan',
        order: -9,
        locale: 'settings.agentPreset',
        inject: planInjected,
      }, ToolPlanButton)
      return () => {
        stop()
        settingsMoved()
        rosterReaders.delete(readRoster)
        creatorDraft = undefined
        chip()
        label()
        editor()
        principalConsumers.delete(seatPrincipal)
        principalConsumers.delete(planPrincipal)
      }
    }, 'ui-agent-preset: new-session chip and header label')
  })

  const sectionInjected = (): AgentPresetSectionInjected => ({
    hooks: { agentPresetSection: section.store },
    load: () => section.load(),
    view: (id: string) => section.view(id),
    closeView: () => { section.closeView() },
    beginCopy: (from: string) => { section.beginCopy(from) },
    cancelCopy: () => { section.cancelCopy() },
    setCopyId: (id: string) => { section.setCopyId(id) },
    setCopyName: (name: string) => { section.setCopyName(name) },
    confirmCopy: () => section.confirmCopy(),
    openLocation: (id: string) => section.openLocation(id),
    ...creatorDraft === undefined ? {} : { startCreatorDraft: creatorDraft },
    confirmDelete: (id: string | null) => { section.confirmDelete(id) },
    remove: () => section.remove(),
    makeDefault: (id: string) => section.makeDefault(id),
  })

  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'agent-preset',
    order: -25,
    locale: 'settings.agentPreset',
    inject: injected,
  }, AgentPresetRow))
  // Ordered after Models: choosing a model is routine, and composing an
  // agent is the deployment-shaping act behind it.
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'agent-presets',
    order: 20,
    label: () => ctx.locale.bind('settings.agentPreset')('nav'),
    locale: 'settings.agentPreset',
    inject: sectionInjected,
  }, AgentPresetSection))
  ctx.slots.inject('settings.nav.icon', () => ctx.slots.register({
    name: 'settings.nav.icon',
    key: 'agent-presets',
  }, AgentPresetNavIcon))
}
