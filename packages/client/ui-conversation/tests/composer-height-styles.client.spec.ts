import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The composer seat's height reaches the scroll body as one registered inheriting length. Registration alone
// restyles every inheritor on a change, so the subtrees that read none of it reset it: a growing composer must
// restyle the one control that clears it, not every message.
const root = await readFile(
  fileURLToPath(new URL('../src/client/skeleton/ConversationRoot.module.css', import.meta.url)),
  'utf8',
)
const chat = await readFile(
  fileURLToPath(new URL('../src/client/chat/ChatView.module.css', import.meta.url)),
  'utf8',
)

describe('composer height publication', () => {
  it('registers the composer height as an inheriting length with the fallback its readers use', () => {
    const registration = /@property --dsh-composer-height\s*\{[^}]*\}/s.exec(root)?.[0]
    expect(registration).toMatch(/syntax:\s*'<length>';/)
    expect(registration).toMatch(/inherits:\s*true;/)
    expect(registration).toMatch(/initial-value:\s*152px;/)
  })

  it('stops the height at the composer seat and the transcript, which read none of it', () => {
    expect(root).toMatch(/\.composerSeat\s*\{[^}]*--dsh-composer-height:\s*initial;/s)
    expect(chat).toMatch(/\.column\s*\{[^}]*--dsh-composer-height:\s*initial;/s)
  })
})
