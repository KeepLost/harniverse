/**
 * The offload decision on a windowed session: the occurrence fold resumes from
 * the state its boundary stored, so the request boundary reads nothing before
 * the window; a window without that state streams the stored prefix once and
 * reaches the same decisions.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import LlmRuntime, { CallId, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm'
import { createImageOffloadFold, resolveImageOffloadDecisions } from '@deepseek-ai/dsh-image-offload-policy'
import type { ImageOffloadOccurrence, ImageOffloadSetting } from '@deepseek-ai/dsh-image-offload-policy'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHistorySource, SessionTurnBoundary } from '@deepseek-ai/dsh-session'
import * as imageOffload from '../src/index.ts'

const KEY = 'compaction-image-offload'
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

function image(id: string): ContentBlock {
  return { type: 'image', attachment: { attachmentId: AttachmentId(id), mediaType: 'image/png', bytes: 4, width: 1, height: 1 } }
}

function user(...blocks: ContentBlock[]) {
  return createUserMessage({ source: { kind: 'user' }, content: blocks })
}

async function setup(setting: ImageOffloadSetting = 'unlimited') {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  ctx.provide('settings', { get: () => ({ imageOffloadAfterUserTurns: setting }) })
  await ctx.plugin(imageOffload)
  return ctx
}

/**
 * Two closed turns and an open third: an aged image, a second image message
 * whose first image a prior offload settled, and a tool-result image.
 * @returns the live source and the boundary its second turn closed.
 */
function richSource(ctx: Context): { source: Session; boundary: SessionTurnBoundary } {
  const source = ctx.sessions.create(SessionId('windowed-source'))
  source.append('turn/start', { turn: 1 })
  source.append('user/message', user(image('a')), { surfaceOp: 'append' })
  source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  source.append('turn/start', { turn: 2 })
  source.append('user/message', user({ type: 'text', text: 'follow-up' }), { surfaceOp: 'append' })
  const second = source.append('user/message', user(image('c0'), image('c1')), { surfaceOp: 'append' })
  source.append('tool/result', {
    turn: 2,
    step: 1,
    message: createToolResultMessage({ callId: CallId('read'), content: [image('r')], isError: false }),
  }, { surfaceOp: 'append' })
  source.append('image/offload', { targets: [{ messageSeq: second.seq, imageIndex: 0 }] })
  source.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const boundary = source.turnBoundaryState()
  if (boundary === undefined) throw new Error('the second turn left no boundary')
  source.append('turn/start', { turn: 3 })
  source.append('user/message', user({ type: 'text', text: 'third prompt' }), { surfaceOp: 'append' })
  return { source, boundary }
}

/** Publish the window of `source` past `boundary` over a resolver that records every stored read. */
function publishWindow(
  ctx: Context,
  source: Session,
  boundary: SessionTurnBoundary,
  id: SessionId,
  state: SessionTurnBoundary | undefined,
  reads: number[],
): Session {
  const events = [...source.events]
  const history: SessionHistorySource = {
    firstSeq: boundary.baseSeq,
    eventAt: (seq) => {
      reads.push(seq)
      return events[seq]
    },
  }
  const windowed = ctx.sessions.prepare(id, {
    seedSource: 'persistence',
    seed: structuredClone(events.slice(boundary.baseSeq)),
    meta: { ...source.header, id },
    history,
    surface: state === undefined
      ? { nodes: source.surface.nodes.filter(seq => seq < boundary.baseSeq), replaceGeneration: boundary.surface.replaceGeneration }
      : boundary.surface,
    ...state === undefined ? {} : { boundary: state },
  })
  const detach = ctx.sessions.enter(windowed)
  ctx.effect(() => detach, 'windowed image-offload session')
  ctx.sessions.announce(windowed)
  return windowed
}

