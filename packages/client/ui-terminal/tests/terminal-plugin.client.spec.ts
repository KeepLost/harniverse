// @vitest-environment jsdom
/**
 * ui-terminal plugin halves: the browser entry's dictionary and slot
 * registrations against the real SlotRegistry (with fiber teardown proving
 * removal — HMR safety), the controller wiring inside apply over the
 * connection handle, the inert node entry, and the invariant companion's
 * ownership reservation.
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { stubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { apply, inject } from '../src/client/index.ts'
import { apply as applyNode } from '../src/index.ts'
import * as TerminalInvariant from '../src/invariant.ts'
import { en, NS, zh } from '../src/client/locales.ts'

/** One registration captured while the plugin applies. */
interface CapturedRegistration { options: Record<string, unknown>; component: unknown }

/** The inject face the section body receives (verbs + panel state source). */
interface TerminalFace {
  hooks: {
    terminals: { getSnapshot: () => { session: unknown } }
    appearance: { getSnapshot: () => { revision: number } }
  }
  closeView: () => void
  bindSession: (sessionId: unknown) => void
}

/** Boot the browser half over a real slot tree declaring both contributions. */
async function bench(): Promise<{
  ctx: Context
  fiber: ReturnType<Context['plugin']>
  captured: CapturedRegistration[]
  layoutCalls: string[]
  rpcCalls: Array<{ channel: string; endpoint: string }>
  publishTheme: (revision: number) => void
  registered: Map<string, ShortcutCommand>
}> {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: {
      'workbench.section.tab': { kind: 'list', scope: 'global' },
      'workbench.section.panel': { kind: 'list', scope: 'global' },
    },
  } as never, () => null)
  ctx.provide('sessions', { list: createSnapshotStore({ current: 'session-z' }) })
  const registered = new Map<string, ShortcutCommand>()
  ctx.provide('shortcuts', {
    register: (command: ShortcutCommand) => { registered.set(command.id, command); return () => { registered.delete(command.id) } },
  })
  // The locale plugin binds a settings scope, which reads the connection
  // handle; the terminal panel's controller rides the same handle's RPC face.
  const rpcCalls: Array<{ channel: string; endpoint: string }> = []
  ctx.provide('connection', {
    api: { settings: {}, events: {} },
    isLoopback: false,
    rpc: {
      call: async (channel: string, endpoint: string) => {
        rpcCalls.push({ channel, endpoint })
        return { ok: true, value: endpoint === 'terminal/list' ? [] : endpoint === 'terminal/create' ? {
          id: 't-new', title: 'term t-new', shell: { path: '/bin/bash', args: [], name: 'bash' }, cwd: '/tmp', cols: 80, rows: 24, state: 'running', exitCode: null,
        } : undefined }
      },
    },
  } as never)
  ctx.provide('remote', { $on: () => () => {} } as never)
  ctx.provide('settingsScope', { bind: () => stubSettingsScope().scope } as never)
  // xterm.js renders from JavaScript values, so the panel re-reads its
  // declared presentation whenever the theme publishes a new revision.
  let themeRevision = 7
  ctx.provide('theme', { getTheme: () => ({ revision: themeRevision }) } as never)
  const publishTheme = (revision: number): void => {
    themeRevision = revision
    ;(ctx.emit as (event: string, snapshot: unknown) => void)('theme/change', { revision })
  }
  const layoutCalls: string[] = []
  ctx.provide('layout', {
    openWorkbench: () => { layoutCalls.push('open') },
    closeWorkbench: () => { layoutCalls.push('close') },
    openWorkbenchSection: (section: string) => { layoutCalls.push(`section:${section}`) },
  } as never)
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
  return { ctx, fiber, captured, layoutCalls, rpcCalls, publishTheme, registered }
}

