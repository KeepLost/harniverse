/**
 * ui-scheduler plugin halves: the browser entry's dictionary, dashboard tab,
 * and background-task schedule group registrations against the real
 * SlotRegistry (with
 * fiber teardown proving removal — HMR safety), the inert node entry, and
 * the invariant companion's ownership reservation.
 */
import { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { describe, expect, it, vi } from 'vitest'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { stubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import { apply, inject } from '../src/client/index.ts'
import { apply as applyNode } from '../src/index.ts'
import * as ScheduleInvariant from '../src/invariant.ts'
import type { ScheduleTickSource } from '../src/client/ScheduleListGroup.tsx'
import { en, NS, zh } from '../src/client/locales.ts'

/** Slot ledger reader: entry ids currently registered in the surface's group list. */
function groupEntryIds(ctx: Context): (string | undefined)[] {
  return ctx.slots
    .entries('jobs.group')
    .map(entry => entry.options.id)
}

/** One registration captured while the plugin applies. */
interface CapturedRegistration { options: Record<string, unknown>; component: unknown }

/** Boot the browser half over a real slot tree declaring the group list and the tab ring. */
async function bench(): Promise<{
  ctx: Context
  fiber: ReturnType<Context['plugin']>
  captured: CapturedRegistration[]
  /** Event names the plugin subscribed to through the Remote face. */
  subscriptions: string[]
  /** The subscribed listeners, aligned with `subscriptions`. */
  forwarded: Array<() => void>
  /** Connection-health observers the plugin registered. */
  healthListeners: Set<() => void>
  /** Move the connection health the observers read next. */
  setHealth: (state: string) => void
  /** Center-view writes the plugin asked the layout for. */
  layoutCalls: string[]
  /** Commands registered over the optional shortcuts edge. */
  registered: Map<string, ShortcutCommand>
}> {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: {
      'jobs.group': { kind: 'list', scope: 'session', inject: { groupClass: 'group', headingClass: 'heading' } },
      'dashboard.center.tab': { kind: 'list', scope: 'global' },
    },
  } as never, () => null)
  ctx.provide('sessions', {})
  // The locale plugin binds a settings scope, which reads the connection
  // handle; the scheduler half also observes its health for reconnects.
  const healthListeners = new Set<() => void>()
  let healthState = 'connected'
  ctx.provide('connection', {
    api: { settings: {} },
    isLoopback: false,
    health: {
      getSnapshot: () => healthState,
      subscribe: (listener: () => void) => { healthListeners.add(listener); return () => { healthListeners.delete(listener) } },
    },
  } as never)
  const subscriptions: string[] = []
  const forwarded: Array<() => void> = []
  ctx.provide('remote', {
    $on: (name: string, listener: () => void) => { subscriptions.push(name); forwarded.push(listener); return () => {} },
    scheduler: {
      list: async () => ({ ok: true, value: [] }),
      create: async () => ({ ok: true, value: undefined }),
      update: async () => ({ ok: true, value: undefined }),
      runs: async () => ({ ok: true, value: [] }),
      delete: async () => ({ ok: true, value: false }),
      listAll: async () => ({ ok: true, value: [] }),
      systemTimeZone: async () => ({ ok: true, value: 'UTC' }),
      updateAny: async () => ({ ok: true, value: undefined }),
      deleteAny: async () => ({ ok: true, value: false }),
      runPage: async () => ({ ok: true, value: { runs: [], hasMore: false } }),
      runNow: async () => ({ ok: true, value: { trigger: 'manual' } }),
      preview: async () => ({ ok: true, value: [1] }),
      createGlobal: async () => ({ ok: true, value: undefined }),
    },
  } as never)
  ctx.provide('remote.scheduler', {
    list: async () => ({ ok: true, value: [] }),
    update: async () => ({ ok: true, value: undefined }),
    remove: async () => ({ ok: true, value: false }),
  } as never)
  ctx.provide('settingsScope', { bind: () => stubSettingsScope().scope } as never)
  const layoutCalls: string[] = []
  ctx.provide('layout', {
    setCenterView: (id: string | undefined, request?: string) => { layoutCalls.push(`${id}${request === undefined ? '' : `:${request}`}`) },
  } as never)
  const registered = new Map<string, ShortcutCommand>()
  ctx.provide('shortcuts', {
    register: (command: ShortcutCommand) => { registered.set(command.id, command); return () => { registered.delete(command.id) } },
  })
  await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()
  const captured: CapturedRegistration[] = []
  const fiber = ctx.plugin({
    inject: [...inject],
    apply: (clientCtx) => {
      const slots = clientCtx.slots as unknown as {
        register: (options: Record<string, unknown>, component: unknown) => () => void
      }
      const inner = slots.register.bind(clientCtx.slots)
      slots.register = (options, component) => {
        captured.push({ options, component })
        return inner(options, component)
      }
      apply(clientCtx)
    },
  })
  await fiber.await()
  return {
    ctx, fiber, captured, subscriptions, forwarded, healthListeners, layoutCalls, registered,
    setHealth: (state: string) => { healthState = state },
  }
}

