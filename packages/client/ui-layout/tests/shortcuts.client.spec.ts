/** Layout shortcut commands: registration through the optional shortcuts edge, the panel verbs they run, and fiber disposal. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { LayoutController } from '@deepseek-ai/dsh-client-ui-layout/src/client/service.ts'
import type { PanelActions } from '@deepseek-ai/dsh-client-ui-layout/src/client/service.ts'
import { registerLayoutShortcuts } from '@deepseek-ai/dsh-client-ui-layout/src/client/shortcuts.ts'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'

function fakePanels(): PanelActions {
  return {
    setSidebar: vi.fn(), setActiveRightAccount: vi.fn(), setRightWidth: vi.fn(), resetRightWidth: vi.fn(),
    retainRightAccounts: vi.fn(), toggleSidebar: vi.fn(), setNarrow: vi.fn(), openDetails: vi.fn(),
    closeDetails: vi.fn(), openWorkbench: vi.fn(), closeWorkbench: vi.fn(), toggleWorkbench: vi.fn(),
    toggleJobsPinned: vi.fn(), setJobsWidth: vi.fn(), resetJobsWidth: vi.fn(), setCenterView: vi.fn(), setWorkbenchSection: vi.fn(),
  }
}

/** Resolve a command in one region and run it; a pass fails the test. */
function fire(command: ShortcutCommand, region: 'page' | 'editable' | 'terminal'): void {
  const resolution = command.resolve({ region, target: null, modal: false })
  if (resolution.status !== 'handled') throw new Error('expected a handled resolution')
  resolution.run()
}

it('registers the two toggles over the shortcuts edge and retracts them with the plugin fiber', async () => {
  const ctx = new Context()
  const layout = new LayoutController()
  const panels = fakePanels()
  layout.attachPanels(panels)
  const registered = new Map<string, ShortcutCommand>()
  ctx.provide('shortcuts', {
    register: (command: ShortcutCommand) => { registered.set(command.id, command); return () => { registered.delete(command.id) } },
  })
  const fiber = ctx.plugin({ name: 'layout', inject: [], apply: (scope: Context) => { registerLayoutShortcuts(scope, layout) } })
  await fiber.await()
  await vi.waitFor(() => { expect(registered.size).toBe(2) })
  const sidebar = registered.get('sidebar.left.toggle')!
  const workbench = registered.get('workbench.toggle')!
  expect(sidebar.defaults).toEqual({ windows: { code: 'KeyB', modifiers: ['alt', 'shift'] }, linux: { code: 'KeyB', modifiers: ['alt', 'shift'] }, macos: { code: 'KeyB', modifiers: ['meta', 'alt'] } })
  expect(sidebar.label.en()).toBe('Toggle session sidebar')
  expect(workbench.label.zh()).toBe('开关右侧工作台')
  expect(sidebar.regions).toEqual(['page', 'editable', 'terminal'])
  fire(sidebar, 'terminal')
  fire(workbench, 'page')
  expect(panels.toggleSidebar).toHaveBeenCalledOnce()
  expect(panels.toggleWorkbench).toHaveBeenCalledOnce()
  await fiber.dispose()
  expect(registered.size).toBe(0)
})
