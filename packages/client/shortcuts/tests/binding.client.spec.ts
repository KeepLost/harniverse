import { describe, expect, it } from 'vitest'
import { bindingKey, normalizeBinding, presentBinding } from '../src/client/binding.ts'
import { detectPlatform, detectRuntime } from '../src/client/dom.ts'

describe('shortcut binding normalization', () => {
  it('deduplicates and orders the modifier set canonically', () => {
    expect(normalizeBinding({ code: 'KeyK', modifiers: ['shift', 'control', 'alt', 'shift'] }))
      .toEqual({ code: 'KeyK', modifiers: ['control', 'alt', 'shift'] })
    expect(normalizeBinding({ code: 'KeyK', modifiers: ['meta'] }))
      .toEqual({ code: 'KeyK', modifiers: ['meta'] })
    expect(normalizeBinding({ code: 'Digit1', modifiers: ['shift', 'alt'] }))
      .toEqual({ code: 'Digit1', modifiers: ['alt', 'shift'] })
  })

  it('rejects unsupported physical codes and accepts the navigation keys', () => {
    expect(() => normalizeBinding({ code: 'Keyk', modifiers: ['control'] })).toThrow('Unsupported shortcut code: Keyk')
    expect(() => normalizeBinding({ code: 'End', modifiers: ['control'] })).not.toThrow()
  })

  it('indexes a binding by its exact physical combination', () => {
    expect(bindingKey({ code: 'KeyK', modifiers: ['control', 'shift'] })).toBe('control+shift+KeyK')
    expect(bindingKey({ code: 'KeyK', modifiers: ['control'] })).not.toBe(bindingKey({ code: 'KeyK', modifiers: ['control', 'shift'] }))
  })
})

describe('shortcut keycap presentation', () => {
  it('joins Windows keycaps with plus signs and names the key', () => {
    expect(presentBinding({ code: 'KeyK', modifiers: ['control', 'shift'] }, 'windows')).toEqual(['Ctrl', '+', 'Shift', '+', 'K'])
    expect(presentBinding({ code: 'Backquote', modifiers: ['control'] }, 'windows')).toEqual(['Ctrl', '+', '`'])
    expect(presentBinding({ code: 'ArrowUp', modifiers: ['alt'] }, 'windows')).toEqual(['Alt', '+', '↑'])
  })

  it('presents macOS modifiers as adjacent symbols', () => {
    expect(presentBinding({ code: 'Slash', modifiers: ['meta'] }, 'macos')).toEqual(['⌘', '/'])
    expect(presentBinding({ code: 'KeyB', modifiers: ['meta', 'alt'] }, 'macos')).toEqual(['⌘', '⌥', 'B'])
  })

  it('presents Linux with words and plus signs and renders no keys for an unbound command', () => {
    expect(presentBinding({ code: 'Comma', modifiers: ['alt', 'shift'] }, 'linux')).toEqual(['Alt', '+', 'Shift', '+', ','])
    expect(presentBinding(null, 'linux')).toEqual([])
  })
})

describe('device detection', () => {
  it('reads the platform from client hints before the legacy platform string', () => {
    expect(detectPlatform({ platform: 'MacIntel' })).toBe('macos')
    expect(detectPlatform({ platform: 'Win32', userAgentData: { platform: 'Linux' } })).toBe('linux')
    expect(detectPlatform({ platform: 'Linux x86_64', userAgentData: { platform: 'macOS' } })).toBe('macos')
    expect(detectPlatform({ platform: 'Win32', userAgentData: { platform: 'Windows' } })).toBe('windows')
    expect(detectPlatform({ platform: '' })).toBe('linux')
    expect(detectPlatform({})).toBe('linux')
  })

  it('recognizes the Desktop shell by its exposed bridges', () => {
    expect(detectRuntime({} as unknown as Window)).toBe('web')
    expect(detectRuntime({ harniverseDirectory: {} } as unknown as Window)).toBe('desktop')
    expect(detectRuntime({ harniverseDesktop: {} } as unknown as Window)).toBe('desktop')
  })
})
