// @vitest-environment jsdom
/** The editor lists its own Mod-s save read-only: keycaps follow the platform, and fiber disposal retracts the row. */
import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { ShortcutFixedCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { apply, inject } from '../src/client/index.ts'

async function bench(platform: 'linux' | 'macos') {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.provide('workspaces', { watchFiles: undefined } as never)
  ctx.provide('remote', {} as never)
  ctx.provide('remote.workspaceFileWrite', { open: vi.fn(), stat: vi.fn(), save: vi.fn() } as never)
  ctx.provide('connection', { target: { getSnapshot: () => ({ kind: 'host' }), subscribe: () => () => {} } } as never)
  ctx.provide('locale', new LocaleRuntime(ctx))
  const fixed = new Map<string, ShortcutFixedCommand>()
  ctx.provide('shortcuts', {
    platform,
    registerFixed: (command: ShortcutFixedCommand) => {
      fixed.set(command.id, command)
      return () => { fixed.delete(command.id) }
    },
  })
  const fiber = await ctx.plugin({ inject: [...inject], apply })
  await vi.waitFor(() => { expect(fixed.size).toBe(1) })
  return { fiber, fixed }
}

it.each([
  ['linux', ['Ctrl', '+', 'S']],
  ['macos', ['⌘', 'S']],
] as const)('lists the editor save on %s with its own keycaps', async (platform, keys) => {
  const { fiber, fixed } = await bench(platform)
  const save = fixed.get('editor.save')!
  expect(save.keys).toEqual(keys)
  expect(save.label.zh()).toBe('保存')
  expect(save.label.en()).toBe('Save')
  expect(save.group).toBe('existing')
  await fiber.dispose()
  expect(fixed.size).toBe(0)
})
