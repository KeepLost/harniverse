/**
 * Tests for the image-offload contract: setting parsing, per-image user-turn
 * aging, pressure settlement, and the compaction/already-offloaded stop rules.
 */

import { describe, expect, it } from 'vitest'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  createImageOffloadFold,
  decideImageOffload,
  isImageOffloadOccurrences,
  OFFLOADED_IMAGE_STUB_TEXT,
  parseImageOffloadSetting,
  resolveImageOffloadDecisions,
} from '@deepseek-ai/dsh-image-offload-policy'
import type { ImageOffloadOptions } from '@deepseek-ai/dsh-image-offload-policy'

function images(count: number): ContentBlock[] {
  return Array.from({ length: count }, (_, index) => ({ type: 'image', attachment: { attachmentId: `a${index}` } }) as ContentBlock)
}

function userMessage(seq: number, imageCount = 0): SessionEvent {
  return {
    type: 'user/message',
    seq,
    time: 0,
    data: { id: `m${seq}`, role: 'user', content: images(imageCount), source: { kind: 'direct' } },
    surfaceOp: 'append',
    sourceEventSeqs: [seq],
  } as unknown as SessionEvent
}

function toolResult(seq: number, imageCount: number): SessionEvent {
  return {
    type: 'tool/result',
    seq,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: `t${seq}`,
        role: 'user',
        content: [{ type: 'tool-result', toolCallId: 'c1', content: images(imageCount) }],
        source: { kind: 'tool', callId: 'c1' },
      },
    },
    surfaceOp: 'append',
    sourceEventSeqs: [seq],
  } as unknown as SessionEvent
}

function assistantMessage(seq: number): SessionEvent {
  return {
    type: 'assistant/message',
    seq,
    time: 0,
    data: { turn: 1, step: 1, message: { id: `a${seq}`, role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { model: 'x' } } },
    surfaceOp: 'append',
    sourceEventSeqs: [seq],
  } as unknown as SessionEvent
}

function turnStart(seq: number): SessionEvent {
  return { type: 'turn/start', seq, time: 0, data: {} } as SessionEvent
}

function offload(seq: number, targets: readonly { messageSeq: number; imageIndex: number }[]): SessionEvent {
  return { type: 'image/offload', seq, time: 0, data: { targets } } as unknown as SessionEvent
}

function compactionReplace(seq: number, shadowed: number[]): SessionEvent {
  return {
    type: 'assistant/message',
    seq,
    time: 0,
    data: { turn: 1, step: 1, message: { id: `s${seq}`, role: 'assistant', content: [{ type: 'text', text: 'summary' }], source: { model: 'x' } } },
    surfaceOp: { op: 'replace', start: 0, end: 0 },
    sourceEventSeqs: shadowed,
  } as unknown as SessionEvent
}

describe('parseImageOffloadSetting', () => {
  it('accepts unlimited and positive integers only', () => {
    expect(parseImageOffloadSetting('unlimited')).toBe('unlimited')
    expect(parseImageOffloadSetting(1)).toBe(1)
    expect(parseImageOffloadSetting(4)).toBe(4)
    for (const bad of [0, -1, 1.5, 'four', null, undefined, true]) {
      expect(() => parseImageOffloadSetting(bad)).toThrow(TypeError)
    }
  })
})

