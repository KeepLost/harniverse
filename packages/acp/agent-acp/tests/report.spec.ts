/**
 * What an external agent reports of its work: the diff it sends with a tool
 * result is kept, where the presenter of its scope draws it as a diff card; a
 * report it sends after its turn ended reaches the person; and the retry
 * notices of an agent whose profile reads them are said once, not shown as
 * the reply.
 */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JsonValue, SessionEvent } from '@deepseek-ai/dsh-session'
import { chunk, dispose, harness, run, type Turn } from './harness.ts'
import { EXTERNAL_TOOL_PRESENTERS } from '../src/present.ts'

/** The `data` of one session event, as the cases below read it. */
const dataOf = (event: SessionEvent): Record<string, unknown> => (event as { data: Record<string, unknown> }).data
const of = (agent: Agent, type: string): SessionEvent[] => agent.session.events.filter(event => event.type === type)
const noticeTexts = (agent: Agent): string[] => of(agent, 'user/message')
  .map(event => dataOf(event) as unknown as { source: { form?: string }; content: { text: string }[] })
  .filter(message => message.source.form === 'notice')
  .map(message => message.content.map(block => block.text).join(''))
const replyTexts = (agent: Agent): string[] => of(agent, 'assistant/message')
  .map(event => (dataOf(event) as { message: { content: { text?: string }[] } }).message.content.map(block => block.text ?? '').join(''))
const metas = (agent: Agent): unknown[] => of(agent, 'tool/result').map(event => dataOf(event).meta)

