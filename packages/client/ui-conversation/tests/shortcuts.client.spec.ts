// @vitest-environment jsdom
/**
 * Conversation shortcut commands over the resident DOM: each presses the control the surface
 * renders for the current Session, passes without one, and lists the composer's fixed keys.
 */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { ShortcutCommand, ShortcutFixedCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ISessions } from '@deepseek-ai/dsh-client-runtime/client'
import { registerConversationShortcuts } from '../src/client/shortcuts.ts'

const sid = (id: string) => id as SessionId

afterEach(() => { document.body.innerHTML = '' })

async function bench(platform: 'linux' | 'macos' = 'linux') {
  const ctx = new Context()
  const list = createSnapshotStore<{ current: SessionId | undefined }>({ current: sid('s1') })
  ctx.provide('shortcuts', {
    platform,
    register: (command: ShortcutCommand) => { registered.set(command.id, command); return () => { registered.delete(command.id) } },
    registerFixed: (command: ShortcutFixedCommand) => { fixed.set(command.id, command); return () => { fixed.delete(command.id) } },
  })
  const registered = new Map<string, ShortcutCommand>()
  const fixed = new Map<string, ShortcutFixedCommand>()
  const sessions = { list } as unknown as ISessions
  const fiber = ctx.plugin({ name: 'conversation', inject: [], apply: (scope: Context) => { registerConversationShortcuts(scope, sessions) } })
  await fiber.await()
  await vi.waitFor(() => { expect(registered.size).toBe(7); expect(fixed.size).toBe(6) })
  return { fiber, list, registered, fixed }
}

/** A second Session's conversation comes first in the document; commands must skip it. */
function surface(): { composer: HTMLTextAreaElement; pending: HTMLButtonElement[]; copy: HTMLButtonElement[]; tabs: HTMLElement } {
  document.body.innerHTML = `
    <div data-conversation-scroll data-conversation-session="other">
      <div data-conversation-region="composer"><textarea></textarea></div>
      <button data-pending-toggle>other pending</button>
      <div data-turn-tail><button data-message-copy>other copy</button></div>
    </div>
    <div role="tablist" data-conversation-session="other"><button data-conversation-view="trajectory">other trajectory</button></div>
    <div role="tablist" data-conversation-session="s1">
      <button data-conversation-view="chat">chat</button>
      <button data-conversation-view="trajectory">trajectory</button>
    </div>
    <div data-conversation-scroll data-conversation-session="s1" style="height: 10px">
      <div data-conversation-region="composer"><textarea></textarea></div>
      <button data-pending-toggle>approval</button>
      <div data-turn-tail><button data-message-copy>first</button></div>
      <div data-turn-tail><button data-message-copy>last</button></div>
      <button data-pending-toggle>question</button>
      <div hidden><button data-pending-toggle>expand notice</button></div>
    </div>`
  const scope = document.querySelector('[data-conversation-scroll][data-conversation-session="s1"]')!
  return {
    composer: scope.querySelector('textarea')!,
    pending: [...scope.querySelectorAll<HTMLButtonElement>('[data-pending-toggle]')],
    copy: [...scope.querySelectorAll<HTMLButtonElement>('[data-message-copy]')],
    tabs: document.querySelector('[role="tablist"][data-conversation-session="s1"]')!,
  }
}

/** Resolve in the page region and run; a pass fails the test. */
function fire(command: ShortcutCommand) {
  const resolution = command.resolve({ region: 'page', target: null, modal: false })
  if (resolution.status !== 'handled') throw new Error('expected a handled resolution')
  resolution.run()
}