describe('resolveImageOffloadDecisions', () => {
  it('offloads an image on the configured later user turn, not before', () => {
    const events = [userMessage(1, 1), assistantMessage(2), userMessage(3), assistantMessage(4), userMessage(5)]
    expect(resolveImageOffloadDecisions(events, { setting: 4 })).toEqual([])
    const thirdTurn = [...events, userMessage(7)]
    expect(resolveImageOffloadDecisions(thirdTurn, { setting: 4 })).toEqual([])
    const fourthTurn = [...thirdTurn, userMessage(8)]
    expect(resolveImageOffloadDecisions(fourthTurn, { setting: 4 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'age' },
    ])
  })

  it('counts only user messages: assistant, tool traffic, and multiple assistant turns do not age an image', () => {
    const events = [userMessage(1, 1), assistantMessage(2), toolResult(3, 0), assistantMessage(4), assistantMessage(5)]
    expect(resolveImageOffloadDecisions(events, { setting: 1 })).toEqual([])
    expect(resolveImageOffloadDecisions([...events, userMessage(6)], { setting: 1 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'age' },
    ])
  })

  it('ages each image occurrence independently by its carrying event', () => {
    const events = [userMessage(1, 1), userMessage(2, 2), userMessage(3), userMessage(4)]
    expect(resolveImageOffloadDecisions(events, { setting: 3 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'age' },
    ])
    expect(resolveImageOffloadDecisions([...events, userMessage(5)], { setting: 3 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'age' },
      { target: { messageSeq: 2, imageIndex: 0 }, reason: 'age' },
      { target: { messageSeq: 2, imageIndex: 1 }, reason: 'age' },
    ])
    expect(resolveImageOffloadDecisions(events, { setting: 4 })).toEqual([])
  })

  it('tracks tool-result re-reads as fresh occurrences', () => {
    const events = [userMessage(1, 1), userMessage(2), toolResult(3, 1), userMessage(4)]
    expect(resolveImageOffloadDecisions(events, { setting: 2 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'age' },
    ])
    expect(resolveImageOffloadDecisions([...events, userMessage(5)], { setting: 2 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'age' },
      { target: { messageSeq: 3, imageIndex: 0 }, reason: 'age' },
    ])
  })

  it('preserves image age through repeated identity-preserving tool-result rewrites', () => {
    const original = toolResult(0, 2) as SessionEvent<'tool/result'>
    const replacement = {
      ...original, seq: 2, sourceEventSeqs: [0], surfaceOp: { op: 'replace', start: 0, end: 0 },
    } as SessionEvent<'tool/result'>
    const second = {
      ...replacement, seq: 4, sourceEventSeqs: [2], surfaceOp: { op: 'replace', start: 2, end: 2 },
    } as SessionEvent<'tool/result'>
    const events = [original, userMessage(1), replacement, userMessage(3), second]
    expect(resolveImageOffloadDecisions(events, { setting: 3 })).toEqual([])
    expect(resolveImageOffloadDecisions([...events, userMessage(5)], { setting: 3 })).toEqual([
      { target: { messageSeq: 4, imageIndex: 0 }, reason: 'age' },
      { target: { messageSeq: 4, imageIndex: 1 }, reason: 'age' },
    ])
  })

  it('never re-settles an image a prior offload recorded', () => {
    const events = [userMessage(1, 1), userMessage(2), offload(3, [{ messageSeq: 1, imageIndex: 0 }]), userMessage(4), userMessage(5)]
    expect(resolveImageOffloadDecisions(events, { setting: 1 })).toEqual([])
  })

  it('stops counting images shadowed by a compaction replacement', () => {
    const events = [userMessage(1, 1), userMessage(2), compactionReplace(3, [1, 2]), userMessage(4), userMessage(5)]
    expect(resolveImageOffloadDecisions(events, { setting: 1 })).toEqual([])
    expect(resolveImageOffloadDecisions(events, { setting: 1, pressureCount: 1 })).toEqual([])
  })

  it('takes the oldest active images for pressure and combines with age decisions', () => {
    const events = [userMessage(1, 1), userMessage(2, 1), userMessage(3)]
    expect(resolveImageOffloadDecisions(events, { setting: 'unlimited', pressureCount: 1 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'pressure' },
    ])
    const aged = [userMessage(1, 1), userMessage(2, 1), userMessage(3), userMessage(4)]
    expect(resolveImageOffloadDecisions(aged, { setting: 3, pressureCount: 1 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'age' },
      { target: { messageSeq: 2, imageIndex: 0 }, reason: 'pressure' },
    ])
  })

  it('ignores non-image blocks, absent source seqs, non-surface events, and stray offload targets', () => {
    const mixed = [
      { ...userMessage(1, 1), data: { ...userMessage(1, 1).data, content: [{ type: 'text', text: 'hi' }, ...images(1)] } } as unknown as SessionEvent,
      turnStart(2),
      userMessage(3),
      userMessage(4),
    ]
    expect(resolveImageOffloadDecisions(mixed, { setting: 2 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'age' },
    ])
    const noSourceEvent = {
      type: 'user/message',
      seq: 1,
      time: 0,
      data: { id: 'm1', role: 'user', content: images(1), source: { kind: 'direct' } },
      surfaceOp: 'append',
    } as unknown as SessionEvent
    const withoutSourceSeqs = [noSourceEvent, userMessage(2), userMessage(3)]
    expect(resolveImageOffloadDecisions(withoutSourceSeqs, { setting: 2 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'age' },
    ])
    const stray = [userMessage(1, 1), offload(2, [{ messageSeq: 99, imageIndex: 0 }]), userMessage(3), userMessage(4)]
    expect(resolveImageOffloadDecisions(stray, { setting: 2 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'age' },
    ])
  })

  it('orders same-message pressure decisions by image index', () => {
    const events = [userMessage(1, 2), userMessage(2)]
    expect(resolveImageOffloadDecisions(events, { setting: 'unlimited', pressureCount: 2 })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'pressure' },
      { target: { messageSeq: 1, imageIndex: 1 }, reason: 'pressure' },
    ])
  })

  it('returns nothing under unlimited without pressure', () => {
    const events = [userMessage(1, 1), userMessage(2), userMessage(3), userMessage(4)]
    expect(resolveImageOffloadDecisions(events, { setting: 'unlimited' })).toEqual([])
    expect(OFFLOADED_IMAGE_STUB_TEXT).toContain('retained')
  })

  it('settles every active occurrence with reason modality on a text-only route', () => {
    const events = [userMessage(1, 2), assistantMessage(2), toolResult(3, 1), userMessage(4, 1)]
    expect(resolveImageOffloadDecisions(events, { setting: 'unlimited', routeAcceptsImages: false })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'modality' },
      { target: { messageSeq: 1, imageIndex: 1 }, reason: 'modality' },
      { target: { messageSeq: 3, imageIndex: 0 }, reason: 'modality' },
      { target: { messageSeq: 4, imageIndex: 0 }, reason: 'modality' },
    ])
  })

  it('bypasses the age limit entirely on a modality settlement', () => {
    const events = [userMessage(1, 1)]
    expect(resolveImageOffloadDecisions(events, { setting: 5, routeAcceptsImages: false })).toEqual([
      { target: { messageSeq: 1, imageIndex: 0 }, reason: 'modality' },
    ])
    expect(resolveImageOffloadDecisions(events, { setting: 5, routeAcceptsImages: true })).toEqual([])
  })

  it('never re-settles occurrences an earlier modality decision already stubbed', () => {
    const events = [
      userMessage(1, 1),
      offload(2, [{ messageSeq: 1, imageIndex: 0 }]),
      userMessage(3, 1),
    ]
    expect(resolveImageOffloadDecisions(events, { setting: 'unlimited', routeAcceptsImages: false })).toEqual([
      { target: { messageSeq: 3, imageIndex: 0 }, reason: 'modality' },
    ])
  })
})

