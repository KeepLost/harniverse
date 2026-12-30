// @vitest-environment jsdom
/**
 * Shortcuts plugin halves: the browser entry's registry and keyboard adapter
 * over a real locale plugin (focused local handlers, input methods, regions,
 * and dialogs arbitrate before application commands; fiber teardown removes
 * both the listener and the catalog — HMR safety), and the invariant
 * companion's ownership reservation.
 */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import { stubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import { apply, inject } from '../src/client/index.ts'
import { apply as applyNode } from '../src/index.ts'
import * as ShortcutInvariant from '../src/invariant.ts'
import type { ShortcutCommand } from '../src/client/contract.ts'
import type { ShortcutCommandId } from '../src/client/binding.ts'

function keydown(target: EventTarget, init: KeyboardEventInit & { code?: string; keyCode?: number } = {}): KeyboardEvent {
  const { keyCode, ...rest } = init
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'KeyN', altKey: true, shiftKey: true, ...rest })
  if (keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: keyCode })
  target.dispatchEvent(event)
  return event
}

function command(run: () => void, overrides: Partial<ShortcutCommand> = {}): ShortcutCommand {
  return {
    id: 'session.new' as ShortcutCommandId,
    group: 'session',
    label: { zh: () => '新建会话', en: () => 'New session' },
    defaults: { windows: { code: 'KeyN', modifiers: ['alt', 'shift'] }, linux: { code: 'KeyN', modifiers: ['alt', 'shift'] }, macos: { code: 'KeyN', modifiers: ['meta', 'alt'] } },
    regions: ['page', 'editable'],
    resolve: () => ({ status: 'handled', run }),
    ...overrides,
  }
}

/** Fibers started by a test; afterEach disposes them so one window listener exists per test. */
const started: ReturnType<Context['plugin']>[] = []

/** Boot the real locale plugin, then the shortcuts plugin and one contributing fiber. */
async function bench(commandOverrides: Partial<ShortcutCommand> = {}) {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false })
  ctx.provide('remote', { $on: () => () => {} })
  ctx.provide('settingsScope', { bind: () => stubSettingsScope().scope })
  await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()
  const fiber = ctx.plugin({ inject, apply })
  started.push(fiber)
  await fiber.await()
  const run = vi.fn()
  const contribution = ctx.plugin({ inject: ['shortcuts'], apply: (scope: Context) => {
    scope.effect(() => scope.shortcuts.register(command(run, commandOverrides)), 'contributor: session.new')
    scope.effect(() => scope.shortcuts.registerFixed({
      id: 'input.send' as ShortcutCommandId, group: 'existing', label: { zh: () => '发送', en: () => 'Send' }, keys: ['Enter'],
    }), 'contributor: input.send')
  } })
  started.push(contribution)
  await contribution.await()
  return { ctx, fiber, contribution, run }
}

afterEach(async () => {
  document.body.innerHTML = ''
  for (const fiber of started.splice(0).reverse()) await fiber.dispose()
})

describe('shortcuts browser half', () => {
  it('declares the services it binds and keeps an inert node half', async () => {
    const { ctx } = await bench()
    expect(inject).toEqual(['locale'])
    expect(applyNode).not.toThrow()
    expect(ctx.shortcuts.platform).toBe('linux')
    expect(ctx.shortcuts.runtime).toBe('web')
    ctx.locale.setLocale('zh')
    expect(ctx.shortcuts.catalog.getSnapshot().map(row => [row.label, row.keys])).toEqual([['新建会话', ['Alt', '+', 'Shift', '+', 'N']]])
    expect(ctx.shortcuts.fixedCatalog.getSnapshot().map(row => [row.label, row.keys])).toEqual([['发送', ['Enter']]])
    ctx.locale.setLocale('en')
    expect(ctx.shortcuts.catalog.getSnapshot()[0]?.label).toBe('New session')
    expect(ctx.shortcuts.fixedCatalog.getSnapshot()[0]?.label).toBe('Send')
  })

  it('runs a bound command for page and editable targets and consumes the key before running', async () => {
    const { run } = await bench()
    const page = keydown(document.body)
    expect(page.defaultPrevented).toBe(true)
    const textarea = document.createElement('textarea')
    document.body.append(textarea)
    keydown(textarea)
    expect(run).toHaveBeenCalledTimes(2)
    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'KeyN', altKey: true, shiftKey: true }))
    expect(run).toHaveBeenCalledTimes(3)
  })

  it('lets a focused local handler win before any application command', async () => {
    const { run } = await bench()
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    editor.addEventListener('keydown', (event) => { event.preventDefault() })
    const terminal = document.createElement('div')
    terminal.className = 'xterm'
    document.body.append(editor, terminal)
    keydown(editor)
    expect(run).not.toHaveBeenCalled()
    keydown(terminal)
    expect(run).not.toHaveBeenCalled()
  })

  it('passes input-method composition, legacy 229, AltGraph, key repeats, and unbound combinations through', async () => {
    const { run } = await bench()
    expect(keydown(document.body, { isComposing: true }).defaultPrevented).toBe(false)
    expect(keydown(document.body, { keyCode: 229 }).defaultPrevented).toBe(false)
    expect(keydown(document.body, { modifierAltGraph: true }).defaultPrevented).toBe(false)
    expect(keydown(document.body, { repeat: true }).defaultPrevented).toBe(false)
    expect(keydown(document.body, { ctrlKey: true }).defaultPrevented).toBe(false)
    expect(keydown(document.body, { code: 'KeyQ' }).defaultPrevented).toBe(false)
    expect(keydown(document.body, { altKey: false, shiftKey: false }).defaultPrevented).toBe(false)
    expect(run).not.toHaveBeenCalled()
  })

  it('waits while a dialog or menu owns the foreground unless the command opts in', async () => {
    const plain = await bench()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.append(dialog)
    expect(keydown(dialog).defaultPrevented).toBe(false)
    expect(plain.run).not.toHaveBeenCalled()
    await plain.contribution.dispose()
    await plain.fiber.dispose()
    dialog.remove()
    const opted = await bench({ inDialog: true, regions: ['page', 'editable', 'terminal'] })
    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    document.body.append(menu)
    keydown(menu)
    expect(opted.run).toHaveBeenCalledOnce()
  })

  it('retracts a contribution with its fiber and the listener with the service fiber', async () => {
    const { ctx, fiber, contribution, run } = await bench()
    expect(ctx.shortcuts.catalog.getSnapshot()).toHaveLength(1)
    await contribution.dispose()
    expect(ctx.shortcuts.catalog.getSnapshot()).toEqual([])
    expect(ctx.shortcuts.fixedCatalog.getSnapshot()).toEqual([])
    keydown(document.body)
    expect(run).not.toHaveBeenCalled()
    await fiber.dispose()
    keydown(document.body)
    expect(run).not.toHaveBeenCalled()
  })

  it('reserves package ownership through the invariant companion', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const fiber = ctx.plugin(ShortcutInvariant)
    await fiber.await()
    expect(ShortcutInvariant.name).toBe('client-shortcuts-invariant')
    expect(ShortcutInvariant.inject).toEqual(['invariants'])
    // Emitting an unrelated event proves the companion installed no audit.
    expect(() => { (ctx.emit as (event: string) => void)('slots/changed') }).not.toThrow()
    await fiber.dispose()
  })
})
