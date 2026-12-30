/**
 * Schedules management plugin, browser half: the dashboard 定时任务 tab and
 * the 定时任务 group of the background-task surface. The tab covers every
 * stored schedule (create/edit drawer, pause/resume, delete) over the global
 * Remote surface; the group covers the schedules delivering into the viewed
 * session over the session-owned verbs. Both re-read on one shared tick:
 * every scheduler change the Host forwards moves it, and so does a finished
 * reconnect.
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
// Type-only: pulls the generated Remote API and ctx.remote merge through the Client assembly boundary.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ConnectionHandle, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: loads the scheduler namespace merge onto TypertClientRemote.
import type {} from '@deepseek-ai/dsh-scheduler/remote'
// Type-only: pulls the ui-jobs `jobs.group` slot merge (the background-task surface's group list).
import type {} from '@deepseek-ai/dsh-client-ui-jobs/client'
// Type-only: pulls the ui-dashboard SlotMap merge (the dashboard tab list).
import type {} from '@deepseek-ai/dsh-client-ui-dashboard/client'
// Type-only: pulls the ctx.layout Context merge (center-view occupancy).
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { ScheduleTab, type ScheduleTabFace } from './ScheduleTab.tsx'
import { ScheduleListGroup, type ScheduleListFace } from './ScheduleListGroup.tsx'
import { en, NS, zh, type ScheduleKey } from './locales.ts'
import { registerScheduleShortcuts } from './shortcuts.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Schedule management copy. */
    'schedule': ScheduleKey
  }
}

export type {
  ScheduleListGroupProps,
  ScheduleListActions,
  ScheduleListFace,
  ScheduleStatusPatch,
  ScheduleTickSource,
} from './ScheduleListGroup.tsx'
export type { ScheduleTabActions, ScheduleTabFace, ScheduleTabProps } from './ScheduleTab.tsx'

export const inject = ['sessions', 'slots', 'locale', 'remote', 'remote.scheduler', 'connection']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-scheduler: dictionaries')
  registerScheduleShortcuts(ctx)
  // Forwarded scheduler change events bump this tick, and both surfaces
  // re-read on every bump; the Remote stays the single source of truth.
  const listeners = new Set<() => void>()
  let tick = 0
  const scheduleTick = {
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
  ctx.effect(() => ctx.remote.$on('scheduler/change', bump), 'ui-scheduler: change refresh')
  // The Host forwards events only while a stream is open, so a change during
  // a disconnected gap arrives as no event; the recovered connection re-reads.
  const { health } = ctx.get('connection') as ConnectionHandle
  ctx.effect(() => health.subscribe(() => {
    if (health.getSnapshot() === 'connected') bump()
  }), 'ui-scheduler: reconnect refresh')
  // After the built-in background-job group (order 20): durable prompts list last.
  ctx.slots.inject(
    'jobs.group',
    () => ctx.slots.register({
      name: 'jobs.group',
      id: 'schedule-list',
      order: 30,
      locale: NS,
      // `list` returns the schedules delivering into this session; `update` and
      // `delete` operate under the scheduler's existing management rules.
      inject: (sessionId: SessionId): ScheduleListFace => ({
        onRefresh: () => ctx.remote.scheduler.list(sessionId),
        onUpdate: (id, patch) => ctx.remote.scheduler.update(sessionId, id, patch),
        onRemove: id => ctx.remote.scheduler.delete(sessionId, id),
        hooks: { scheduleTick },
      }),
    }, ScheduleListGroup),
  )
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('dashboard.center.tab', () => ctx.slots.register({
    name: 'dashboard.center.tab',
    id: 'schedules',
    order: 10,
    locale: NS,
    label: () => t('view.nav'),
    inject: (): ScheduleTabFace => ({
      systemTimeZone: () => ctx.remote.scheduler.systemTimeZone(),
      listAll: () => ctx.remote.scheduler.listAll(),
      runPage: (scheduleId, before) => ctx.remote.scheduler.runPage({ scheduleId, ...before === undefined ? {} : { before } }),
      runNow: id => ctx.remote.scheduler.runNow(id),
      preview: rule => ctx.remote.scheduler.preview(rule),
      createGlobal: input => ctx.remote.scheduler.createGlobal(input),
      create: (sessionId, input) => ctx.remote.scheduler.create(sessionId, input),
      update: (id, patch) => ctx.remote.scheduler.updateAny(id, patch),
      remove: id => ctx.remote.scheduler.deleteAny(id),
      hooks: { scheduleTick },
    }),
  }, ScheduleTab))
}