describe('ui-terminal browser half', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['slots', 'locale', 'layout', 'connection', 'theme', 'sessions'])
  })

  it('binds Ctrl+` to the toggle and Ctrl+Shift+` to an always-new terminal over the current Session', async () => {
    const { fiber, captured, layoutCalls, rpcCalls, registered } = await bench()
    await vi.waitFor(() => { expect(registered.size).toBe(2) })
    const toggle = registered.get('terminal.toggle')!
    const fresh = registered.get('terminal.new')!
    expect(toggle.defaults).toEqual({ windows: { code: 'Backquote', modifiers: ['control'] }, linux: { code: 'Backquote', modifiers: ['control'] }, macos: { code: 'Backquote', modifiers: ['control'] } })
    expect(fresh.defaults.windows).toEqual({ code: 'Backquote', modifiers: ['control', 'shift'] })
    expect(toggle.label.zh()).toBe('打开或收起终端')
    expect(fresh.label.en()).toBe('New terminal tab')
    expect(toggle.regions).toEqual(['page', 'editable', 'terminal'])
    const view = captured.find(({ options }) => options['name'] === 'workbench.section.panel')!
    const face = view.options['inject'] as () => TerminalFace & { markShown: (shown: boolean) => void }
    const fire = (command: ShortcutCommand) => {
      const resolution = command.resolve({ region: 'terminal', target: null, modal: false })
      if (resolution.status !== 'handled') throw new Error('expected a handled resolution')
      resolution.run()
    }
    fire(toggle)
    expect(layoutCalls).toEqual(['section:terminal'])
    expect(face().hooks.terminals.getSnapshot().session).toBe('session-z')
    await new Promise<void>((resolve) => { queueMicrotask(resolve) })
    expect(rpcCalls.filter(call => call.endpoint === 'terminal/list')).toHaveLength(1)
    // The mounted section reports itself; the toggle then closes the column instead of reopening it.
    face().markShown(true)
    fire(toggle)
    expect(layoutCalls).toEqual(['section:terminal', 'close'])
    fire(fresh)
    expect(layoutCalls).toEqual(['section:terminal', 'close', 'section:terminal'])
    expect(rpcCalls.filter(call => call.endpoint === 'terminal/create')).toHaveLength(1)
    await fiber.dispose()
    expect(registered.size).toBe(0)
  })

  it('registers both slots after their targets, and fiber teardown removes them (HMR safety)', async () => {
    const { ctx, fiber } = await bench()
    expect(ctx.slots.entries('workbench.section.tab').map(entry => entry.options.id)).toContain('terminal')
    expect(ctx.slots.entries('workbench.section.panel').map(entry => entry.options.id)).toContain('terminal')
    await fiber.dispose()
    expect(ctx.slots.entries('workbench.section.tab')).toEqual([])
    expect(ctx.slots.entries('workbench.section.panel')).toEqual([])
  })

  it('orders the section tab after the browser section tab', async () => {
    const { captured } = await bench()
    const tab = captured.find(({ options }) => options['name'] === 'workbench.section.tab')
    expect(tab!.options['order']).toBe(20)
  })

  it('registers both dictionaries under its own namespace and releases them with the fiber', async () => {
    const { ctx, fiber } = await bench()
    // jsdom's navigator reports English: pin the locale before asserting.
    ctx.locale.setLocale('zh')
    const translate = ctx.locale.bind(NS)
    expect(translate('view.nav')).toBe(zh['view.nav'])
    ctx.locale.setLocale('en')
    expect(translate('view.nav')).toBe(en['view.nav'])
    await fiber.dispose()
    expect(translate('view.nav')).not.toBe(en['view.nav'])
  })

  it('keeps the English dictionary key-identical to the Chinese source of truth', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('binds the section body to closing the workbench', async () => {
    const { captured, layoutCalls } = await bench()
    const view = captured.find(({ options }) => options['name'] === 'workbench.section.panel')
    const viewFace = view!.options['inject'] as () => TerminalFace
    viewFace().closeView()
    expect(layoutCalls).toEqual(['close'])
  })

  it('publishes the theme revision the panel re-reads its xterm presentation on', async () => {
    const { captured, publishTheme } = await bench()
    const view = captured.find(({ options }) => options['name'] === 'workbench.section.panel')
    const face = view!.options['inject'] as () => TerminalFace
    const { appearance } = face().hooks
    expect(appearance.getSnapshot().revision).toBe(7)
    publishTheme(8)
    expect(appearance.getSnapshot().revision).toBe(8)
  })

  it('wires the panel controller over the connection handle inside apply', async () => {
    const { captured, rpcCalls } = await bench()
    const view = captured.find(({ options }) => options['name'] === 'workbench.section.panel')
    expect(view).toBeDefined()
    const face = view!.options['inject'] as () => TerminalFace
    const injected = face()
    expect(typeof injected.hooks.terminals.getSnapshot).toBe('function')
    // The panel state source publishes the bound session through the verbs.
    injected.bindSession('session-z')
    expect(injected.hooks.terminals.getSnapshot().session).toBe('session-z')
    // The session load rides the shared /api logical channel.
    await new Promise<void>((resolve) => { queueMicrotask(resolve) })
    expect(rpcCalls.map(call => [call.channel, call.endpoint])).toEqual([
      ['/api', 'terminal/environment'],
      ['/api', 'terminal/shells'],
      ['/api', 'terminal/list'],
    ])
  })
})

describe('ui-terminal node half', () => {
  it('is inert: the node entry exists only so the plugin appears in the Loader tree', () => {
    expect(applyNode).not.toThrow()
  })
})

describe('ui-terminal invariant companion', () => {
  it('reserves package ownership under its declared companion name', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const fiber = ctx.plugin(TerminalInvariant)
    await fiber.await()
    expect(TerminalInvariant.name).toBe('terminal-panel-invariant')
    expect(TerminalInvariant.inject).toEqual(['invariants'])
    // Emitting an unrelated event proves the companion installed no audit.
    expect(() => { (ctx.emit as (event: string) => void)('slots/changed') }).not.toThrow()
    await fiber.dispose()
  })
})
