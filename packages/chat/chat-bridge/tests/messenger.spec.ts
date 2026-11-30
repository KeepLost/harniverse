/** Messenger: cards with text fallback, settlement, and failure handling against stub adapters. */

import { describe, expect, it } from 'vitest'
import { ChatAdapterError } from '@deepseek-ai/dsh-chat-adapter'
import { FakeChatAdapter } from '@deepseek-ai/dsh-chat-adapter-fake'
import { Messenger, SEND_FAILED_NOTICE } from '../src/messenger.ts'

const TARGET = { platform: 'fake', botId: 'fake-bot', route: { kind: 'direct', chatId: '1' } } as const

function messenger(adapter?: FakeChatAdapter): { messenger: Messenger; warnings: string[] } {
  const warnings: string[] = []
  return {
    warnings,
    messenger: new Messenger(
      { get: () => adapter },
      { info: () => undefined, warn: message => warnings.push(message) },
      () => Promise.resolve(),
    ),
  }
}

describe('Messenger.card', () => {
  it('returns nothing for a bot that is not registered', async () => {
    const { messenger: m } = messenger()
    expect(await m.card(TARGET, 'approval', 'body', [])).toBeUndefined()
  })

  it('uses an interaction card when buttons exist and plain text otherwise', async () => {
    const adapter = new FakeChatAdapter()
    const { messenger: m } = messenger(adapter)
    expect((await m.card(TARGET, 'approval', 'body', [{ id: 'a', label: 'A' }]))?.plain).toBe(false)
    expect((await m.card(TARGET, 'approval', 'body', []))?.plain).toBe(true)
    const noButtons = new FakeChatAdapter({ capabilities: { interactionButtons: false } })
    expect((await messenger(noButtons).messenger.card(TARGET, 'approval', 'body', [{ id: 'a', label: 'A' }]))?.plain).toBe(true)
    const noMethod = new FakeChatAdapter()
    Object.defineProperty(noMethod, 'sendInteraction', { value: undefined })
    expect((await messenger(noMethod).messenger.card(TARGET, 'approval', 'body', [{ id: 'a', label: 'A' }]))?.plain).toBe(true)
  })

  it('logs and returns nothing when delivery fails', async () => {
    const adapter = new FakeChatAdapter()
    adapter.failNext('interaction', new Error('nope'))
    const { messenger: m, warnings } = messenger(adapter)
    expect(await m.card(TARGET, 'question', 'body', [{ id: 'a', label: 'A' }])).toBeUndefined()
    expect(warnings).toEqual(['card to fake:fake-bot failed'])
  })
})

describe('Messenger.settle', () => {
  it('settles interaction cards, edits plain cards, and leaves cards it cannot touch', async () => {
    const adapter = new FakeChatAdapter()
    const { messenger: m } = messenger(adapter)
    const interactive = await m.card(TARGET, 'approval', 'body', [{ id: 'a', label: 'A' }])
    const plain = await m.card(TARGET, 'approval', 'body', [])
    await m.settle([interactive!, plain!], 'answered', 'Done.')
    expect(adapter.transcript.slice(-2).map(entry => entry.kind)).toEqual(['settle', 'edit'])
  })

  it('skips a missing adapter, a plain card without edit, and logs a failed settlement', async () => {
    const adapter = new FakeChatAdapter()
    const { messenger: m, warnings } = messenger(adapter)
    const plain = await m.card(TARGET, 'approval', 'body', [])
    const interactive = await m.card(TARGET, 'approval', 'body', [{ id: 'a', label: 'A' }])
    Object.defineProperty(adapter, 'edit', { value: undefined })
    await m.settle([plain!], 'answered', 'x')
    adapter.failNext('settle', new Error('settle broke'))
    await m.settle([interactive!], 'expired', 'x')
    expect(warnings).toEqual(['settling a card on fake:fake-bot failed'])
    await messenger().messenger.settle([plain!], 'answered', 'x')
  })
})

describe('Messenger.reply', () => {
  const route = TARGET.route

  it('sends the failure notice once when the platform refused the message', async () => {
    const adapter = new FakeChatAdapter()
    adapter.failNext('send', new ChatAdapterError('send-failed', 'fake', 'refused', { published: 'no' }))
    const { messenger: m, warnings } = messenger(adapter)
    expect(await m.reply(adapter, route, 'answer')).toBeUndefined()
    expect(adapter.transcript).toMatchObject([{ kind: 'send', message: { text: SEND_FAILED_NOTICE } }])
    expect(warnings).toEqual(['send to fake:fake-bot failed'])
  })

  it('stays quiet when the platform may hold the message', async () => {
    const adapter = new FakeChatAdapter()
    adapter.failNext('send', new ChatAdapterError('send-failed', 'fake', 'timeout', { published: 'unknown' }))
    const { messenger: m, warnings } = messenger(adapter)
    expect(await m.reply(adapter, route, 'answer')).toBeUndefined()
    expect(adapter.transcript).toEqual([])
    expect(warnings).toEqual(['send to fake:fake-bot failed'])
  })

  it('keeps the failure notice for an error that carries no publication fact', async () => {
    const adapter = new FakeChatAdapter()
    adapter.failNext('send', new Error('unclassified'))
    const { messenger: m } = messenger(adapter)
    await m.reply(adapter, route, 'answer')
    expect(adapter.transcript).toMatchObject([{ message: { text: SEND_FAILED_NOTICE } }])
  })

  it('ends a split reply at a failed chunk and claims failure only for a refusal', async () => {
    const refused = new FakeChatAdapter({ capabilities: { maxTextLength: 4 } })
    const lost = new FakeChatAdapter({ capabilities: { maxTextLength: 4 } })
    for (const [adapter, published] of [[refused, 'no'], [lost, 'unknown']] as const) {
      const send = adapter.send.bind(adapter)
      let calls = 0
      adapter.send = async (target, message) => {
        calls += 1
        if (calls === 2) throw new ChatAdapterError('send-failed', 'fake', 'second chunk', { published })
        return send(target, message)
      }
    }
    expect((await messenger(refused).messenger.reply(refused, route, 'one two'))?.messageId).toBe('fake-1')
    expect(refused.transcript.map(entry => entry.kind === 'send' ? entry.message.text : entry.kind)).toEqual(['one', SEND_FAILED_NOTICE])
    expect((await messenger(lost).messenger.reply(lost, route, 'one two'))?.messageId).toBe('fake-1')
    expect(lost.transcript.map(entry => entry.kind === 'send' ? entry.message.text : entry.kind)).toEqual(['one'])
  })
})