describe('ui-scheduler browser half', () => {
  it('binds the management-page command to the dashboard tab request over the optional shortcuts edge', async () => {
    const { fiber, layoutCalls, registered } = await bench()
    await vi.waitFor(() => { expect(registered.size).toBe(1) })
    const open = registered.get('schedule.open')!
    expect(open.defaults).toEqual({
      windows: { code: 'KeyS', modifiers: ['alt', 'shift'] },
      linux: { code: 'KeyS', modifiers: ['alt', 'shift'] },
      macos: { code: 'KeyS', modifiers: ['meta', 'alt'] },
    })
    expect(open.label.zh()).toBe('打开定时任务管理页')
    expect(open.label.en()).toBe('Open scheduled tasks page')
    expect(open.group).toBe('select')
    const resolution = open.resolve({ region: 'page', target: null, modal: false })
    expect(resolution.status).toBe('handled')
    if (resolution.status === 'handled') resolution.run()
    expect(layoutCalls).toEqual(['dashboard:schedules'])
    await fiber.dispose()
    expect(registered.size).toBe(0)
  })

  it('declares the services it binds', () => {
    expect(inject).toEqual(['sessions', 'slots', 'locale', 'remote', 'remote.scheduler', 'connection'])
  })

  it('registers the group after the built-in background-job group and nothing in the session header, and fiber teardown removes both (HMR safety)', async () => {
    const { ctx, fiber } = await bench()
    const group = ctx.slots.entries('jobs.group')
    expect(group.map(entry => entry.options.id)).toEqual(['schedule-list'])
    // ui-jobs seats the background-job group at order 20; schedules list after it.
    expect(group[0]?.options.order).toBe(30)
    expect(group[0]?.locale).toBe(NS)
    expect(ctx.slots.spec('conversation.session.header.actions')).toBeUndefined()
    expect(ctx.slots.entries('dashboard.center.tab').map(entry => entry.options.id)).toContain('schedules')
    await fiber.dispose()
    expect(groupEntryIds(ctx)).toEqual([])
    expect(ctx.slots.entries('dashboard.center.tab')).toEqual([])
  })

  it('registers both dictionaries under its own namespace and releases them with the fiber', async () => {
    const { ctx, fiber } = await bench()
    const translate = ctx.locale.bind(NS)
    expect(translate('list.aria')).toBe(zh['list.aria'])
    ctx.locale.setLocale('en')
    expect(translate('list.aria')).toBe(en['list.aria'])

    // Withdrawn dictionaries leave the key unresolved rather than translated.
    await fiber.dispose()
    expect(translate('list.aria')).not.toBe(en['list.aria'])
  })

  it('keeps the English dictionary key-identical to the Chinese source of truth', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('binds the group inject verbs to the scheduler Remote per session', async () => {
    const { ctx, captured } = await bench()
    const registration = captured.find(({ options }) => options['id'] === 'schedule-list')
    expect(registration).toBeDefined()
    expect(registration!.options['name']).toBe('jobs.group')
    const inject = registration!.options['inject'] as (sessionId: string) => {
      onRefresh: () => Promise<unknown>
      onUpdate: (id: string, patch: { status?: 'active' | 'paused' }) => Promise<unknown>
      onRemove: (id: string) => Promise<unknown>
    }
    const calls: unknown[][] = []
    const scheduler = (ctx.get('remote') as unknown as { scheduler: Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined> }).scheduler
    for (const name of ['list', 'update', 'delete']) {
      const verb = scheduler[name]
      scheduler[name] = async (...args: unknown[]) => {
        calls.push([name, ...args])
        if (verb === undefined) throw new Error(`unexpected remote verb: ${name}`)
        return await verb(...args)
      }
    }
    const verbs = inject('session-z')
    await verbs.onRefresh()
    await verbs.onUpdate('sched-9', { status: 'paused' })
    await verbs.onRemove('sched-9')
    expect(calls).toEqual([
      ['list', 'session-z'],
      ['update', 'session-z', 'sched-9', { status: 'paused' }],
      ['delete', 'session-z', 'sched-9'],
    ])
  })

  it('binds the dashboard tab verbs to the global Remote surface', async () => {
    const { ctx, captured } = await bench()
    const registration = captured.find(({ options }) => options['id'] === 'schedules')
    expect(registration).toBeDefined()
    expect((registration!.options['label'] as () => string)()).toBe(zh['view.nav'])
    const inject = registration!.options['inject'] as () => {
      listAll: () => Promise<unknown>
      systemTimeZone: () => Promise<unknown>
      preview: (rule: unknown) => Promise<unknown>
      createGlobal: (input: unknown) => Promise<unknown>
      runPage: (id: string, before?: string) => Promise<unknown>
      runNow: (id: string) => Promise<unknown>
      create: (sessionId: string, input: unknown) => Promise<unknown>
      update: (id: string, patch: unknown) => Promise<unknown>
      remove: (id: string) => Promise<unknown>
    }
    const calls: unknown[][] = []
    const scheduler = (ctx.get('remote') as unknown as { scheduler: Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined> }).scheduler
    for (const name of ['listAll', 'runNow', 'preview', 'runPage', 'createGlobal', 'create', 'updateAny', 'deleteAny']) {
      const verb = scheduler[name]
      scheduler[name] = async (...args: unknown[]) => {
        calls.push([name, ...args])
        if (verb === undefined) throw new Error(`unexpected remote verb: ${name}`)
        return await verb(...args)
      }
    }
    const verbs = inject()
    await expect(verbs.listAll()).resolves.toEqual({ ok: true, value: [] })
    await expect(verbs.systemTimeZone()).resolves.toEqual({ ok: true, value: 'UTC' })
    await expect(verbs.runPage('sched-9')).resolves.toEqual({ ok: true, value: { runs: [], hasMore: false } })
    await expect(verbs.runPage('sched-9', 'cursor')).resolves.toEqual({ ok: true, value: { runs: [], hasMore: false } })
    await expect(verbs.runNow('sched-9')).resolves.toEqual({ ok: true, value: { trigger: 'manual' } })
    await expect(verbs.preview({ kind: 'after' })).resolves.toEqual({ ok: true, value: [1] })
    await expect(verbs.createGlobal({ prompt: 'copy' })).resolves.toEqual({ ok: true, value: undefined })
    await expect(verbs.create('session-z', { prompt: 'new' })).resolves.toEqual({ ok: true, value: undefined })
    await expect(verbs.update('sched-9', { status: 'paused' })).resolves.toEqual({ ok: true, value: undefined })
    await expect(verbs.remove('sched-9')).resolves.toEqual({ ok: true, value: false })
    expect(calls).toEqual([
      ['listAll'],
      ['runPage', { scheduleId: 'sched-9' }],
      ['runPage', { scheduleId: 'sched-9', before: 'cursor' }],
      ['runNow', 'sched-9'],
      ['preview', { kind: 'after' }],
      ['createGlobal', { prompt: 'copy' }],
      ['create', 'session-z', { prompt: 'new' }],
      ['updateAny', 'sched-9', { status: 'paused' }],
      ['deleteAny', 'sched-9'],
    ])
  })

  it('shares one tick between the group and the dashboard tab, moved by forwarded scheduler changes and by a finished reconnect', async () => {
    const { captured, subscriptions, forwarded, healthListeners, setHealth } = await bench()
    expect(subscriptions).toEqual(['scheduler/change'])
    expect(healthListeners.size).toBe(1)
    type TickFace = { hooks: { scheduleTick: ScheduleTickSource } }
    const group = captured.find(({ options }) => options['id'] === 'schedule-list')!.options['inject'] as (sessionId: string) => TickFace
    const tab = captured.find(({ options }) => options['id'] === 'schedules')!.options['inject'] as () => TickFace
    const tick = group('session-z').hooks.scheduleTick
    expect(tab().hooks.scheduleTick).toBe(tick)
    expect(tick.getSnapshot()).toBe(0)
    const heard: number[] = []
    tick.subscribe(() => { heard.push(tick.getSnapshot()) })
    const stopped = vi.fn()
    const stop = tick.subscribe(stopped)
    forwarded[0]!()
    expect(heard).toEqual([1])
    expect(stopped).toHaveBeenCalledTimes(1)
    // An unsubscribed observer hears nothing of a later bump.
    stop()
    // A connection drop publishes nothing to re-read; the recovered connection does.
    setHealth('reconnecting')
    for (const listener of healthListeners) listener()
    expect(tick.getSnapshot()).toBe(1)
    setHealth('connected')
    for (const listener of healthListeners) listener()
    expect(heard).toEqual([1, 2])
    expect(stopped).toHaveBeenCalledTimes(1)
  })
})

describe('ui-scheduler node half', () => {
  it('contributes no host behavior', () => {
    // The node half exists only so the plugin appears in the Loader tree.
    expect(applyNode).not.toThrow()
  })
})

describe('ui-scheduler invariant companion', () => {
  it('reserves package ownership under its declared companion name', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const fiber = ctx.plugin(ScheduleInvariant)
    await fiber.await()
    expect(ScheduleInvariant.name).toBe('client-ui-scheduler-invariant')
    expect(ScheduleInvariant.inject).toEqual(['invariants'])
    // Emitting an unrelated event proves the companion installed no audit.
    expect(() => { (ctx.emit as (event: string) => void)('slots/changed') }).not.toThrow()
    await fiber.dispose()
  })
})
