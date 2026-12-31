import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  compactCheckpointSource,
  CompactionEngine,
  CompactionId,
  type CompactionAgentContext,
  type CompactionResult,
  type CompactionTrigger,
  type ManualCompactAgentContext,
} from '@deepseek-ai/dsh-compaction'
import {
  CallId,
  createAssistantMessage,
  createMessage,
  createToolResultMessage,
  createUserMessage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import * as toolCompaction from '@deepseek-ai/dsh-tool-compaction'

const RESULT: CompactionResult = {
  compactionId: CompactionId('tool-compaction-test'),
  startSeq: 1,
  summarySeq: 2,
  endSeq: 3,
  summary: [{ type: 'text', text: 'private summary body' }],
  shadowedRange: { start: 3, end: 9 },
  shadowedSeqs: [3, 5, 7, 9],
  shadowedTokenCount: 321,
}

class RecordingCompactionEngine extends CompactionEngine {
  readonly compactIfNeeded = vi.fn((
    _agent: CompactionAgentContext,
    _trigger: CompactionTrigger,
    _signal: AbortSignal,
  ): Promise<CompactionResult | null> => Promise.resolve(RESULT))

  protected override performCompactNow(
    _agent: ManualCompactAgentContext,
    _signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    throw new Error('unexpected compactNow call')
  }

  readonly compactRegionMock = vi.fn(
    (_start: number, _end: number, _agent: CompactionAgentContext, _signal?: AbortSignal): Promise<CompactionResult> =>
      Promise.resolve(RESULT),
  )

  override compactRegion(start: number, end: number, agent: CompactionAgentContext, signal?: AbortSignal): Promise<CompactionResult> {
    return this.compactRegionMock(start, end, agent, signal)
  }
}

let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
})

async function setup(): Promise<{ ctx: Context; compact: RecordingCompactionEngine; agent: Agent }> {
  ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(RecordingCompactionEngine)
  const compact = ctx.compaction as RecordingCompactionEngine
  await ctx.plugin(toolCompaction)
  const session = Session.create(SessionId('tool-compaction'))
  const agent = { session, options: {} } as Agent
  return { ctx, compact, agent }
}

