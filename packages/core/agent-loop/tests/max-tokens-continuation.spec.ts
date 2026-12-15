import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, type LlmFailure } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, TurnEndReason } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'

import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MockAdapter, maxTokensResponse, textResponse, toolCallResponse } from './mock-adapter.ts'

const NOTICE_SOURCE = '@deepseek-ai/dsh-agent-loop'
const NOTICE_HEAD = 'System notice, not a user message: your previous reply was cut off at '
const NOTICE_TAIL = ', and what was kept is in this conversation as written. Continue that reply from where it stopped without repeating the kept part.'

async function harness(adapter: MockAdapter, config: { maxTokenContinuations?: number } = {}) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [], ...config })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

function send(agent: Agent, text: string) {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function turnReasons(ctx: Context): TurnEndReason[] {
  const reasons: TurnEndReason[] = []
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'turn/end') reasons.push(event.data.reason)
  })
  return reasons
}

function noticeTexts(agent: Agent): string[] {
  return agent.session.events
    .flatMap(event => event.type === 'user/message' ? event.data.content : [])
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .filter(text => text.startsWith(NOTICE_HEAD))
}

describe('output-cap continuation', () => {
  it('continues a cut-off reply with a system notice naming the output cap and the kept output tokens', async () => {
    const adapter = new MockAdapter([maxTokensResponse('first half'), textResponse('second half')])
    const ctx = await harness(adapter)
    const agent = ctx.agentLoop.create(SessionId('continue'), { provider: 'mock', model: 'mock', maxTokens: 256 })
    const reasons = turnReasons(ctx)

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(adapter.requests).toHaveLength(2)
    const notice = {
      id: expect.any(String) as unknown,
      role: 'user',
      content: [{
        type: 'text',
        text: `${NOTICE_HEAD}the output limit of 256 tokens per request; the provider reported 10 output tokens for it${NOTICE_TAIL}`,
      }],
      source: { kind: 'plugin', plugin: NOTICE_SOURCE, form: 'system-injection' },
    }
    expect(adapter.requests[1]?.messages.slice(1)).toEqual([
      {
        id: expect.any(String) as unknown,
        role: 'assistant',
        content: [{ type: 'text', text: 'first half' }],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      },
      notice,
    ])
    // The notice is a durable step input, not an in-memory request patch.
    expect(agent.session.events.find(event => event.type === 'agent/inbox/spliced' && event.data.target === 'next-step')?.data)
      .toMatchObject({ target: 'next-step', inserted: [notice] })
    expect(noticeTexts(agent)).toHaveLength(1)
    expect(reasons).toEqual([{ kind: 'completed' }])
  })

  it('names the provider-owned limit and the missing count when the route sent no cap and the provider reported no usage', async () => {
    const adapter = new MockAdapter([[{ type: 'finish', reason: { kind: 'max-tokens' } }], textResponse('done')])
    const ctx = await harness(adapter)
    const agent = ctx.agentLoop.create(SessionId('uncapped'), { provider: 'mock', model: 'mock' })
    const reasons = turnReasons(ctx)

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(adapter.requests).toHaveLength(2)
    // The content-less cut-off reply never enters derived history.
    expect(adapter.requests[1]?.messages.map(message => message.role)).toEqual(['user', 'user'])
    expect(noticeTexts(agent)).toEqual([
      `${NOTICE_HEAD}the provider's output limit (this route sets no output-token cap); the provider reported no token count for it${NOTICE_TAIL}`,
    ])
    expect(reasons).toEqual([{ kind: 'completed' }])
  })

  it('ends the turn at the output cap once the continuation budget is spent', async () => {
    // The shipped budget: four continuations, so the fifth cut-off step ends the turn.
    const budget = 4
    const responses = budget + 1
    const adapter = new MockAdapter(Array.from({ length: responses }, (_value, index) => maxTokensResponse(`part ${index}`)))
    const ctx = await harness(adapter)
    expect(ctx.agentLoop.config.maxTokenContinuations).toBe(budget)
    const agent = ctx.agentLoop.create(SessionId('budget'), { provider: 'mock', model: 'mock', maxTokens: 8 })
    const reasons = turnReasons(ctx)
    const asked: number[] = []
    ctx.on('agent/max-tokens', async ({ step }, next) => {
      asked.push(step)
      return next()
    })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    // Every continuation is spent before the last cut-off step ends the turn unasked.
    expect(asked).toEqual([1, 2, 3, 4])
    expect(adapter.requests).toHaveLength(responses)
    expect(noticeTexts(agent)).toHaveLength(budget)
    expect(reasons).toEqual([{ kind: 'max-tokens' }])
  })

  it('restarts the budget once a step between two cut-off replies ends normally', async () => {
    const adapter = new MockAdapter([
      maxTokensResponse('cut'),
      toolCallResponse('c1', 'echo', { text: 'x' }),
      maxTokensResponse('cut again'),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, { maxTokenContinuations: 1 })
    ctx.tools.register(defineContentToolFixture({
      name: 'echo',
      description: '',
      parameters: { text: { type: 'string' } },
      async execute(args) {
        return [{ type: 'text', text: String(args.text) }]
      },
    }))
    const agent = ctx.agentLoop.create(SessionId('reset'), { provider: 'mock', model: 'mock' })
    const reasons = turnReasons(ctx)

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(adapter.requests).toHaveLength(4)
    expect(noticeTexts(agent)).toHaveLength(2)
    expect(reasons).toEqual([{ kind: 'completed' }])
  })

  it('counts consecutive cut-off steps per turn', async () => {
    const adapter = new MockAdapter([
      maxTokensResponse('a'),
      maxTokensResponse('b'),
      maxTokensResponse('c'),
      textResponse('d'),
    ])
    const ctx = await harness(adapter, { maxTokenContinuations: 1 })
    const agent = ctx.agentLoop.create(SessionId('per-turn'), { provider: 'mock', model: 'mock' })
    const reasons = turnReasons(ctx)

    send(agent, 'first')
    await waitForIdle(ctx, agent)
    send(agent, 'second')
    await waitForIdle(ctx, agent)

    expect(adapter.requests).toHaveLength(4)
    // Turn 1 spends its single continuation and stops cut off; turn 2 starts a fresh count.
    expect(noticeTexts(agent)).toHaveLength(2)
    expect(reasons).toEqual([{ kind: 'max-tokens' }, { kind: 'completed' }])
  })

  it('ends the turn at the output cap without asking when continuations are disabled', async () => {
    const adapter = new MockAdapter([maxTokensResponse('cut')])
    const ctx = await harness(adapter, { maxTokenContinuations: 0 })
    const agent = ctx.agentLoop.create(SessionId('disabled'), { provider: 'mock', model: 'mock' })
    const reasons = turnReasons(ctx)
    const asked: number[] = []
    ctx.on('agent/max-tokens', async ({ step }, next) => {
      asked.push(step)
      return next()
    })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(asked).toEqual([])
    expect(adapter.requests).toHaveLength(1)
    expect(noticeTexts(agent)).toEqual([])
    expect(reasons).toEqual([{ kind: 'max-tokens' }])
  })

  it('lets a listener continue the reply without the notice', async () => {
    const adapter = new MockAdapter([maxTokensResponse('first half'), textResponse('second half')])
    const ctx = await harness(adapter)
    const agent = ctx.agentLoop.create(SessionId('takeover'), { provider: 'mock', model: 'mock', maxTokens: 64 })
    const reasons = turnReasons(ctx)
    const seen: unknown[] = []
    ctx.on('agent/max-tokens', async (payload) => {
      const { agent: subject, signal, ...facts } = payload
      seen.push({ ...facts, id: subject.id, live: signal instanceof AbortSignal })
      return { kind: 'continue' as const }
    })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(seen).toEqual([{
      turn: 1,
      step: 1,
      provider: 'mock',
      model: 'mock',
      maxTokens: 64,
      outputTokens: 10,
      id: agent.id,
      live: true,
    }])
    expect(adapter.requests[1]?.messages.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(noticeTexts(agent)).toEqual([])
    expect(reasons).toEqual([{ kind: 'completed' }])
  })

  it('ends the turn with the failure a listener returns', async () => {
    const adapter = new MockAdapter([maxTokensResponse('first half'), textResponse('never requested')])
    const ctx = await harness(adapter)
    const agent = ctx.agentLoop.create(SessionId('refused'), { provider: 'mock', model: 'mock' })
    const reasons = turnReasons(ctx)
    const failure: LlmFailure = { message: 'the conversation no longer fits', code: 'CONTEXT_WINDOW_EXCEEDED' }
    ctx.on('agent/max-tokens', async () => ({ kind: 'fail' as const, failure }))

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(adapter.requests).toHaveLength(1)
    expect(noticeTexts(agent)).toEqual([])
    expect(reasons).toEqual([{ kind: 'error', error: failure }])
  })

  it('keeps the notice when a listener delegates', async () => {
    const adapter = new MockAdapter([maxTokensResponse('first half'), textResponse('second half')])
    const ctx = await harness(adapter)
    const agent = ctx.agentLoop.create(SessionId('delegate'), { provider: 'mock', model: 'mock' })
    const delegated: string[] = []
    ctx.on('agent/max-tokens', async (_payload, next) => {
      const action = await next()
      delegated.push(action.kind)
      return action
    })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(delegated).toEqual(['inject'])
    expect(noticeTexts(agent)).toHaveLength(1)
  })

  it('rejects an invalid maxTokenContinuations config', () => {
    expect(() => new AgentLoop(new Context(), { agents: [], maxTokenContinuations: -1 }))
      .toThrow('maxTokenContinuations must be a non-negative integer')
    expect(() => new AgentLoop(new Context(), { agents: [], maxTokenContinuations: 1.5 }))
      .toThrow('maxTokenContinuations must be a non-negative integer')
  })
})
