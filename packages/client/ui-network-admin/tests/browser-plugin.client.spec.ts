import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { stubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import { apply, inject } from '../src/client/index.ts'
import { apply as applyInvariant } from '../src/invariant.ts'
import { apply as applyNode } from '../src/index.ts'
import type { NetworkTickSource } from '../src/client/NetworkView.tsx'
import { en, NS, zh } from '../src/client/locales.ts'

/** One registration captured while the plugin applies. */
interface CapturedRegistration { options: Record<string, unknown>; component: unknown }

/** The inject face the instance network tab receives. */
interface TabFace {
  hooks: { networkTick: NetworkTickSource }
  overview: () => Promise<unknown>
  relation: (input: unknown) => Promise<unknown>
  audit: (input: unknown) => Promise<unknown>
  create: (input: unknown) => Promise<unknown>
}

/** Boot the browser half over a real slot tree declaring the tab list. */
async function bench(): Promise<{
  ctx: Context
  fiber: ReturnType<Context['plugin']>
  captured: CapturedRegistration[]
  remoteCalls: unknown[][]
  /** Event names the plugin subscribed to through the Remote face. */
  subscriptions: string[]
  /** The subscribed listeners, aligned with `subscriptions`. */
  forwarded: Array<() => void>
}> {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: {
      'dashboard.center.tab': { kind: 'list', scope: 'global' },
    },
  } as never, () => null)
  const remoteCalls: unknown[][] = []
  const verb = (name: string) => async (...args: unknown[]) => {
    remoteCalls.push([name, ...args])
    return { ok: true as const, value: undefined }
  }
  const subscriptions: string[] = []
  const forwarded: Array<() => void> = []
  ctx.provide('remote', {
    $on: (name: string, listener: () => void) => { subscriptions.push(name); forwarded.push(listener); return () => {} },
    network: {
      overview: verb('overview'),
      relation: verb('relation'),
      audit: verb('audit'),
      create: verb('create'),
    },
  } as never)
  ctx.provide('remote.network', {} as never)
  // The locale plugin binds a settings scope, which reads the connection handle.
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false } as never)
  ctx.provide('sessions', {})
  ctx.provide('settingsScope', { bind: () => stubSettingsScope().scope } as never)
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
  await new Promise((resolve) => { setTimeout(resolve, 80) })
  return { ctx, fiber, captured, remoteCalls, subscriptions, forwarded }
}

/** The one tab registration the plugin contributes. */
function tab(captured: CapturedRegistration[]): CapturedRegistration {
  const registration = captured.find(({ options }) => options['id'] === 'network')
  if (registration === undefined) throw new Error('the instance network tab was not registered')
  return registration
}

describe('ui-network-admin browser half', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['slots', 'locale', 'remote', 'remote.network'])
  })

  it('registers the dashboard tab, and fiber teardown removes it (HMR safety)', async () => {
    const { ctx, fiber } = await bench()

    expect(ctx.slots.entries('dashboard.center.tab').map(entry => entry.options.id)).toContain('network')
    await fiber.dispose()
    expect(ctx.slots.entries('dashboard.center.tab')).toEqual([])
  })

  it('names, orders, and labels the tab after the queue tab', async () => {
    const { captured } = await bench()
    const registration = tab(captured)
    expect(registration.options['name']).toBe('dashboard.center.tab')
    expect(registration.options['id']).toBe('network')
    expect(registration.options['order']).toBe(50)
    expect(registration.options['locale']).toBe(NS)
    expect((registration.options['label'] as () => string)()).toBe(zh.nav)
    expect(zh.nav).toBe('实例网络')
    expect(en.nav).toBe('Instance network')
  })

  it('registers its dictionaries under its own namespace and releases them with the fiber', async () => {
    const { ctx, fiber } = await bench()
    const translate = ctx.locale.bind(NS)
    expect(translate('nav')).toBe(zh.nav)
    ctx.locale.setLocale('en')
    expect(translate('nav')).toBe(en.nav)
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())

    // Withdrawn dictionaries leave the key unresolved rather than translated.
    await fiber.dispose()
    expect(translate('nav')).not.toBe(en.nav)
  })

  it('binds every tab verb to the network Remote with its arguments', async () => {
    const { captured, remoteCalls } = await bench()
    const face = tab(captured).options['inject'] as () => TabFace
    const verbs = face()
    const request = { operation: 'node.destroy', nodeId: 'node-1', reason: 'retired' }
    const audit = { brokerId: 'node-2', queueId: 'jobs', fromOffset: 3, reason: 'spot check' }
    await verbs.overview()
    await verbs.relation(request)
    await verbs.audit(audit)
    await verbs.create({})
    expect(remoteCalls).toEqual([
      ['overview'],
      ['relation', request],
      ['audit', audit],
      ['create', {}],
    ])
  })

  it('moves the shared tick on every forwarded network decision and acknowledgement', async () => {
    const { captured, subscriptions, forwarded } = await bench()
    expect(subscriptions).toEqual(['network/decision', 'network/ack'])
    const tick = tab(captured).options['inject'] as () => TabFace
    const source = tick().hooks.networkTick
    expect(source.getSnapshot()).toBe(0)
    const heard: number[] = []
    source.subscribe(() => { heard.push(source.getSnapshot()) })
    const stopped = vi.fn()
    const stop = source.subscribe(stopped)
    forwarded[0]!()
    forwarded[1]!()
    expect(heard).toEqual([1, 2])
    expect(stopped).toHaveBeenCalledTimes(2)
    // An unsubscribed observer hears nothing of a later bump.
    stop()
    forwarded[0]!()
    expect(heard).toEqual([1, 2, 3])
    expect(stopped).toHaveBeenCalledTimes(2)
  })

  it('runs the empty node-half apply without touching the context', () => {
    expect(applyNode).not.toThrow()
  })

  it('reserves package ownership under its declared companion name', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const fiber = ctx.plugin({ name: 'client-ui-network-admin-invariant', inject: ['invariants'], apply: applyInvariant })
    await fiber.await()
    // Emitting an unrelated event proves the companion installed no audit.
    expect(() => { (ctx.emit as (event: string) => void)('slots/changed') }).not.toThrow()
    await fiber.dispose()
  })
})
