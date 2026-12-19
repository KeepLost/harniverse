/**
 * Reasoning-chain drops through the model loop: the durable
 * `llm/reasoning-drop` record, and the model-facing note the next request
 * derives from a provider drop without logging it as a message.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmReasoningDrop, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'

import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

const PROVIDER_DROP: LlmReasoningDrop = {
  origin: 'provider',
  count: 2,
  reasons: ['model_mismatch', 'turn_boundary'],
  api: 'mock-responses',
}

/** The model-facing note, pinned verbatim: one message, last in the next request. */
const PROVIDER_DROP_NOTE = [
  '<system-reminder>',
  'The model provider has removed 2 earlier reasoning chains from this conversation'
  + ' (reasons: model_mismatch, turn_boundary). Only the reasoning text above survives; treat it as an incomplete'
  + ' record and do not assume the reasoning behind earlier decisions is fully preserved.',
  '</system-reminder>',
].join('\n')

/** Where a finished call records its wire attempt relative to its drop reports. */
type WireRecord = 'after the drops' | 'before the drops' | 'never, dying instead'

/**
 * A provider that reports reasoning drops the way the pi-ai adapter does.
 * `drops` holds the drops of each model call in call order; a call without an
 * entry reports none.
 */
class ReportingAdapter extends MockAdapter {
  drops: (readonly LlmReasoningDrop[])[] = []

  constructor(
    script: ConstructorParameters<typeof MockAdapter>[0],
    private readonly wire: WireRecord = 'after the drops',
  ) {
    super(script)
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    for await (const chunk of super.stream(options)) {
      if (chunk.type === 'finish') {
        const drops = this.drops.shift() ?? []
        const report = (): void => { for (const drop of drops) options.onReasoningDrop?.(drop) }
        if (this.wire === 'never, dying instead') {
          report()
          throw new Error('the process died before the wire attempt was recorded')
        }
        if (this.wire === 'before the drops') options.onWireAttempt?.(wireAttempt(options))
        report()
        if (this.wire === 'after the drops') options.onWireAttempt?.(wireAttempt(options))
      }
      yield chunk
    }
  }
}

function wireAttempt(options: GenerateOptions): Parameters<NonNullable<GenerateOptions['onWireAttempt']>>[0] {
  return {
    exchangeId: options.wireExchangeId ?? 'missing-exchange',
    attempt: 1,
    api: 'mock',
    provider: options.provider,
    model: options.model,
    url: 'mock://model',
    method: 'POST',
    request: { bytes: 0, fingerprint: 'test' },
    outcome: 'success',
    durationMs: 0,
  }
}

async function harness(adapter: MockAdapter): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: 'stable base' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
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

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

async function converse(ctx: Context, agent: Agent, ...turns: string[]): Promise<void> {
  for (const turn of turns) {
    send(agent, turn)
    await waitForIdle(ctx, agent)
  }
}

/** How many messages of one request carry the provider-drop note. */
function noteCount(request: GenerateOptions): number {
  return request.messages.filter(message => JSON.stringify(message.content).includes('The model provider has removed')).length
}

function dropEvents(agent: Agent): SessionEvent<'llm/reasoning-drop'>[] {
  return agent.session.events.filter((event): event is SessionEvent<'llm/reasoning-drop'> =>
    event.type === 'llm/reasoning-drop')
}

describe('llm/reasoning-drop session record', () => {
  it('logs one record per report with the open turn and step, the request route, and the drop facts', async () => {
    const adapter = new ReportingAdapter([textResponse('first'), textResponse('second')])
    adapter.drops = [[PROVIDER_DROP], [{ origin: 'route', count: 1 }]]
    const ctx = await harness(adapter)
    const agent = ctx.agentLoop.create(SessionId('drop-record'), { provider: 'mock', model: 'mock' })

    await converse(ctx, agent, 'first', 'second')

    const events = dropEvents(agent)
    expect(events.map(event => event.data)).toEqual([
      { ...PROVIDER_DROP, turn: 1, step: 1, provider: 'mock', model: 'mock' },
      { origin: 'route', count: 1, turn: 2, step: 1, provider: 'mock', model: 'mock' },
    ])
    // Log-only: the surface never carries the record, so it cannot become history.
    expect(agent.session.surface.nodes).not.toContain(events[0]?.seq)
  })

  it('logs nothing when the adapter reports no drop', async () => {
    const adapter = new ReportingAdapter([textResponse('plain')])
    const ctx = await harness(adapter)
    const agent = ctx.agentLoop.create(SessionId('drop-none'), { provider: 'mock', model: 'mock' })

    await converse(ctx, agent, 'plain')

    expect(dropEvents(agent)).toEqual([])
  })
})

