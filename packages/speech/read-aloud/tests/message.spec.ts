/** Windowed lookup of one assistant message in a stored Session log. */
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import { expect, it } from 'vitest'
import { findReply, replyIn, WINDOW } from '../src/message.ts'
import { logPages, prompt, reply } from './log-double.ts'

const never = new AbortController().signal
const id = (value: string): MessageId => value as MessageId

function log(length: number, replies: Record<number, ReturnType<typeof reply>>): ReturnType<typeof reply>[] {
  return Array.from({ length }, (_unused, seq) => replies[seq] ?? prompt(seq))
}

it('pages from the newest window backward until the message is found and joins the text blocks', async () => {
  const events = log(600, { 10: reply(10, 'early', '第一段。', '第二段。'), 590: reply(590, 'late', '最新。') })
  const { reader, reads } = logPages(events)
  expect(await findReply(reader, id('late'), never)).toEqual({ seq: 590, markdown: '最新。' })
  expect(reads).toEqual([{ beforeSeq: undefined, maxEvents: WINDOW }])
  reads.length = 0
  expect(await findReply(reader, id('early'), never)).toEqual({ seq: 10, markdown: '第一段。第二段。' })
  expect(reads).toEqual([
    { beforeSeq: undefined, maxEvents: WINDOW }, { beforeSeq: 344, maxEvents: WINDOW }, { beforeSeq: 88, maxEvents: WINDOW },
  ])
  reads.length = 0
  expect(await findReply(reader, id('absent'), never)).toBeUndefined()
  expect(reads).toHaveLength(3)
})

it('stops paging at the first window that has no earlier events', async () => {
  const { reader, reads } = logPages(log(300, { 280: reply(280, 'found', '找到了。') }))
  expect(await findReply(reader, id('found'), never)).toEqual({ seq: 280, markdown: '找到了。' })
  expect(reads).toEqual([{ beforeSeq: undefined, maxEvents: WINDOW }])
  expect(await findReply(reader, id('absent'), never)).toBeUndefined()
  expect(reads.slice(1)).toEqual([{ beforeSeq: undefined, maxEvents: WINDOW }, { beforeSeq: 44, maxEvents: WINDOW }])
  expect(await findReply(logPages([]).reader, id('absent'), never)).toBeUndefined()
})

it('matches only an append-origin assistant message with the requested identity', () => {
  const shared = id('shared')
  expect(replyIn([prompt(0, 'shared')], shared)).toBeUndefined()
  expect(replyIn([reply(1, 'shared', '回答。')], shared)).toEqual({ seq: 1, markdown: '回答。' })
  expect(replyIn([reply(2, 'other', '别的。')], shared)).toBeUndefined()
  const replaced = { ...reply(3, 'shared', '替换。'), surfaceOp: { op: 'replace', start: 1, end: 1 } } as const
  expect(replyIn([replaced as unknown as ReturnType<typeof reply>], shared)).toBeUndefined()
})

it('stops reading when the caller cancels', async () => {
  const cancelled = new AbortController()
  cancelled.abort(new Error('listener left'))
  await expect(findReply(logPages(log(10, {})).reader, id('x'), cancelled.signal)).rejects.toThrow('listener left')
})

it('refuses a page that claims earlier events but holds none, instead of searching forever', async () => {
  const reader = { read: async () => ({ events: [], hasMore: true }) }
  await expect(findReply(reader, id('x'), never)).rejects.toThrow('the Session log reported earlier events in a page that holds none')
})
