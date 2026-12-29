/** Session and Workspace shortcut commands over fake runtime services: ids, keys, the verb each runs, and fiber disposal. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { WorkspaceBrowserRequest } from '../src/client/contract/slots.ts'
import { registerWorkspaceShortcuts } from '../src/client/shortcuts.ts'

const sid = (id: string) => id as SessionId

async function bench(blank: boolean | undefined) {
  const ctx = new Context()
  const registered = new Map<string, ShortcutCommand>()
  ctx.provide('shortcuts', {
    register: (command: ShortcutCommand) => { registered.set(command.id, command); return () => { registered.delete(command.id) } },
  })
  const startSession = vi.fn(async () => undefined)
  const fork = vi.fn<() => Promise<SessionId>>().mockRejectedValueOnce(new Error('fork refused')).mockResolvedValue(sid('child'))
  const open = vi.fn()
  const openWorkbenchSection = vi.fn()
  ctx.provide('sessions', { list: createSnapshotStore({ current: sid('s1'), byId: { s1: { blank } } }), fork, open })
  ctx.provide('workspaces', { startSession })
  ctx.provide('layout', { openWorkbenchSection })
  const request = createSnapshotStore<WorkspaceBrowserRequest | null>(null)
  const fiber = ctx.plugin({ name: 'workspace', inject: [], apply: (scope: Context) => { registerWorkspaceShortcuts(scope, request) } })
  await fiber.await()
  await vi.waitFor(() => { expect(registered.size).toBe(9) })
  return { registered, request, fiber, startSession, fork, open, openWorkbenchSection }
}

/** Resolve in the page region and run; a pass fails the test. */
function fire(command: ShortcutCommand): void {
  const resolution = command.resolve({ region: 'page', target: null, modal: false })
  if (resolution.status !== 'handled') throw new Error('expected a handled resolution')
  resolution.run()
}

it('registers the nine commands with their keys and runs each verb against the owning service', async () => {
  const b = await bench(false)
  const keys = [...b.registered.values()].map(command => [command.id, command.label.en(), command.defaults.windows, command.defaults.macos])
  expect(keys).toEqual([
    ['session.new', 'New Session', { code: 'KeyN', modifiers: ['alt', 'shift'] }, { code: 'KeyN', modifiers: ['meta', 'alt'] }],
    ['session.search', 'Search sessions', { code: 'KeyK', modifiers: ['alt', 'shift'] }, { code: 'KeyK', modifiers: ['meta', 'alt'] }],
    ['workspace.files', 'Open workspace file browser', { code: 'KeyP', modifiers: ['alt', 'shift'] }, { code: 'KeyP', modifiers: ['meta', 'alt'] }],
    ['workspace.add', 'Add workspace', { code: 'KeyO', modifiers: ['alt', 'shift'] }, { code: 'KeyO', modifiers: ['meta', 'alt'] }],
    ['session.rename', 'Rename session', { code: 'KeyR', modifiers: ['alt', 'shift'] }, { code: 'KeyR', modifiers: ['meta', 'alt'] }],
    ['session.fork', 'Fork session', { code: 'KeyF', modifiers: ['alt', 'shift'] }, { code: 'KeyF', modifiers: ['meta', 'alt'] }],
    ['session.archive', 'Archive session', { code: 'KeyA', modifiers: ['alt', 'shift'] }, { code: 'KeyA', modifiers: ['meta', 'alt'] }],
    ['session.previous', 'Previous session', { code: 'ArrowUp', modifiers: ['alt'] }, { code: 'ArrowUp', modifiers: ['alt'] }],
    ['session.next', 'Next session', { code: 'ArrowDown', modifiers: ['alt'] }, { code: 'ArrowDown', modifiers: ['alt'] }],
  ])
  expect(b.registered.get('session.previous')!.label.zh()).toBe('上一个会话')
  expect(b.registered.get('session.previous')!.regions).toEqual(['page'])
  fire(b.registered.get('session.new')!)
  await vi.waitFor(() => { expect(b.startSession).toHaveBeenCalledOnce() })
  fire(b.registered.get('session.search')!)
  expect(b.request.getSnapshot()).toEqual({ kind: 'focusSearch' })
  fire(b.registered.get('workspace.files')!)
  expect(b.openWorkbenchSection).toHaveBeenCalledExactlyOnceWith('files')
  fire(b.registered.get('workspace.add')!)
  expect(b.request.getSnapshot()).toEqual({ kind: 'addWorkspace' })
  fire(b.registered.get('session.rename')!)
  expect(b.request.getSnapshot()).toEqual({ kind: 'renameSession', sessionId: sid('s1') })
  fire(b.registered.get('session.archive')!)
  expect(b.request.getSnapshot()).toEqual({ kind: 'archiveSession', sessionId: sid('s1') })
  // A refused fork keeps the current selection; the next one opens the child.
  fire(b.registered.get('session.fork')!)
  await vi.waitFor(() => { expect(b.fork).toHaveBeenCalledOnce() })
  await Promise.resolve()
  expect(b.open).not.toHaveBeenCalled()
  fire(b.registered.get('session.fork')!)
  expect(b.fork).toHaveBeenLastCalledWith({ sessionId: sid('s1'), increaseTitle: true })
  await vi.waitFor(() => { expect(b.open).toHaveBeenCalledExactlyOnceWith(sid('child')) })
  fire(b.registered.get('session.previous')!)
  expect(b.request.getSnapshot()).toEqual({ kind: 'adjacentSession', direction: -1 })
  fire(b.registered.get('session.next')!)
  expect(b.request.getSnapshot()).toEqual({ kind: 'adjacentSession', direction: 1 })
  await b.fiber.dispose()
  expect(b.registered.size).toBe(0)
})

it('leaves rename, fork, and archive to the focused control while the current Session is blank', async () => {
  const b = await bench(true)
  for (const id of ['session.rename', 'session.fork', 'session.archive']) {
    expect(b.registered.get(id)!.resolve({ region: 'page', target: null, modal: false })).toEqual({ status: 'pass' })
  }
  expect(b.request.getSnapshot()).toBeNull()
  expect(b.fork).not.toHaveBeenCalled()
  await b.fiber.dispose()
})