describe('image-offload fold', () => {
  const original = toolResult(0, 2) as SessionEvent<'tool/result'>
  const rewritten = {
    ...original, seq: 3, sourceEventSeqs: [0], surfaceOp: { op: 'replace', start: 0, end: 0 },
  } as SessionEvent<'tool/result'>
  const log: SessionEvent[] = [
    original,
    userMessage(1, 1),
    userMessage(2),
    rewritten,
    offload(4, [{ messageSeq: 1, imageIndex: 0 }]),
    userMessage(5),
    compactionReplace(6, [1]),
    userMessage(7),
  ]
  const variants: readonly ImageOffloadOptions[] = [
    { setting: 2 },
    { setting: 3, pressureCount: 1 },
    { setting: 'unlimited', pressureCount: 3 },
    { setting: 5, routeAcceptsImages: false },
  ]

  it('agrees with the one-pass decision wherever the log is split and the fold state is stored in between', () => {
    for (const options of variants) {
      const expected = resolveImageOffloadDecisions(log, options)
      const whole = createImageOffloadFold()
      for (const event of log) whole.apply(event)
      expect(decideImageOffload(whole.occurrences, options)).toEqual(expected)
      for (let split = 0; split <= log.length; split += 1) {
        const head = createImageOffloadFold()
        for (const event of log.slice(0, split)) head.apply(event)
        const stored: unknown = JSON.parse(JSON.stringify(head.occurrences))
        if (!isImageOffloadOccurrences(stored)) throw new Error('expected a stored occurrence state')
        const tail = createImageOffloadFold(stored)
        for (const event of log.slice(split)) tail.apply(event)
        expect(decideImageOffload(tail.occurrences, options)).toEqual(expected)
      }
    }
    expect(resolveImageOffloadDecisions(log, variants[0]!).map(decision => decision.target)).toEqual([
      { messageSeq: 3, imageIndex: 0 },
      { messageSeq: 3, imageIndex: 1 },
    ])
  })

  it('copies restored occurrences so the stored state is never mutated', () => {
    const head = createImageOffloadFold()
    head.apply(userMessage(1, 1))
    const stored: unknown = JSON.parse(JSON.stringify(head.occurrences))
    if (!isImageOffloadOccurrences(stored)) throw new Error('expected a stored occurrence state')
    const tail = createImageOffloadFold(stored)
    tail.apply(userMessage(2))
    expect(tail.occurrences.map(occurrence => occurrence.age)).toEqual([1])
    expect(stored.map(occurrence => occurrence.age)).toEqual([0])
  })

  it('keeps only the occurrences still active', () => {
    const fold = createImageOffloadFold()
    fold.apply(userMessage(1, 2))
    fold.apply(userMessage(2, 1))
    fold.apply(offload(3, [{ messageSeq: 1, imageIndex: 0 }]))
    expect(fold.occurrences.map(occurrence => occurrence.target)).toEqual([
      { messageSeq: 1, imageIndex: 1 },
      { messageSeq: 2, imageIndex: 0 },
    ])
    fold.apply(compactionReplace(4, [1]))
    expect(fold.occurrences.map(occurrence => occurrence.target)).toEqual([{ messageSeq: 2, imageIndex: 0 }])
    fold.apply(offload(5, [{ messageSeq: 99, imageIndex: 0 }]))
    expect(fold.occurrences).toHaveLength(1)
  })

  it('accepts only a stored occurrence state this contract produced', () => {
    const occurrence = { target: { messageSeq: 1, imageIndex: 0 }, messageId: 'm1', attachmentId: 'a', age: 0 }
    expect(isImageOffloadOccurrences([occurrence])).toBe(true)
    const damaged: unknown[] = [
      undefined, 'x', [1], [null], [{ ...occurrence, target: null }], [{ ...occurrence, target: 7 }],
      [{ ...occurrence, target: { messageSeq: 0.5, imageIndex: 0 } }],
      [{ ...occurrence, target: { messageSeq: 1, imageIndex: -1 } }],
      [{ ...occurrence, messageId: '' }], [{ ...occurrence, messageId: 7 }],
      [{ ...occurrence, attachmentId: '' }], [{ ...occurrence, attachmentId: 3 }],
      [{ ...occurrence, age: 'x' }], [{ ...occurrence, age: 1.5 }], [{ ...occurrence, age: -1 }],
    ]
    for (const value of damaged) expect(isImageOffloadOccurrences(value), JSON.stringify(value)).toBe(false)
  })
})
