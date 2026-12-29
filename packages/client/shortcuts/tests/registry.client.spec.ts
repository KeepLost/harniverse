import { describe, expect, it, vi } from 'vitest'
import { ShortcutRegistry } from '../src/client/registry.ts'
import type { ShortcutCommand, ShortcutFixedCommand } from '../src/client/contract.ts'
import type { ShortcutCommandId } from '../src/client/binding.ts'

const labels = (name: string) => ({ zh: () => `中文${name}`, en: () => name })

function command(id: string, overrides: Partial<ShortcutCommand> = {}): ShortcutCommand {
  return {
    id: id as ShortcutCommandId,
    group: 'session',
    label: labels(id),
    defaults: { windows: { code: 'KeyN', modifiers: ['alt', 'shift'] }, macos: { code: 'KeyN', modifiers: ['meta', 'alt'] } },
    regions: ['page'],
    resolve: () => ({ status: 'pass' }),
    ...overrides,
  }
}

const event = (init: KeyboardEventInit & { code?: string }) => ({
  code: init.code ?? 'KeyN', ctrlKey: init.ctrlKey ?? false, altKey: init.altKey ?? false,
  shiftKey: init.shiftKey ?? false, metaKey: init.metaKey ?? false, repeat: init.repeat ?? false,
}) as unknown as KeyboardEvent

describe('ShortcutRegistry registration', () => {
  it('notifies catalog subscribers on registration, disposal, and locale changes', () => {
    const registry = new ShortcutRegistry('windows', () => 'en')
    const heard: number[] = []
    registry.catalog.subscribe(() => { heard.push(registry.catalog.getSnapshot().length) })
    registry.fixedCatalog.subscribe(() => { heard.push(registry.fixedCatalog.getSnapshot().length) })
    const dispose = registry.register(command('session.new'))
    const remove = registry.registerFixed({ id: 'input.send' as ShortcutCommandId, group: 'existing', label: labels('send'), keys: ['Enter'] })
    registry.setLocale()
    dispose()
    remove()
    expect(heard).toEqual([1, 0, 1, 1, 1, 1, 0, 1, 0, 0])
  })

  it('publishes the active-locale label, both names, and the effective keycaps; disposal retracts the row', () => {
    let active: 'zh' | 'en' = 'zh'
    const registry = new ShortcutRegistry('windows', () => active)
    const dispose = registry.register(command('session.new', { defaults: { windows: { code: 'KeyN', modifiers: ['alt', 'shift'] } } }))
    expect(registry.catalog.getSnapshot()).toEqual([{
      id: 'session.new', group: 'session', order: 0, label: '中文session.new',
      names: { zh: '中文session.new', en: 'session.new' }, keys: ['Alt', '+', 'Shift', '+', 'N'],
      binding: { code: 'KeyN', modifiers: ['alt', 'shift'] },
    }])
    active = 'en'
    registry.setLocale()
    expect(registry.catalog.getSnapshot()[0]?.label).toBe('session.new')
    dispose()
    dispose()
    expect(registry.catalog.getSnapshot()).toEqual([])
  })

  it('orders rows by group, declared order, then registration', () => {
    const registry = new ShortcutRegistry('windows', () => 'en')
    const key = (code: string) => ({ windows: { code, modifiers: ['alt', 'shift'] as const }, macos: { code, modifiers: ['meta', 'alt'] as const } })
    registry.register(command('b', { order: 1, defaults: key('KeyB') }))
    registry.register(command('a', { order: 1, defaults: key('KeyA') }))
    registry.register(command('c', { order: 0, defaults: key('KeyC') }))
    registry.register(command('d', { group: 'terminal', defaults: key('KeyD') }))
    expect(registry.catalog.getSnapshot().map(row => row.id)).toEqual(['c', 'b', 'a', 'd'])
  })

  it('keeps a command without a binding on this platform unbound in the catalog', () => {
    const registry = new ShortcutRegistry('linux', () => 'en')
    registry.register(command('mac-only', { defaults: { macos: { code: 'KeyN', modifiers: ['meta'] } } }))
    expect(registry.catalog.getSnapshot()[0]).toMatchObject({ keys: [], binding: null })
    expect(registry.dispatch(event({ altKey: true }), { region: 'page', target: null, modal: false }, () => {}).status).toBe('pass')
  })

  it('rejects duplicate ids, overlapping defaults on any platform, and modifier-less defaults', () => {
    const registry = new ShortcutRegistry('windows', () => 'en')
    registry.register(command('session.new'))
    expect(() => registry.register(command('session.new'))).toThrow('Duplicate shortcut command: session.new')
    expect(() => registry.register(command('other', { defaults: { macos: { code: 'KeyN', modifiers: ['meta', 'alt'] } } })))
      .toThrow('Conflicting shortcut defaults: other and session.new (macos)')
    expect(() => registry.register(command('bare', { defaults: { windows: { code: 'KeyX', modifiers: [] } } })))
      .toThrow('Shortcut default requires a command modifier: bare')
    expect(() => registry.register(command('shift-only', { defaults: { windows: { code: 'KeyX', modifiers: ['shift'] } } })))
      .toThrow('Shortcut default requires a command modifier: shift-only')
    expect(registry.catalog.getSnapshot().map(row => row.id)).toEqual(['session.new'])
  })

  it('lists read-only actions beside commands and shares the id space with them', () => {
    const registry = new ShortcutRegistry('windows', () => 'en')
    registry.register(command('session.new'))
    const fixed: ShortcutFixedCommand = { id: 'input.send' as ShortcutCommandId, group: 'existing', label: labels('send'), keys: ['Enter'] }
    const dispose = registry.registerFixed(fixed)
    expect(() => registry.registerFixed(fixed)).toThrow('Duplicate shortcut command: input.send')
    expect(() => registry.register(command('input.send', { defaults: {} }))).toThrow('Duplicate shortcut command: input.send')
    expect(registry.fixedCatalog.getSnapshot()).toEqual([{ id: 'input.send', group: 'existing', order: 0, label: 'send', names: { zh: '中文send', en: 'send' }, keys: ['Enter'] }])
    dispose()
    dispose()
    expect(registry.fixedCatalog.getSnapshot()).toEqual([])
    registry.registerFixed(fixed)
    registry.registerFixed({ ...fixed, id: 'editor.save' as ShortcutCommandId, order: 2 })
    registry.registerFixed({ ...fixed, id: 'input.newline' as ShortcutCommandId, order: 1 })
    registry.registerFixed({ ...fixed, id: 'input.stop' as ShortcutCommandId })
    expect(registry.fixedCatalog.getSnapshot().map(row => row.id)).toEqual(['input.send', 'input.stop', 'input.newline', 'editor.save'])
    expect(registry.dispatch(event({ code: 'Enter', altKey: false }), { region: 'page', target: null, modal: false }, () => {}).status).toBe('pass')
  })
})

