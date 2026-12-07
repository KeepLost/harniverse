import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The running status row is a live indicator: selecting it while dragging across the transcript copies only its
// progress text. Pins the standard property and the WebKit prefix, which Safari needs.
const css = await readFile(
  fileURLToPath(new URL('../src/client/chat/ChatView.module.css', import.meta.url)),
  'utf8',
)

describe('running status row', () => {
  it('cannot be selected, with the WebKit prefix', () => {
    const block = /\.turnStatus\s*\{[^}]*\}/s.exec(css)?.[0]
    expect(block).toContain('-webkit-user-select: none;')
    expect(block).toContain('user-select: none;')
  })
})
