// @vitest-environment jsdom
/** Model selector shortcut command: keys, the trigger it presses, and fiber disposal over the optional shortcuts edge. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { registerModelShortcuts } from '../src/client/shortcuts.ts'

it('binds the selector command to the mounted, enabled trigger', async () => {
  const ctx = new Context()
  const registered = new Map<string, ShortcutCommand>()
  ctx.provide('shortcuts', {
    register: (command: ShortcutCommand) => { registered.set(command.id, command); return () => { registered.delete(command.id) } },
  })
  const fiber = ctx.plugin({ name: 'model', inject: [], apply: (scope: Context) => { registerModelShortcuts(scope) } })
  await fiber.await()
  await vi.waitFor(() => { expect(registered.size).toBe(1) })
  const open = registered.get('model.open')!
  expect(open.defaults).toEqual({
    windows: { code: 'KeyM', modifiers: ['alt', 'shift'] }, linux: { code: 'KeyM', modifiers: ['alt', 'shift'] }, macos: { code: 'KeyM', modifiers: ['meta', 'alt', 'shift'] },
  })
  expect(open.label.zh()).toBe('选择模型')
  expect(open.label.en()).toBe('Select model')
  expect(open.group).toBe('select')
  const context = { region: 'editable' as const, target: null, modal: false }
  expect(open.resolve(context)).toEqual({ status: 'pass' })
  const trigger = document.createElement('button')
  trigger.setAttribute('data-shortcut-target', 'model.open')
  trigger.disabled = true
  document.body.append(trigger)
  expect(open.resolve(context)).toEqual({ status: 'pass' })
  trigger.disabled = false
  const pressed = vi.fn()
  trigger.addEventListener('click', pressed)
  const resolution = open.resolve(context)
  expect(resolution.status).toBe('handled')
  if (resolution.status === 'handled') resolution.run()
  expect(pressed).toHaveBeenCalledOnce()
  await fiber.dispose()
  expect(registered.size).toBe(0)
})
