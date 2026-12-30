// @vitest-environment jsdom
/**
 * ui-shortcuts plugin halves: the open command and the shell overlay over the
 * real shortcuts service and slot registry (fiber teardown proves removal —
 * HMR safety), the keyboard route into the shared store, and the invariant
 * companion's ownership reservation.
 */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { stubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import { apply as applyShortcuts, inject as shortcutsInject } from '@deepseek-ai/dsh-client-shortcuts/client'
import { apply, inject } from '../src/client/index.ts'
import { apply as applyNode } from '../src/index.ts'
import * as SheetInvariant from '../src/invariant.ts'
import type { createShortcutsStore } from '../src/client/store.ts'
import type { ShortcutSheetInjected } from '../src/client/ShortcutSheet.tsx'

const fibers: ReturnType<Context['plugin']>[] = []

/** Boot locale, the real shortcuts service, and the sheet over a frame declaring the overlay. */
async function bench(): Promise<Context> {
  const ctx = new Context()
  await track(ctx.plugin(SlotRegistry))
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false })
  ctx.provide('remote', { $on: () => () => {} })
  ctx.provide('settingsScope', { bind: () => stubSettingsScope().scope })
  await track(ctx.plugin({ inject: localeInject, apply: applyLocale }))
  await track(ctx.plugin({ inject: shortcutsInject, apply: applyShortcuts }))
  ctx.slots.register({ name: 'root', children: { 'shell.overlay': { kind: 'list', scope: 'root' } } } as never, () => null)
  await track(ctx.plugin({ inject, apply }))
  return ctx
}

async function track(fiber: ReturnType<Context['plugin']>): Promise<void> {
  fibers.push(fiber)
  await fiber.await()
}

/** The overlay entry's shared store instance and inject face. */
function sheetOf(ctx: Context) {
  const entry = ctx.slots.entries('shell.overlay').find(candidate => candidate.options.id === 'shortcuts')
  if (entry === undefined || entry.store === undefined) throw new Error('no shortcut sheet entry')
  if (entry.store === undefined || typeof entry.store === 'function') throw new Error('shortcut sheet entry declares no store handle')
  const store = entry.store.create() as ReturnType<ReturnType<typeof createShortcutsStore>['create']>
  const face = (entry.inject as unknown as () => ShortcutSheetInjected)()
  return { store, face }
}

function pressSlash(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'Slash', ctrlKey: true })
  document.body.dispatchEvent(event)
  return event
}

afterEach(async () => {
  document.body.innerHTML = ''
  for (const fiber of fibers.splice(0).reverse()) await fiber.dispose()
})

describe('ui-shortcuts browser half', () => {
  it('declares the services it binds and keeps an inert node half', () => {
    expect(inject).toEqual(['shortcuts', 'locale', 'slots'])
    expect(applyNode).not.toThrow()
  })

  it('binds Ctrl+/ on Linux to the open command and toggles the sheet through the keyboard', async () => {
    const ctx = await bench()
    expect(ctx.shortcuts.catalog.getSnapshot()).toMatchObject([{ id: 'shortcuts.open', group: 'help', keys: ['Ctrl', '+', '/'] }])
    const { store, face } = sheetOf(ctx)
    expect(face).toMatchObject({ platform: 'linux', runtime: 'web' })
    expect(face.hooks.catalog.getSnapshot()).toHaveLength(1)
    expect(store.getSnapshot()).toEqual({ open: false, query: '' })
    expect(pressSlash().defaultPrevented).toBe(true)
    expect(store.getSnapshot().open).toBe(true)
    expect(pressSlash().defaultPrevented).toBe(true)
    expect(store.getSnapshot().open).toBe(false)
  })

  it('still toggles while a dialog owns the foreground', async () => {
    const ctx = await bench()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.append(dialog)
    const { store } = sheetOf(ctx)
    pressSlash()
    expect(store.getSnapshot().open).toBe(true)
  })

  it('retracts the command and the overlay with its fiber', async () => {
    const ctx = await bench()
    const fiber = fibers[fibers.length - 1]!
    await fiber.dispose()
    expect(ctx.shortcuts.catalog.getSnapshot()).toEqual([])
    expect(ctx.slots.entries('shell.overlay').map(entry => entry.options.id)).not.toContain('shortcuts')
  })

  it('reserves package ownership under its declared companion name', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const fiber = ctx.plugin(SheetInvariant)
    await fiber.await()
    expect(SheetInvariant.name).toBe('ui-shortcuts-invariant')
    expect(SheetInvariant.inject).toEqual(['invariants'])
    // Emitting an unrelated event proves the companion installed no audit.
    expect(() => { (ctx.emit as (event: string) => void)('slots/changed') }).not.toThrow()
    await fiber.dispose()
  })
})