describe('context_compact', () => {
  it('is independently discoverable and exclusive', async () => {
    const test = await setup()

    expect(test.ctx.tools.schemas({ session: test.agent.session })).toContainEqual({
      name: 'context_compact',
      description: 'Compact older conversation history while retaining recent context, replacing the compacted messages with a summary. Use after detailed prior context is no longer needed. Without from and to, policy keeps a recent tail and compacts everything before it; pass outline: true first to choose a span yourself. From inside a program the request is accepted now and runs before the next model request; its report arrives then.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Briefly explain why older context can be condensed now. Required unless outline is true.',
          },
          from: {
            type: 'number',
            description: 'First position to compact, as an outline lists them: 1-based from the oldest retained message. Provide from and to together; omit both to let policy choose the span.',
          },
          to: {
            type: 'number',
            description: 'Last position to compact, inclusive. The span must end before the current turn; boundaries snap to keep tool calls paired.',
          },
          outline: {
            type: 'boolean',
            description: 'Set to list the compactable positions by their opening messages instead of compacting. Read it before choosing from and to; positions shift after every compaction.',
          },
        },
      },
    })
    expect(test.ctx.tools.executionMode({
      signal: new AbortController().signal,
      callId: CallId('mode'),
      name: 'context_compact',
      arguments: { reason: 'phase complete' },
      agent: test.agent,
    })).toEqual({ kind: 'exclusive' })
  })

  it('forwards the exact agent and signal through the agent-request trigger', async () => {
    const test = await setup()
    const signal = new AbortController().signal
    const result = await test.ctx.tools.execute({
      signal,
      callId: CallId('compact'),
      name: 'context_compact',
      arguments: { reason: 'dependency investigation is complete' },
      agent: test.agent,
    })

    expect(test.compact.compactIfNeeded).toHaveBeenCalledWith(test.agent, 'agent-request', signal)
    expect(result).toMatchObject({
      isError: false,
      value: 'Compacted 4 older history items (~321 tokens) while retaining recent context.',
      content: [{
        type: 'text',
        text: 'Compacted 4 older history items (~321 tokens) while retaining recent context.',
      }],
    })
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).not.toContain('private summary body')
  })

  it('reports a no-op without inventing a summary result', async () => {
    const test = await setup()
    test.compact.compactIfNeeded.mockResolvedValueOnce(null)

    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('noop'),
      name: 'context_compact',
      arguments: { reason: 'checkpoint before implementation' },
      agent: test.agent,
    })

    expect(result).toMatchObject({
      isError: false,
      value: 'No compactable older history is available yet.',
    })
  })

  it.each([
    ['missing reason', {}, 'agent', 'reason must not be empty'],
    ['missing agent', { reason: 'phase complete' }, undefined, 'requires an active agent session'],
    ['empty reason', { reason: '   ' }, 'agent', 'reason must not be empty'],
    ['nested dispatch', { reason: 'phase complete' }, 'nested', 'cannot run inside another tool'],
  ] as const)('rejects %s before invoking the backend', async (_label, args, mode, message) => {
    const test = await setup()
    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId(`rejected-${_label}`),
      name: 'context_compact',
      arguments: args,
      ...mode === undefined ? {} : { agent: test.agent },
      ...mode === 'nested' ? { parent: Symbol('parent') as never } : {},
    })

    expect(result.isError).toBe(true)
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).toContain(message)
    expect(test.compact.compactIfNeeded).not.toHaveBeenCalled()
  })

  it('compacts a model-named span through the explicit compactRegion path', async () => {
    const test = await setup()
    // Five closed-turn nodes (seqs 3,5,7,9,11) plus an open turn's node.
    for (let turn = 1; turn <= 3; turn += 1) {
      test.agent.session.append('turn/start', { turn })
      test.agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `closed user ${turn}` }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      test.agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    test.agent.session.append('turn/start', { turn: 4 })
    test.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'open turn' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const before = test.agent.session.surface.nodes.length

    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('span'),
      name: 'context_compact',
      arguments: { reason: 'early scratch work', from: 2, to: 3 },
      agent: test.agent,
    })

    expect(result.isError).toBe(false)
    const nodes = test.agent.session.surface.nodes
    // Positions 2..3 of the closed history map to the middle closed nodes.
    expect(test.compact.compactRegionMock).toHaveBeenCalledWith(nodes[1], nodes[2], test.agent, expect.anything())
    expect(test.compact.compactIfNeeded).not.toHaveBeenCalled()
    expect(test.agent.session.surface.nodes.length).toBe(before)
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).toContain('Compacted positions 2–3 (4 history items, ~321 tokens)')
    expect(text).toContain('retained context is ~')
    expect(text).toContain('Positions shift after a compaction; read a new outline before the next explicit span.')
  })

  it('caps a span at the closed-turn boundary and reports the usable range', async () => {
    const test = await setup()
    test.agent.session.append('turn/start', { turn: 1 })
    test.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'closed user' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    test.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    test.agent.session.append('turn/start', { turn: 2 })
    test.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'open turn' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('cap'),
      name: 'context_compact',
      arguments: { reason: 'too greedy', from: 1, to: 99 },
      agent: test.agent,
    })

    expect(result.isError).toBe(false)
    const nodes = test.agent.session.surface.nodes
    expect(test.compact.compactRegionMock).toHaveBeenCalledWith(nodes[0], nodes[0], test.agent, expect.anything())
  })

  it('rejects a span with no closed-turn history', async () => {
    const test = await setup()
    test.agent.session.append('turn/start', { turn: 1 })
    test.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'only an open turn' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('no-closed'),
      name: 'context_compact',
      arguments: { reason: 'too early', from: 1, to: 1 },
      agent: test.agent,
    })

    expect(result.isError).toBe(false)
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).toContain('No closed-turn history')
    expect(test.compact.compactRegionMock).not.toHaveBeenCalled()
  })

  it('rejects from without to', async () => {
    const test = await setup()
    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('half-span'),
      name: 'context_compact',
      arguments: { reason: 'half a span', from: 2 },
      agent: test.agent,
    })
    expect(result.isError).toBe(true)
    expect(test.compact.compactRegionMock).not.toHaveBeenCalled()
  })

  it('rejects non-positive, reversed, and out-of-range positions', async () => {
    const test = await setup()
    test.agent.session.append('turn/start', { turn: 1 })
    test.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'closed' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    test.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    for (const [args, fragment] of [
      [{ reason: 'bad', from: 0, to: 1 }, 'positive whole positions'],
      [{ reason: 'bad', from: 2, to: 1 }, 'must not exceed'],
      [{ reason: 'bad', from: 5, to: 9 }, 'stay within the 1 closed-turn'],
    ] as const) {
      const result = await test.ctx.tools.execute({
        signal: new AbortController().signal,
        callId: CallId(`bad-${fragment}`),
        name: 'context_compact',
        arguments: args,
        agent: test.agent,
      })
      expect(result.isError).toBe(false)
      const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
      expect(text).toContain(fragment)
    }
    expect(test.compact.compactRegionMock).not.toHaveBeenCalled()
  })

  it('advances the span start past a result whose call stays kept', async () => {
    const test = await setup()
    const session = test.agent.session
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: CallId('head-call'), name: 'read', arguments: '{}' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: CallId('head-call'),
        content: [{ type: 'text', text: 'result' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'after' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Position 2 is the call's result; shadowing it alone orphans the call.
    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('head-snap'),
      name: 'context_compact',
      arguments: { reason: 'skip the pair', from: 2, to: 3 },
      agent: test.agent,
    })

    expect(result.isError).toBe(false)
    const nodes = session.surface.nodes
    expect(test.compact.compactRegionMock).toHaveBeenCalledWith(nodes[2], nodes[2], test.agent, expect.anything())
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).toContain('snapped position(s)')
  })

  it('collapses a span that is only an unanswered call', async () => {
    const test = await setup()
    const session = test.agent.session
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: CallId('lone-call'), name: 'read', arguments: '{}' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: CallId('lone-call'),
        content: [{ type: 'text', text: 'result' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('collapse'),
      name: 'context_compact',
      arguments: { reason: 'just the call', from: 1, to: 1 },
      agent: test.agent,
    })

    expect(result.isError).toBe(false)
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).toContain('collapses after keeping tool calls paired')
    expect(test.compact.compactRegionMock).not.toHaveBeenCalled()
  })

  it('snaps a span that would split a tool call from its result', async () => {
    const test = await setup()
    const session = test.agent.session
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'run the tool' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: CallId('call-1'), name: 'read', arguments: '{}' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: CallId('call-1'),
        content: [{ type: 'text', text: 'tool output' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'follow-up' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })

    // Positions 1..2 would shadow the call (position 2) while keeping its
    // result; the tail cut cannot orphan it.
    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('snap'),
      name: 'context_compact',
      arguments: { reason: 'scratch', from: 1, to: 2 },
      agent: test.agent,
    })

    expect(result.isError).toBe(false)
    const nodes = session.surface.nodes
    // The tail cut must stay pairing-balanced: the span shrinks to position 1.
    expect(test.compact.compactRegionMock).toHaveBeenCalledWith(nodes[0], nodes[0], test.agent, expect.anything())
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).toContain('snapped')
  })

  it('lists the compactable positions by their opening messages instead of compacting', async () => {
    const test = await setup()
    const session = test.agent.session
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    // The first closed node opens a run: its text is quoted, its reasoning
    // and tool call are not.
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [
          { type: 'reasoning', text: 'private planning' },
          { type: 'text', text: 'assistant   reply' },
          { type: 'tool-call', id: CallId('outline-call'), name: 'read', arguments: '{}' },
        ],
        source: { provider: 'p', model: 'm' },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: CallId('outline-call'),
        content: [{ type: 'text', text: 'tool output' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    // An injected notice is a user-role message the model also sees as one.
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'injected   notice' }],
      source: { kind: 'plugin', plugin: 'goal' } as never,
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'second request' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 3 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'open turn' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('outline'),
      name: 'context_compact',
      arguments: { outline: true },
      agent: test.agent,
    })

    // The tool result joins the run the assistant message opened; the
    // injected notice opens its own; the open turn is excluded.
    expect(result.isError).toBe(false)
    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toBe([
      'Compactable positions 1–4 in closed turns; the open turn is excluded. Pass a span as from and to.',
      '1–2  assistant: "assistant reply"',
      '  3  system message: "injected notice"',
      '  4  user: "second request"',
      'Positions stay valid until the next compaction or context reset.',
    ].join('\n'))
    expect(test.compact.compactIfNeeded).not.toHaveBeenCalled()
    expect(test.compact.compactRegionMock).not.toHaveBeenCalled()
  })

  it('quotes a long opening message to its first eighty characters', async () => {
    const test = await setup()
    const session = test.agent.session
    const long = 'Fix the login page and then check the redirect loop carefully before touching the settings screen'
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: long }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('long-outline'),
      name: 'context_compact',
      arguments: { outline: true },
      agent: test.agent,
    })

    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toContain(
      `  1  user: "${Array.from(long).slice(0, 80).join('')}…"`,
    )
  })

  it('reads an assistant message that carries no content as an empty opening', async () => {
    const test = await setup()
    const session = test.agent.session
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    // An empty assistant message exists only to host a step's usage.
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [], source: { provider: 'p', model: 'm' } }),
    }, { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'the reply' }],
        source: { provider: 'p', model: 'm' },
      }),
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('empty-outline'),
      name: 'context_compact',
      arguments: { outline: true },
      agent: test.agent,
    })

    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toContain('1–2  assistant: "(no text)"')
  })

  it('names a compaction checkpoint as its own position', async () => {
    const test = await setup()
    const session = test.agent.session
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'first request' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const replaced = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'second request' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    session.append('compaction/start', { compactionId: CompactionId('outline'), turn: 2 })
    const summary = session.append('compaction/summary', {
      compactionId: CompactionId('outline'),
      summary: [{ type: 'text', text: 'second request summary' }],
      shadowedRange: { start: replaced.seq, end: replaced.seq },
      shadowedSeqs: [replaced.seq],
      shadowedTokenCount: 4,
      provider: 'p',
      model: 'm',
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'second request summary' }],
      source: compactCheckpointSource(CompactionId('outline')),
    }), {
      surfaceOp: { op: 'replace', start: replaced.seq, end: replaced.seq },
      sourceEventSeqs: [replaced.seq, summary.seq],
    })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    const result = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('checkpoint-outline'),
      name: 'context_compact',
      arguments: { outline: true },
      agent: test.agent,
    })

    expect(result.isError).toBe(false)
    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toBe([
      'Compactable positions 1–2 in closed turns; the open turn is excluded. Pass a span as from and to.',
      '  1  user: "first request"',
      '  2  compaction checkpoint: "second request summary"',
      'Positions stay valid until the next compaction or context reset.',
    ].join('\n'))
  })

  it('reports an outline without closed-turn history and refuses an outline that names a span', async () => {
    const test = await setup()
    test.agent.session.append('turn/start', { turn: 1 })
    test.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'only an open turn' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const empty = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('empty-outline'),
      name: 'context_compact',
      arguments: { outline: true },
      agent: test.agent,
    })
    expect(empty.isError).toBe(false)
    expect(empty.content[0]?.type === 'text' ? empty.content[0].text : '')
      .toBe('No closed-turn history is available to compact yet.')

    const both = await test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('outline-with-span'),
      name: 'context_compact',
      arguments: { outline: true, from: 1 },
      agent: test.agent,
    })
    expect(both.isError).toBe(true)
    expect(both.content[0]?.type === 'text' ? both.content[0].text : '')
      .toContain('outline lists positions and takes no from or to')
    expect(test.compact.compactIfNeeded).not.toHaveBeenCalled()
    expect(test.compact.compactRegionMock).not.toHaveBeenCalled()
  })
})

