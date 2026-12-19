// @vitest-environment jsdom
// Bot-prompt origin label: the structural read of a user message's logged
// origin, and the quiet label it puts on user and steering bubbles for
// exactly the bot prompts the Host marked model-visible.

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ChatNodeViewProps } from '../src/client/contract/slots.ts'
import { UserMessageNodeView } from '../src/client/chat/MessageItem.tsx'
import { botPromptOrigin } from '../src/client/chat/prompt-origin.ts'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

const t: ChatNodeViewProps['t'] = makeTranslate(zh, commonZh)
const PROMPT = '把今天的日志总结一下'
const BOT = {
  kind: 'user',
  origin: { channel: 'bot', platform: 'telegram', platformUserId: '123456789', modelVisible: true },
} as const

/** Render one settled user or steering bubble over the given logged source. */
function mount(kind: 'user' | 'steering', source: unknown) {
  return render(
    <UserMessageNodeView
      {...{
        node: {
          key: 'k', kind, id: '1', target: 'chat', anchorSeq: 1,
          location: { kind: 'session' }, visibility: 'visible',
          data: { kind, seq: 1, time: 1, messageId: 'm1', content: [{ type: 'text', text: PROMPT }], source },
        },
        t,
      } as never as ChatNodeViewProps<'user' | 'steering'>}
    />,
  )
}

describe('botPromptOrigin', () => {
  it('reads the platform identity of a bot prompt the Host marked model-visible', () => {
    expect(botPromptOrigin(BOT)).toEqual({ platform: 'telegram', platformUserId: '123456789' })
  })

  it.each([
    ['a prompt from the web', { kind: 'user', origin: { channel: 'web' } }],
    ['a prompt from the command line', { kind: 'user', origin: { channel: 'cli' } }],
    ['a bot prompt outside a bot-facing workspace', { kind: 'user', origin: { channel: 'bot', platform: 'telegram', platformUserId: '123456789' } }],
    ['a bot prompt the Host did not mark', { kind: 'user', origin: { channel: 'bot', platform: 'telegram', platformUserId: '123456789', modelVisible: false } }],
    ['a bot prompt with no platform', { kind: 'user', origin: { channel: 'bot', platformUserId: '123456789', modelVisible: true } }],
    ['a bot prompt with a non-string user id', { kind: 'user', origin: { channel: 'bot', platform: 'telegram', platformUserId: 42, modelVisible: true } }],
    ['a source that declares no origin', { kind: 'user' }],
    ['a non-object source', null],
  ])('names no identity for %s', (_name, source) => {
    expect(botPromptOrigin(source)).toBeUndefined()
  })
})

describe('user bubble origin label', () => {
  it.each([
    { kind: 'user', name: 'a turn-opening user message' },
    { kind: 'steering', name: 'a message admitted into a running turn' },
  ] as const)('labels $name with the platform and platform user id, leaving the text as logged', ({ kind }) => {
    mount(kind, BOT)
    const label = screen.getByText('telegram · 123456789')
    expect(label.getAttribute('data-prompt-origin')).toBe('bot')
    expect(label.textContent).toBe(t('message.botOrigin', { platform: 'telegram', id: '123456789' }))
    // The label is a sibling of the bubble: the message text stays the exact logged prompt.
    expect(screen.getByText(PROMPT)).toBeTruthy()
  })

  it.each([
    ['a prompt from the web', { kind: 'user', origin: { channel: 'web' } }],
    ['a prompt from the command line', { kind: 'user', origin: { channel: 'cli' } }],
    ['a bot prompt the Host did not mark', { kind: 'user', origin: { channel: 'bot', platform: 'telegram', platformUserId: '123456789' } }],
    ['a source with no origin', { kind: 'user' }],
  ])('shows no label for %s', (_name, source) => {
    mount('user', source)
    expect(screen.queryByText('telegram · 123456789')).toBeNull()
    expect(document.querySelector('[data-prompt-origin]')).toBeNull()
    expect(screen.getByText(PROMPT)).toBeTruthy()
  })
})
