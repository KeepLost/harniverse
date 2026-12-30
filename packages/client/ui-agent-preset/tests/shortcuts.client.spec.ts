// @vitest-environment jsdom
/** Agent preset selector shortcut command: keys, the chip it presses, and fiber disposal over the optional shortcuts edge. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { registerAgentPresetShortcuts } from '../src/client/shortcuts.ts'

it('binds the selector command to the mounted, idle chip', async () => {
  const ctx = new Context()
  const registered = new Map<string, ShortcutCommand>()
  ctx.provide('shortcuts', {
    register: (command: ShortcutCommand) => { registered.set(command.id, command); return () => { registered.delete(command.id) } },
  })
  const fiber = ctx.plugin({ name: 'agent-preset', inject: [], apply: (scope: Context) => { registerAgentPresetShortcuts(scope) } })
  await fiber.await()
  await vi.waitFor(() => { expect(registered.size).toBe(1) })
  const open = registered.get('agentPreset.open')!
  expect(open.defaults).toEqual({ windows: { code: 'KeyG', modifiers: ['alt', 'shift'] }, linux: { code: 'KeyG', modifiers: ['alt', 'shift'] }, macos: { code: 'KeyG', modifiers: ['meta', 'alt'] } })
  expect(open.label.zh()).toBe('打开 Agent 预设选择器')
  expect(open.label.en()).toBe('Open Agent preset selector')
  const context = { region: 'page' as const, target: null, modal: false }
  expect(open.resolve(context)).toEqual({ status: 'pass' })
  const chip = document.createElement('button')
  chip.setAttribute('data-shortcut-target', 'agentPreset.open')
  chip.disabled = true
  document.body.append(chip)
  expect(open.resolve(context)).toEqual({ status: 'pass' })
  chip.disabled = false
  const pressed = vi.fn()
  chip.addEventListener('click', pressed)
  const resolution = open.resolve(context)
  expect(resolution.status).toBe('handled')
  if (resolution.status === 'handled') resolution.run()
  expect(pressed).toHaveBeenCalledOnce()
  await fiber.dispose()
  expect(registered.size).toBe(0)
})