describe('ShortcutRegistry dispatch', () => {
  it('matches the Meta modifier as its own combination', () => {
    const registry = new ShortcutRegistry('windows', () => 'en')
    const run = vi.fn()
    registry.register(command('meta.go', { defaults: { windows: { code: 'KeyM', modifiers: ['meta'] } }, resolve: () => ({ status: 'handled', run }) }))
    registry.dispatch(event({ code: 'KeyM', altKey: false, shiftKey: false, metaKey: true }), { region: 'page', target: null, modal: false }, () => {})
    registry.dispatch(event({ code: 'KeyM', altKey: false, shiftKey: false, ctrlKey: true, metaKey: true }), { region: 'page', target: null, modal: false }, () => {})
    expect(run).toHaveBeenCalledOnce()
  })

  function bench(resolve: ShortcutCommand['resolve'], overrides: Partial<ShortcutCommand> = {}) {
    const registry = new ShortcutRegistry('windows', () => 'en')
    registry.register(command('go', { ...overrides, resolve }))
    const consume = vi.fn()
    return { registry, consume }
  }
  const page = { region: 'page', target: null, modal: false } as const

  it('matches the exact physical combination and consumes before running a handled resolution', () => {
    const run = vi.fn()
    const { registry, consume } = bench(() => ({ status: 'handled', run }), { regions: ['page', 'editable'] })
    expect(registry.dispatch(event({ altKey: true, shiftKey: true }), page, consume)).toEqual({ status: 'handled', commandId: 'go' })
    expect(consume).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledOnce()
    expect(registry.dispatch(event({ altKey: true, shiftKey: true, ctrlKey: true }), page, consume)).toEqual({ status: 'pass' })
    expect(registry.dispatch(event({ altKey: true }), page, consume)).toEqual({ status: 'pass' })
    expect(registry.dispatch(event({ altKey: true, shiftKey: true }), { region: 'editable', target: null, modal: false }, consume).status).toBe('handled')
  })

  it('passes when the focused region is not declared, and passes under an open dialog unless the command opts in', () => {
    const run = vi.fn()
    const { registry, consume } = bench(() => ({ status: 'handled', run }))
    expect(registry.dispatch(event({ altKey: true, shiftKey: true }), { region: 'terminal', target: null, modal: false }, consume)).toEqual({ status: 'pass' })
    expect(registry.dispatch(event({ altKey: true, shiftKey: true }), { ...page, modal: true }, consume)).toEqual({ status: 'pass' })
    expect(consume).not.toHaveBeenCalled()
    const { registry: plainRegistry, consume: plainConsume } = bench(() => ({ status: 'handled', run }))
    expect(plainRegistry.dispatch(event({ altKey: true, shiftKey: true }), { ...page, modal: true }, plainConsume)).toEqual({ status: 'pass' })
    const dialog = bench(() => ({ status: 'handled', run }), { inDialog: true })
    expect(dialog.registry.dispatch(event({ altKey: true, shiftKey: true }), { ...page, modal: true }, dialog.consume).status).toBe('handled')
    expect(dialog.registry.dispatch(event({ altKey: true, shiftKey: true }), { region: 'terminal', target: null, modal: false }, dialog.consume).status).toBe('pass')
  })

  it('leaves an unavailable action unconsumed', () => {
    const { registry, consume } = bench(() => ({ status: 'pass' }))
    expect(registry.dispatch(event({ altKey: true, shiftKey: true }), page, consume)).toEqual({ status: 'pass' })
    expect(consume).not.toHaveBeenCalled()
  })
})
