/**
 * ui-jobs plugin halves: the browser entry's registrations against the real
 * SlotRegistry and conversation Definition registry (with fiber teardown
 * proving removal — HMR safety), the shared plugin-level store set behind the
 * entries' inject face, the inert node entry, and the invariant companion's
 * ownership reservation.
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import { ConversationEventRegistry, SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { stubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import { apply, inject } from '../src/client/index.ts'
import { apply as applyNode } from '../src/index.ts'
import type { JobsGroupChrome, JobsGroupInjected, JobsInjected } from '../src/client/contract.ts'
import type { JobId } from '../src/client/jobs-model.ts'
import * as JobInvariant from '../src/invariant.ts'
import { en, NS, zh } from '../src/client/locales.ts'

/** The slots this plugin contributes to, as a frame would declare them. */
const CHILDREN = {
  'conversation.session.header.actions': { kind: 'list', scope: 'session' },
  'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
  'conversation.chat.node': { kind: 'keyed', scope: 'session' },
  'jobs': { kind: 'single', scope: 'session' },
} as const

/** Entry ids of one list slot, in ledger order. */
function entryIds(ctx: Context, slot: Parameters<SlotRegistry['entries']>[0]): (string | undefined)[] {
  return ctx.slots.entries(slot).map(entry => entry.options.id)
}

type SlotKey = Parameters<SlotRegistry['entries']>[0]

/** The inject face of a slot's single entry, as the outlet would resolve it. */
function injectOf(ctx: Context, slot: SlotKey): unknown {
  const entry = ctx.slots.entries(slot)[0]
  if (entry === undefined || entry.inject === undefined) throw new Error(`no inject face in ${slot}`)
  return (entry.inject as unknown as () => unknown)()
}

/** The header entry's and the panel's face. */
function faceOf(ctx: Context, slot: SlotKey): JobsInjected {
  return injectOf(ctx, slot) as JobsInjected
}

/** The background-job group's face. */
function groupFaceOf(ctx: Context, slot: SlotKey): JobsGroupInjected {
  return injectOf(ctx, slot) as JobsGroupInjected
}

/**
 * Boot the browser half over a real slot tree declaring every target slot.
 * @param declare - whether the frame declares the target slots before the plugin activates.
 * @returns the context, the plugin fiber, and the layout fake.
 */
async function bench(declare = true): Promise<{ ctx: Context; fiber: ReturnType<Context['plugin']>; toggleJobsPinned: ReturnType<typeof vi.fn>; registered: Map<string, ShortcutCommand> }> {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  new ConversationEventRegistry(ctx)
  const toggleJobsPinned = vi.fn()
  ctx.provide('layout', { toggleJobsPinned })
  const registered = new Map<string, ShortcutCommand>()
  ctx.provide('shortcuts', {
    register: (command: ShortcutCommand) => { registered.set(command.id, command); return () => { registered.delete(command.id) } },
  })
  ctx.provide('sessions', {})
  // The locale plugin binds a settings scope, which reads the connection handle
  // and the forwarded-event port.
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false })
  ctx.provide('remote', { $on: () => () => {} })
  ctx.provide('settingsScope', { bind: () => stubSettingsScope().scope })
  await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()
  if (declare) {
    ctx.slots.register({ name: 'root', children: CHILDREN } as never, () => null)
  }
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, fiber, toggleJobsPinned, registered }
}