/** Wait until the agent's session holds `count` notices, or a report that never comes is given up on. */
async function notices(agent: Agent, count: number): Promise<string[]> {
  for (let index = 0; index < 200 && noticeTexts(agent).length < count; index++) {
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
  return noticeTexts(agent)
}

describe('what the agent reports of its work', () => {
  it('keeps the diff it sent with a tool result, where the presenter of its scope draws it as a diff card', async () => {
    const diff = { type: 'diff', path: 'a.ts', oldText: 'x', newText: 'y' }
    const h = await harness([{ updates: [
      { sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit a.ts', kind: 'edit', status: 'pending' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }, diff] },
      chunk('done'),
    ] }])
    try {
      const agent = await run(h, 'edit it')
      expect(metas(agent)).toEqual([{ acp: { title: 'Edit a.ts', kind: 'edit', diffs: [{ path: 'a.ts', oldText: 'x', newText: 'y' }] } }])
      // The words it sent are the result's text; the diff is not text.
      const results = of(agent, 'tool/result').map(event => (dataOf(event) as { message: { content: { content: { text?: string }[] }[] } }).message.content[0]?.content.map(block => block.text ?? '').join(''))
      expect(results).toEqual(['ok'])
      const presenter = h.ctx.tools.presenterFor('Edit', agent)
      expect(presenter).toBe(EXTERNAL_TOOL_PRESENTERS)
      expect(presenter?.presentResult?.({}, { content: [], isError: false, meta: metas(agent)[0] as JsonValue }))
        .toEqual({ card: 'diff', title: 'Edit a.ts', diffs: [{ path: 'a.ts', oldText: 'x', newText: 'y' }] })
    } finally {
      await h.ctx.fiber.dispose()
      dispose(h)
    }
  })

  it('brings a report the agent sends after its turn ended to the person, and lets its accounting go', async () => {
    const h = await harness([{ updates: [chunk('started a job')], late: [
      { sessionUpdate: 'tool_call_update', toolCallId: 'job', title: 'Nightly build', status: 'completed' },
      { sessionUpdate: 'notice', title: 'Sweep', description: 'done' },
      { sessionUpdate: 'usage_update', used: 5, size: 100 },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late prose' } },
    ] }])
    try {
      const agent = await run(h, 'go')
      expect(await notices(agent, 2)).toEqual([
        'The external agent reported after its turn ended: Nightly build (completed).',
        'Sweep: done',
      ])
      // Each late report is read in a turn of its own; none of them became a prompt or a reply.
      expect(of(agent, 'turn/end')).toHaveLength(3)
      expect(of(agent, 'assistant/message')).toHaveLength(1)
      expect(h.log().filter(entry => entry.method === 'session/prompt')).toHaveLength(1)
    } finally {
      await h.ctx.fiber.dispose()
      dispose(h)
    }
  })

  it('says once that the agent asked its model again, instead of showing its retry notices as the reply', async () => {
    const retry = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ Model produced invalid output.\n' } }
    const turns: Turn[] = [{ updates: [retry, retry, chunk('Here is the answer.')], late: [{ sessionUpdate: 'notice', title: 'Still here' }] }]
    const profiled = await harness(turns, {}, {}, { name: 'antigravity-acp' })
    try {
      const agent = await run(profiled, 'ask')
      expect(replyTexts(agent)).toEqual(['Here is the answer.'])
      expect(await notices(agent, 2)).toEqual([
        'The external agent asked its model again 2 times: the model produced invalid output.',
        'Still here',
      ])
    } finally {
      await profiled.ctx.fiber.dispose()
      dispose(profiled)
    }
    const plain = await harness([turns[0]!])
    try {
      const agent = await run(plain, 'ask')
      // An agent whose profile reads no retry notice: its two notices streamed straight into the reply, as it sent them.
      expect(replyTexts(agent)).toEqual(['\n⚠ Model produced invalid output.\n\n⚠ Model produced invalid output.\nHere is the answer.'])
      expect(noticeTexts(agent)).toEqual([])
    } finally {
      await plain.ctx.fiber.dispose()
      dispose(plain)
    }
  })
})

describe('the words a late report and a retry carry', () => {
  it('name the call by its title, else its name, else plainly; a notice without words keeps its title', async () => {
    const h = await harness([{ updates: [chunk('done')], late: [
      { sessionUpdate: 'tool_call_update', toolCallId: 'a', title: '  ', name: 'bash', status: 'failed' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed' },
      { sessionUpdate: 'notice', title: 'Heads up' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'in_progress' },
      { sessionUpdate: 'tool_call', toolCallId: 'd', title: 'Still starting' },
    ] }])
    try {
      const agent = await run(h, 'go')
      expect(await notices(agent, 3)).toEqual([
        'The external agent reported after its turn ended: bash (failed).',
        'The external agent reported after its turn ended: a tool call (completed).',
        'Heads up',
      ])
    } finally {
      await h.ctx.fiber.dispose()
      dispose(h)
    }
  })

  it('say a single retry once, and keep every file the call touched with its report', async () => {
    const retry = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ Model produced invalid output.\n' } }
    const h = await harness([{ updates: [
      retry,
      { sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read a.ts', kind: 'read' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'x' } }], locations: [{ path: 'a.ts', line: 1 }, { line: 2 }] },
      chunk('done'),
    ] }], {}, {}, { name: 'antigravity-acp' })
    try {
      const agent = await run(h, 'read')
      expect(metas(agent)).toEqual([{ acp: { title: 'Read a.ts', kind: 'read', locations: [{ path: 'a.ts', line: 1 }] } }])
      expect(noticeTexts(agent)).toEqual(['The external agent asked its model again once: the model produced invalid output.'])
    } finally {
      await h.ctx.fiber.dispose()
      dispose(h)
    }
  })
})

describe('what of a call’s report is worth keeping', () => {
  it('keeps only changes that name a file and a new text, a missing old text being a created file', async () => {
    const h = await harness([{ updates: [
      { sessionUpdate: 'tool_call', toolCallId: 'd1', title: 'Edit' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'd1', status: 'completed', content: [
        { type: 'diff', path: 'new.ts', newText: 'fresh' },
        { type: 'diff', newText: 'no file' },
        { type: 'diff', path: 'same.ts', oldText: 'x' },
        { type: 'content', content: { type: 'text', text: 'ok' } },
      ] },
      chunk('done'),
    ] }])
    try {
      const agent = await run(h, 'edit')
      expect(metas(agent)).toEqual([{ acp: { title: 'Edit', diffs: [{ path: 'new.ts', oldText: null, newText: 'fresh' }] } }])
    } finally {
      await h.ctx.fiber.dispose()
      dispose(h)
    }
  })

  it('keep only the files a location names, with their line when it is a number', async () => {
    const h = await harness([{ updates: [
      { sessionUpdate: 'tool_call', toolCallId: 'l1', title: 'Read' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'l1', status: 'completed', locations: ['a.ts', { line: 3 }, { path: 'a.ts', line: '3' }, { path: 'b.ts' }, { path: 'c.ts', line: 4 }] },
      chunk('done'),
    ] }])
    try {
      const agent = await run(h, 'read')
      expect(metas(agent)).toEqual([{ acp: { title: 'Read', locations: [{ path: 'a.ts' }, { path: 'b.ts' }, { path: 'c.ts', line: 4 }] } }])
    } finally {
      await h.ctx.fiber.dispose()
      dispose(h)
    }
  })
})