describe('the provider-drop note in the next request', () => {
  it.each(['after the drops', 'before the drops'] as const)(
    'rides exactly the next request as its last message, whichever is logged first (wire attempt %s)',
    async (wire) => {
      const adapter = new ReportingAdapter([
        toolCallResponse('c1', 'echo', { text: 'one' }, 'calling'),
        textResponse('done'),
        textResponse('later'),
      ], wire)
      adapter.drops = [[PROVIDER_DROP]]
      const ctx = await harness(adapter)
      ctx.tools.register(defineContentToolFixture({
        name: 'echo',
        description: 'echo back',
        parameters: { text: { type: 'string' } },
        async execute(args) {
          return [{ type: 'text', text: `echo: ${String(args.text)}` }]
        },
      }))
      const agent = ctx.agentLoop.create(SessionId(`drop-note-${wire}`), { provider: 'mock', model: 'mock' })

      await converse(ctx, agent, 'go', 'again')

      expect(adapter.requests).toHaveLength(3)
      expect(structuredClone(adapter.requests[1]!.messages.at(-1))).toEqual({
        id: expect.stringMatching(/^reasoning-drop-note-\d+$/u) as string,
        role: 'user',
        source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-agent-loop', form: 'system-injection' },
        content: [{ type: 'text', text: PROVIDER_DROP_NOTE }],
      })
      expect(adapter.requests.map(noteCount)).toEqual([0, 1, 0])
      // The note is derived from the log, never logged as a message.
      expect(JSON.stringify(agent.session.deriveMessages())).not.toContain('The model provider has removed')
    },
  )

  it('is told again for every removal a later response reports', async () => {
    const adapter = new ReportingAdapter([textResponse('one'), textResponse('two'), textResponse('three'), textResponse('four')])
    adapter.drops = [[PROVIDER_DROP], [], [{ origin: 'provider', count: 1, reasons: ['turn_boundary'], api: 'mock-responses' }], []]
    const ctx = await harness(adapter)
    const agent = ctx.agentLoop.create(SessionId('drop-repeat'), { provider: 'mock', model: 'mock' })

    await converse(ctx, agent, 'one', 'two', 'three', 'four')

    expect(adapter.requests.map(noteCount)).toEqual([0, 1, 0, 1])
    expect(JSON.stringify(adapter.requests[3]!.messages.at(-1)?.content)).toContain('has removed 1 earlier reasoning chain')
  })

  it('never follows a route drop, which the request itself already explains to the model', async () => {
    const adapter = new ReportingAdapter([textResponse('one'), textResponse('two')])
    adapter.drops = [[{ origin: 'route', count: 2, api: 'mock-responses' }]]
    const ctx = await harness(adapter)
    const agent = ctx.agentLoop.create(SessionId('drop-route'), { provider: 'mock', model: 'mock' })

    await converse(ctx, agent, 'one', 'two')

    expect(dropEvents(agent).map(event => event.data.origin)).toEqual(['route'])
    expect(adapter.requests.map(noteCount)).toEqual([0, 0])
  })

  it('reaches a resumed session whose last recorded fact is the drop', async () => {
    // Lifecycle 1: the drop is the last fact the request records; the process
    // dies before the wire attempt or the assistant message can be written.
    const dying = new ReportingAdapter([textResponse('lost')], 'never, dying instead')
    dying.drops = [[PROVIDER_DROP]]
    const first = await harness(dying)
    const agent = first.agentLoop.create(SessionId('drop-resume'), { provider: 'mock', model: 'mock' })
    await converse(first, agent, 'go')
    // The runtime's terminal error chunk and the turn's end follow; no wire
    // attempt and no assistant message does.
    const afterDrop = agent.session.events.slice(agent.session.events.findLastIndex(event => event.type === 'llm/reasoning-drop'))
    expect(afterDrop.map(event => event.type)).toEqual(['llm/reasoning-drop', 'assistant/chunk', 'step/end', 'turn/end'])

    // Lifecycle 2: a fresh loop instance over the same log.
    const resumed = new ReportingAdapter([textResponse('back')])
    const second = await harness(resumed)
    const handle = await second.agents.create({
      sessionId: SessionId('drop-resume-2'),
      seed: structuredClone(agent.session.events),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await converse(second, handle.agent, 'continue', 'once more')

    expect(resumed.requests.map(noteCount)).toEqual([1, 0])
    expect(JSON.stringify(resumed.requests[0]!.messages.at(-1)?.content)).toContain('The model provider has removed 2 earlier reasoning chains')
  })
})