describe('context_compact on a windowed session', () => {
  /** Three closed turns of one user message, as a full log and as the empty window at its last turn end. */
  function logs(): { source: Session; windowed: Session; reads: number[] } {
    const source = Session.create(SessionId('windowed-source'))
    for (let turn = 1; turn <= 3; turn += 1) {
      source.append('turn/start', { turn })
      source.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `closed user ${turn}` }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      source.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const events = [...source.events]
    const boundary = source.seq
    const state = source.boundaryStateAt(boundary)
    if (state === undefined) throw new Error(`no turn boundary at seq ${boundary}`)
    const id = SessionId('windowed')
    const reads: number[] = []
    const windowed = Session.fromRestore(id, [] as SessionEvent[], structuredClone({ ...source.header, id }), {
      firstSeq: boundary,
      eventAt: (seq) => {
        reads.push(seq)
        return events[seq]
      },
    }, { nodes: [...source.surface.nodes], replaceGeneration: source.surface.replaceGeneration }, undefined, state)
    for (const session of [source, windowed]) {
      session.append('turn/start', { turn: 4 })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'open turn' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
    return { source, windowed, reads }
  }

  it('outlines and resolves the stored closed turns exactly as a full log does, reading only the turn end and the surface nodes', async () => {
    const test = await setup()
    const { source, windowed, reads } = logs()
    const outline = (session: Session) => test.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('windowed-outline'),
      name: 'context_compact',
      arguments: { outline: true },
      agent: { session, options: {} } as Agent,
    })

    const expected = await outline(source)
    const actual = await outline(windowed)
    expect(actual.content).toEqual(expected.content)
    expect(actual.content[0]?.type === 'text' ? actual.content[0].text : '').toContain('2  user: "closed user 2"')
    expect(toolCompaction.resolveSpan(windowed, 1, 99)).toEqual(toolCompaction.resolveSpan(source, 1, 99))
    expect(toolCompaction.resolveSpan(windowed, 1, 99)).toMatchObject({ start: 1, end: 7, startPosition: 1, endPosition: 3, snapped: 0 })
    // The closed-turn boundary and the three stored surface nodes are the only facts that live before the window.
    expect([...new Set(reads)].sort((a, b) => a - b)).toEqual([1, 4, 7, 8])
  })
})