it('registers the seven commands with their keys and the six composer keys', async () => {
  const b = await bench()
  const keys = [...b.registered.values()].map(command => [command.id, command.group, command.defaults.windows, command.defaults.macos])
  expect(keys).toEqual([
    ['conversation.focusInput', 'conversation', { code: 'KeyI', modifiers: ['alt', 'shift'] }, { code: 'KeyI', modifiers: ['meta', 'alt'] }],
    ['conversation.pendingToggle', 'conversation', { code: 'KeyE', modifiers: ['alt', 'shift'] }, { code: 'KeyE', modifiers: ['meta', 'alt'] }],
    ['conversation.view.chat', 'navigation', { code: 'Digit1', modifiers: ['alt', 'shift'] }, { code: 'Digit1', modifiers: ['meta', 'alt'] }],
    ['conversation.view.trajectory', 'navigation', { code: 'Digit2', modifiers: ['alt', 'shift'] }, { code: 'Digit2', modifiers: ['meta', 'alt'] }],
    ['conversation.view.stats', 'navigation', { code: 'Digit3', modifiers: ['alt', 'shift'] }, { code: 'Digit3', modifiers: ['meta', 'alt'] }],
    ['conversation.scrollToLatest', 'navigation', { code: 'End', modifiers: ['control'] }, { code: 'ArrowDown', modifiers: ['meta'] }],
    ['conversation.copyReply', 'conversation', { code: 'KeyC', modifiers: ['alt', 'shift'] }, { code: 'KeyC', modifiers: ['meta', 'alt'] }],
  ])
  expect(b.registered.get('conversation.focusInput')!.label.zh()).toBe('聚焦消息输入框')
  expect(b.registered.get('conversation.copyReply')!.label.en()).toBe('Copy last assistant reply')
  expect(b.registered.get('conversation.scrollToLatest')!.regions).toEqual(['page'])
  expect(Object.fromEntries([...b.fixed.values()].map(command => [command.id, command.keys]))).toEqual({
    'input.send': ['Enter'], 'input.newline': ['Shift', '+', 'Enter'], 'input.steer': ['Ctrl', '+', 'Enter'],
    'input.slash': ['/'], 'input.mention': ['@'], 'input.stop': ['Esc', 'Esc'],
  })
  expect(b.fixed.get('input.steer')!.label.zh()).toBe('插话或排队发送')
  await b.fiber.dispose()
  expect(b.registered.size).toBe(0)
  expect(b.fixed.size).toBe(0)
})

it('presents the composer keys with macOS symbols there', async () => {
  const { fixed } = await bench('macos')
  expect(fixed.get('input.newline')!.keys).toEqual(['⇧', 'Enter'])
  expect(fixed.get('input.steer')!.keys).toEqual(['⌘', 'Enter'])
})

it('acts on the current Session: focus the composer, press the last pending toggle and reply copy, and switch views', async () => {
  const b = await bench()
  expect(b.registered.get('conversation.focusInput')!.resolve({ region: 'page', target: null, modal: false })).toEqual({ status: 'pass' })
  const s = surface()
  const pressed = vi.fn()
  for (const button of [...s.pending, ...s.copy, ...s.tabs.querySelectorAll('button'), ...document.querySelectorAll<HTMLButtonElement>('[data-conversation-session="other"] button')]) {
    button.addEventListener('click', () => { pressed(button.textContent) })
  }
  fire(b.registered.get('conversation.focusInput')!)
  expect(document.activeElement).toBe(s.composer)
  fire(b.registered.get('conversation.pendingToggle')!)
  fire(b.registered.get('conversation.copyReply')!)
  fire(b.registered.get('conversation.view.trajectory')!)
  expect(b.registered.get('conversation.view.stats')!.resolve({ region: 'page', target: null, modal: false })).toEqual({ status: 'pass' })
  expect(pressed.mock.calls).toEqual([['question'], ['last'], ['trajectory']])
})

it('moves the current scrollport to its latest message and passes without a current Session', async () => {
  const b = await bench()
  const s = surface()
  const scroller = s.composer.closest('[data-conversation-scroll]') as HTMLElement
  Object.defineProperty(scroller, 'scrollHeight', { value: 900, configurable: true })
  fire(b.registered.get('conversation.scrollToLatest')!)
  expect(scroller.scrollTop).toBe(900)
  b.list.set({ current: undefined })
  for (const command of b.registered.values()) {
    expect(command.resolve({ region: 'page', target: null, modal: false })).toEqual({ status: 'pass' })
  }
})