function project(ctx: Context, session: Session): GenerateOptions {
  const options: GenerateOptions = { provider: 'mock', model: 'mock', sessionId: session.id, messages: session.deriveMessages() }
  return ctx.waterfall(ctx.llm, 'llm/project-request', options, () => options)
}

/** The targets a session's resident offload events settled. */
function offloaded(session: Session) {
  return session.eventsFrom(session.firstResidentSeq)
    .filter(event => event.type === 'image/offload')
    .flatMap(event => event.type === 'image/offload' ? event.data.targets.map(target => ({ ...target })) : [])
}

/** The occurrences a complete fold of `session` through `throughSeq` holds, as a boundary stores them. */
function foldAt(session: Session, throughSeq: number): ImageOffloadOccurrence[] {
  const fold = createImageOffloadFold()
  for (const event of session.events.slice(0, throughSeq)) fold.apply(event)
  return JSON.parse(JSON.stringify(fold.occurrences)) as ImageOffloadOccurrence[]
}

describe('image offload on a windowed session', () => {
  it.each([1, 2, 'unlimited'] as const)('settles the same images as the complete log with setting %s, reading no stored event outside the surface', async (setting) => {
    const ctx = await setup(setting)
    const { source, boundary } = richSource(ctx)
    const expected = resolveImageOffloadDecisions(source.events, { setting })
    const reads: number[] = []
    const windowed = publishWindow(ctx, source, boundary, SessionId('windowed'), boundary, reads)
    expect(windowed.firstResidentSeq).toBe(boundary.baseSeq)
    expect(reads).toEqual([])

    const request = project(ctx, windowed)

    expect(offloaded(windowed)).toEqual(expected.map(decision => ({ ...decision.target })))
    expect(request.messages).toHaveLength(source.surface.nodes.length)
    // Only the surface nodes before the window are read, once each, to project the request.
    expect([...new Set(reads)].sort((a, b) => a - b)).toEqual([1, 4, 5, 6])
    expect(windowed.historicalReadCount).toBe(4)
  })

  it.each([
    ['no boundary state', undefined],
    ['a damaged stored state', 'not-an-occurrence-state'],
  ] as const)('streams the stored prefix once and still decides like the complete log with %s', async (_label, damaged) => {
    const ctx = await setup(1)
    const { source, boundary } = richSource(ctx)
    const expected = resolveImageOffloadDecisions(source.events, { setting: 1 })
    const reads: number[] = []
    const state = damaged === undefined ? undefined : { ...boundary, contributors: { [KEY]: damaged } }
    const windowed = publishWindow(ctx, source, boundary, SessionId('windowed-fallback'), state, reads)

    project(ctx, windowed)
    const streamed = [...reads]
    project(ctx, windowed)

    expect(offloaded(windowed)).toEqual(expected.map(decision => ({ ...decision.target })))
    expect([...new Set(streamed)].sort((a, b) => a - b)).toEqual(Array.from({ length: boundary.baseSeq }, (_, seq) => seq))
    expect(reads.slice(streamed.length)).toEqual([])
  })

  it('stores the occurrence fold at each turn boundary, including the one a windowed session closes', async () => {
    const ctx = await setup(1)
    const { source, boundary } = richSource(ctx)
    // The latest completed turn is the second one; the open third turn adds nothing yet.
    const stored = source.turnBoundaryState()
    expect(stored?.baseSeq).toBe(boundary.baseSeq)
    expect(stored?.contributors?.[KEY]).toEqual(foldAt(source, boundary.baseSeq))

    const windowed = publishWindow(ctx, source, boundary, SessionId('windowed-boundary'), boundary, [])
    windowed.deriveMessages()
    const readsBefore = windowed.historicalReadCount
    windowed.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    const closed = windowed.turnBoundaryState()
    expect(closed?.baseSeq).toBe(windowed.seq)
    expect(closed?.contributors?.[KEY]).toEqual(foldAt(source, source.seq))
    expect(windowed.historicalReadCount).toBe(readsBefore)
  })
})