describe('context_compact from inside a program', () => {
  async function planned() {
    const test = await setup()
    const inject = vi.fn<(message: UserMessage) => void>()
    const agent = { ...test.agent, id: SessionId('tool-compaction'), inject } as unknown as Agent
    await test.ctx.plugin(Object.assign((inner: Context) => {
      const scope = createScope(inner, agent)
      scope.ctx.tools.presentPlans([{ id: 'chat', native: ['composite', 'context_compact'], requiresRuntime: false }])
    }, { inject: ['tools'] }))
    test.ctx.tools.initializeToolPlan(agent)
    const inner: { text: string }[] = []
    test.ctx.tools.register(defineTool({
      name: 'composite',
      description: 'Runs context_compact as a sub-call.',
      parameters: { reason: { type: 'string' }, from: { type: 'number' }, to: { type: 'number' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args: { reason?: string; from?: number; to?: number }, exec) {
        const result = await test.ctx.tools.execute({
          signal: exec.signal, callId: CallId('nested'), name: 'context_compact',
          arguments: { reason: args.reason ?? 'phase complete', ...args.from === undefined ? {} : { from: args.from }, ...args.to === undefined ? {} : { to: args.to } },
          agent, parent: exec.token,
        })
        const first = result.content[0]
        const value = result.value
        inner.push({ text: result.isError ? `error: ${first?.type === 'text' ? first.text : ''}` : typeof value === 'string' ? value : JSON.stringify(value) })
        return 'done'
      },
    }))
    const boundary = () => test.ctx.waterfall(
      'agent/request',
      { agent, turn: 1, step: 1, signal: new AbortController().signal },
      () => Promise.resolve({ provider: 'p', model: 'm' } as never),
    )
    return { ...test, agent, inner, boundary, inject }
  }

  it('refuses inside a program outside a tool plan, and on one queues each request for the next request boundary', async () => {
    const legacy = await setup()
    const refused = await legacy.ctx.tools.execute({
      signal: new AbortController().signal, callId: CallId('legacy'), name: 'context_compact', arguments: { reason: 'x' }, agent: legacy.agent,
      parent: Symbol('outer') as ToolExecutionToken,
    })
    const refusal = refused.content[0]
    expect(refusal?.type).toBe('text')
    expect((refusal?.type === 'text' ? refusal.text : '').includes('cannot run inside another tool')).toBe(true)
    expect(legacy.compact.compactIfNeeded).not.toHaveBeenCalled()
    const { ctx, agent, inner, boundary, compact, inject } = await planned()
    for (const callId of ['a', 'b']) {
      await ctx.tools.execute({ signal: new AbortController().signal, callId: CallId(callId), name: 'composite', arguments: {}, agent })
    }
    expect(inner.map(entry => entry.text)).toEqual([
      'Compaction requested. It runs before the next model request; the report arrives with that request.',
      'Compaction requested. It runs before the next model request; the report arrives with that request.',
    ])
    expect(compact.compactIfNeeded).not.toHaveBeenCalled()
    await boundary()
    expect(compact.compactIfNeeded).toHaveBeenCalledTimes(2)
    expect(inject).toHaveBeenCalledTimes(2)
    const notice = inject.mock.calls[0]?.[0]
    expect(notice?.source).toEqual({ kind: 'plugin', plugin: 'tool-compaction' })
    expect(notice?.content[0]).toMatchObject({ type: 'text', text: '<system-reminder>\ncontext_compact: Compacted 4 older history items (~321 tokens) while retaining recent context.\n</system-reminder>' })
    await boundary()
    expect(compact.compactIfNeeded).toHaveBeenCalledTimes(2)
  })

  it('runs a queued span through compactRegion and reports a failed request to the model', async () => {
    const { ctx, agent, boundary, compact, inject, inner } = await planned()
    for (let turn = 1; turn <= 3; turn += 1) {
      agent.session.append('turn/start', { turn })
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `closed user ${turn}` }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    agent.session.append('turn/start', { turn: 4 })
    await ctx.tools.execute({
      signal: new AbortController().signal, callId: CallId('span'), name: 'composite', arguments: { reason: 'early scratch work', from: 2, to: 3 }, agent,
    })
    compact.compactIfNeeded.mockRejectedValueOnce(new Error('engine offline'))
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- a non-Error failure is the subject
    compact.compactIfNeeded.mockRejectedValueOnce('plain text')
    await ctx.tools.execute({ signal: new AbortController().signal, callId: CallId('whole'), name: 'composite', arguments: {}, agent })
    await ctx.tools.execute({ signal: new AbortController().signal, callId: CallId('whole-2'), name: 'composite', arguments: {}, agent })
    expect(inner).toHaveLength(3)
    expect(compact.compactRegionMock).not.toHaveBeenCalled()
    await boundary()
    expect(compact.compactRegionMock).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), agent, expect.anything())
    const reports = inject.mock.calls.map((call) => {
      const block = call[0]?.content[0]
      return block?.type === 'text' ? block.text : ''
    })
    expect(reports).toHaveLength(3)
    expect(reports[0]).toContain('Compacted positions 2–3 (4 history items, ~321 tokens)')
    expect(reports[1]).toContain('Compaction request failed: engine offline')
    // A rejection that is not an Error is reported by its text form.
    expect(reports[2]).toContain('Compaction request failed: plain text')
    await boundary()
    expect(inject).toHaveBeenCalledTimes(3)
  })

  it('propagates an abort that lands while a queued request runs', async () => {
    const { ctx, agent, compact, inject } = await planned()
    const controller = new AbortController()
    compact.compactIfNeeded.mockImplementationOnce(() => {
      controller.abort(new Error('user stopped'))
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- a non-Error failure is the subject
      return Promise.reject('aborted')
    })
    await ctx.tools.execute({ signal: new AbortController().signal, callId: CallId('composite'), name: 'composite', arguments: {}, agent })
    await expect(ctx.waterfall(
      'agent/request', { agent, turn: 1, step: 1, signal: controller.signal }, () => Promise.resolve({ provider: 'p', model: 'm' } as never),
    )).rejects.toThrow('aborted')
    expect(inject).not.toHaveBeenCalled()
  })
})