describe('ui-jobs browser half', () => {
  it('binds the panel toggle to the layout pin verb over the optional shortcuts edge', async () => {
    const { fiber, toggleJobsPinned, registered } = await bench()
    try {
      await vi.waitFor(() => { expect(registered.size).toBe(1) })
      const toggle = registered.get('jobs.toggle')!
      expect(toggle.defaults).toEqual({ windows: { code: 'KeyJ', modifiers: ['alt', 'shift'] }, linux: { code: 'KeyJ', modifiers: ['alt', 'shift'] }, macos: { code: 'KeyJ', modifiers: ['meta', 'alt'] } })
      expect(toggle.label.zh()).toBe('开关后台任务面板')
      expect(toggle.label.en()).toBe('Toggle background tasks panel')
      expect(toggle.group).toBe('conversation')
      const resolution = toggle.resolve({ region: 'terminal', target: null, modal: false })
      expect(resolution.status).toBe('handled')
      if (resolution.status === 'handled') resolution.run()
      expect(toggleJobsPinned).toHaveBeenCalledOnce()
    } finally {
      await fiber.dispose()
    }
    expect(registered.size).toBe(0)
  })

  it('declares the services it binds', () => {
    expect(inject).toEqual(['sessions', 'slots', 'locale', 'connection', 'layout', 'conversationEvents'])
  })

  it('registers the header entry in the utilities row, left of the workbench button, and leaves the action row', async () => {
    const { ctx, fiber } = await bench()
    try {
      const utilities = ctx.slots.entries('conversation.session.header.utilities')
      const entry = utilities.find(candidate => candidate.options.id === 'job-list')
      expect(entry?.options.order).toBe(10)
      expect(entry?.locale).toBe(NS)
      // The workbench button there is order 20; entries render by ascending order.
      expect(entryIds(ctx, 'conversation.session.header.utilities')).toEqual(['job-list'])
      expect(entryIds(ctx, 'conversation.session.header.actions')).toEqual([])
    } finally {
      await fiber.dispose()
    }
  })

  it('waits for the jobs slot declaration instead of registering into an undeclared slot', async () => {
    const { ctx, fiber } = await bench(false)
    try {
      expect(ctx.slots.entries('jobs')).toHaveLength(0)
      expect(ctx.slots.entries('conversation.chat.node')).toHaveLength(0)
      ctx.slots.register({ name: 'root', children: CHILDREN } as never, () => null)
      await Promise.resolve()
      expect(ctx.slots.entries('jobs')).toHaveLength(1)
      expect(ctx.slots.entries('conversation.chat.node')).toHaveLength(1)
    } finally {
      await fiber.dispose()
    }
  })

  it('seats the panel in the jobs slot and the notice row behind the keyed Chat node', async () => {
    const { ctx, fiber } = await bench()
    try {
      expect(ctx.slots.entries('jobs')).toHaveLength(1)
      expect(ctx.slots.entries('jobs')[0]?.locale).toBe(NS)
      const notice = ctx.slots.entries('conversation.chat.node')
      expect(notice.map(entry => entry.options.key)).toEqual(['job-notice'])
      expect(notice[0]?.locale).toBe(NS)
    } finally {
      await fiber.dispose()
    }
  })

  it('declares the grouped surface factory with the built-in background-job group at order 20, whatever the frame declares', async () => {
    const { ctx, fiber } = await bench(false)
    try {
      const group = ctx.slots.entries('jobs.group')
      expect(group.map(entry => entry.options.id)).toEqual(['jobs'])
      expect(group[0]?.options.order).toBe(20)
      expect(group[0]?.locale).toBe(NS)
      // Every group entry receives the built-in group's chrome as the slot-level inject face.
      const spec = ctx.slots.spec('jobs.group')
      expect(spec?.kind).toBe('list')
      expect(spec?.scope).toBe('session')
      const chrome = (spec as { inject?: JobsGroupChrome }).inject
      expect(typeof chrome?.groupClass).toBe('string')
      expect(typeof chrome?.headingClass).toBe('string')
    } finally {
      await fiber.dispose()
    }
    // The factory leaves with its plugin, and so does the slot it declared.
    expect(ctx.slots.spec('jobs.group')).toBeUndefined()
  })

  it('registers the notice Definition beside whatever else claims user messages', async () => {
    const { ctx, fiber } = await bench()
    try {
      const definitions = (ctx.get('conversationEvents') as ConversationEventRegistry).entries()
      expect(definitions.map(definition => definition.kind)).toContain('job-notice')
    } finally {
      await fiber.dispose()
    }
  })

  it('removes every registration with its fiber (HMR safety)', async () => {
    const { ctx, fiber } = await bench()
    await fiber.dispose()
    expect(ctx.slots.entries('conversation.session.header.utilities')).toHaveLength(0)
    expect(ctx.slots.entries('jobs')).toHaveLength(0)
    expect(ctx.slots.entries('jobs.group')).toHaveLength(0)
    expect(ctx.slots.entries('conversation.chat.node')).toHaveLength(0)
    expect((ctx.get('conversationEvents') as ConversationEventRegistry).entries().map(definition => definition.kind))
      .not.toContain('job-notice')
  })

  it('hands the header entry and the panel the shared facts, and the group the verbs that move them', async () => {
    const { ctx, fiber, toggleJobsPinned } = await bench()
    try {
      const header = faceOf(ctx, 'conversation.session.header.utilities')
      const panel = faceOf(ctx, 'jobs')
      const group = groupFaceOf(ctx, 'jobs.group')
      expect(group.api).toEqual({ settings: {} })

      header.togglePinned()
      panel.togglePinned()
      expect(toggleJobsPinned).toHaveBeenCalledTimes(2)

      // The panel publishes the column's open fact; the header reads the same source.
      expect(panel.hooks.jobsPinned).toBe(header.hooks.jobsPinned)
      expect(header.hooks.jobsPinned.getSnapshot()).toBe(false)
      panel.setPinned(true)
      expect(header.hooks.jobsPinned.getSnapshot()).toBe(true)
      panel.setPinned(false)
      expect(header.hooks.jobsPinned.getSnapshot()).toBe(false)

      // The group's rows publish expanded output into the set the header's toast reads.
      expect(header.hooks.expandedJobs.getSnapshot()).toEqual([])
      group.setJobExpanded('bash-7' as JobId, true)
      expect(header.hooks.expandedJobs.getSnapshot()).toEqual(['bash-7'])
      group.setJobExpanded('bash-7' as JobId, false)
      expect(header.hooks.expandedJobs.getSnapshot()).toEqual([])

      // A reveal request is sequenced so a repeat of the same job is a new request;
      // the header's notice opens the surface and the group's list takes the request.
      expect(group.hooks.revealRequest).toBe(header.hooks.revealRequest)
      header.revealJob('bash-7' as JobId)
      expect(group.hooks.revealRequest.getSnapshot()).toEqual({ jobId: 'bash-7', seq: 1 })
      group.clearReveal()
      expect(header.hooks.revealRequest.getSnapshot()).toBeNull()
      header.revealJob('bash-7' as JobId)
      expect(group.hooks.revealRequest.getSnapshot()).toEqual({ jobId: 'bash-7', seq: 2 })
    } finally {
      await fiber.dispose()
    }
  })

  it('hands the notice row only the reveal verb, over the same request channel', async () => {
    const { ctx, fiber } = await bench()
    try {
      const entry = ctx.slots.entries('conversation.chat.node')[0]
      const notice = (entry?.inject as undefined | (() => { revealJob: (jobId: 'bash-7') => void }))?.()
      const header = faceOf(ctx, 'conversation.session.header.utilities')
      notice?.revealJob('bash-7')
      expect(header.hooks.revealRequest.getSnapshot()).toEqual({ jobId: 'bash-7', seq: 1 })
      expect(Object.keys(notice ?? {})).toEqual(['revealJob'])
    } finally {
      await fiber.dispose()
    }
  })

  it('registers both dictionaries under its own namespace and releases them with the fiber', async () => {
    const { ctx, fiber } = await bench()
    const translate = ctx.locale.bind(NS)
    expect(translate('list.empty')).toBe(zh['list.empty'])
    ctx.locale.setLocale('en')
    expect(translate('list.empty')).toBe(en['list.empty'])

    // Withdrawn dictionaries leave the key unresolved rather than translated.
    await fiber.dispose()
    expect(translate('list.empty')).not.toBe(en['list.empty'])
  })

  it('keeps the English dictionary key-identical to the Chinese source of truth', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })
})

describe('ui-jobs node half', () => {
  it('contributes no host behavior', () => {
    // The node half exists only so the plugin appears in the Loader tree.
    expect(applyNode).not.toThrow()
  })
})

describe('ui-jobs invariant companion', () => {
  it('reserves package ownership under its declared companion name', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const fiber = ctx.plugin(JobInvariant)
    await fiber.await()
    expect(JobInvariant.name).toBe('client-ui-jobs-invariant')
    expect(JobInvariant.inject).toEqual(['invariants'])
    // Emitting an unrelated event proves the companion installed no audit.
    expect(() => { (ctx.emit as (event: string) => void)('slots/changed') }).not.toThrow()
    await fiber.dispose()
  })
})
