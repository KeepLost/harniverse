import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { readSessionCompactionRounds } from '@deepseek-ai/dsh-session-query'
import { TestSessionQueryEngine } from './test-service.ts'

function message(seq: number): SessionEvent {
  return {
    type: 'user/message',
    seq,
    time: seq + 1,
    data: createUserMessage({ content: [{ type: 'text', text: `message ${seq}` }], source: { kind: 'user' } }),
    surfaceOp: 'append',
  }
}

function summary(seq: number, replaced: readonly number[], start: number, end: number): SessionEvent {
  return {
    type: 'compaction/summary',
    seq,
    time: seq + 1,
    data: {
      compactionId: CompactionId(`round-${seq}`),
      summary: [{ type: 'reasoning', text: 'not summary text' }, { type: 'text', text: `summary ${seq}` }, { type: 'text', text: 'second block' }],
      shadowedRange: { start, end },
      shadowedSeqs: [...replaced],
      shadowedTokenCount: replaced.length * 10,
      provider: 'mock',
      model: 'mock-model',
    },
  }
}

function checkpoint(seq: number, summarySeq: number, start: number, replaced: readonly number[]): SessionEvent {
  const last = replaced.at(-1)
  if (last === undefined) throw new Error('a checkpoint replaces at least one event')
  return {
    type: 'user/message',
    seq,
    time: seq + 1,
    data: createUserMessage({
      content: [{ type: 'text', text: 'checkpoint' }],
      source: { kind: 'plugin', plugin: 'compact', compactionId: CompactionId(`round-${summarySeq}`) },
    }),
    surfaceOp: { op: 'replace', start, end: last },
    sourceEventSeqs: [start, summarySeq, ...replaced],
  }
}

describe('compaction rounds', () => {
  it('reads each round with its replaced span and the committed rounds it folded in', () => {
    const events = [
      message(0), message(1), message(2),
      summary(3, [0, 1, 2], 0, 2),
      checkpoint(4, 3, 0, [0, 1, 2]),
      message(5), message(6),
      summary(7, [4, 5, 6], 4, 6),
      checkpoint(8, 7, 4, [4, 5, 6]),
      message(9),
      summary(10, [8, 9], 8, 9),
    ]

    expect(readSessionCompactionRounds(events)).toEqual([
      {
        seq: 3, checkpointSeq: 4, start: 0, end: 2, replacedEventSeqs: [0, 1, 2], tokenCount: 30,
        provider: 'mock', model: 'mock-model', text: 'summary 3\nsecond block', parentSeqs: [],
      },
      {
        seq: 7, checkpointSeq: 8, start: 4, end: 6, replacedEventSeqs: [4, 5, 6], tokenCount: 30,
        provider: 'mock', model: 'mock-model', text: 'summary 7\nsecond block', parentSeqs: [3],
      },
      {
        seq: 10, start: 8, end: 9, replacedEventSeqs: [8, 9], tokenCount: 20,
        provider: 'mock', model: 'mock-model', text: 'summary 10\nsecond block', parentSeqs: [7],
      },
    ])
  })

  it('leaves a round pending when the next event is not the checkpoint that cites it', () => {
    const events = [message(0), summary(1, [0], 0, 0), message(2)]
    expect(readSessionCompactionRounds(events)).toEqual([expect.objectContaining({ seq: 1, parentSeqs: [] })])
    expect(readSessionCompactionRounds(events).map(round => 'checkpointSeq' in round)).toEqual([false])
    expect(readSessionCompactionRounds([])).toEqual([])
  })

  it('reads the rounds of a live session and an absent session alike through the service', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(TestSessionQueryEngine)
    const session = ctx.sessions.create(SessionId('rounds'))
    const source = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'exact source' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('compaction/start', { compactionId: CompactionId('live'), turn: null })
    const summarized = session.append('compaction/summary', summary(0, [0], 0, 0).data as never)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'summary 0' }],
      source: { kind: 'plugin', plugin: 'compact', compactionId: CompactionId('live') },
    }), {
      surfaceOp: { op: 'replace', start: source.seq, end: source.seq },
      sourceEventSeqs: [source.seq, summarized.seq],
    })

    const expected = [expect.objectContaining({ seq: summarized.seq, checkpointSeq: summarized.seq + 1 })]
    await expect(ctx.sessionQuery.readCompactionRounds(session.id)).resolves.toEqual(expected)
    await expect(ctx.sessionQuery.readCompactionRounds(session.id, new AbortController().signal))
      .resolves.toEqual(expected)
    await expect(ctx.sessionQuery.readCompactionRounds(SessionId('absent'))).rejects.toThrow()
  })
})
