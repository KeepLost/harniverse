/**
 * An agent resumed over a window of its session: the first turn reads only the
 * stored events whose information lives before the window, and nothing once
 * the turn's own events are resident.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmReasoningDrop, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, SessionPreparation } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionTurnBoundary } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'

import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MockAdapter, textResponse } from './mock-adapter.ts'

const PROVIDER_DROP: LlmReasoningDrop = {
  origin: 'provider',
  count: 2,
  reasons: ['model_mismatch'],
  api: 'mock-responses',
}

/** A provider that records its wire attempt and optionally reports one reasoning drop first. */
class WireAdapter extends MockAdapter {
  constructor(
    script: ConstructorParameters<typeof MockAdapter>[0],
    private readonly drop?: LlmReasoningDrop,
    private readonly contextWindow?: number,
  ) {
    super(script)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      ...this.contextWindow === undefined ? {} : { context: { contextWindow: this.contextWindow } },
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    for await (const chunk of super.stream(options)) {
      if (chunk.type === 'finish') {
        if (this.drop !== undefined) options.onReasoningDrop?.(this.drop)
        options.onWireAttempt?.({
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
        })
      }
      yield chunk
    }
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

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

/** One completed lifecycle whose log becomes the stored prefix of the next. */
async function completedLifecycle(id: SessionId, adapter: MockAdapter): Promise<StoredLog> {
  const ctx = await harness(adapter)
  const agent = ctx.agentLoop.create(id, { provider: 'mock', model: 'mock' })
  send(agent, 'first')
  await agent.whenIdle()
  const events = structuredClone(agent.session.events) as SessionEvent[]
  const boundary = agent.session.turnBoundaryState() as SessionTurnBoundary
  const stored = { events, boundary }
  await ctx.fiber.dispose()
  return stored
}

interface StoredLog {
  readonly events: SessionEvent[]
  readonly boundary: SessionTurnBoundary
}

/** Resume an agent over the window that opens at the completed turn of a stored log. */
async function resumeWindow(
  id: SessionId,
  stored: StoredLog,
  adapter: MockAdapter,
  reads: number[],
): Promise<{ ctx: Context; agent: Agent }> {
  const ctx = await harness(adapter)
  const session = ctx.sessions.prepare(id, {
    seed: [],
    meta: { id, version: SESSION_FORMAT_VERSION, createdAt: 1 },
    seedSource: 'persistence',
    history: {
      firstSeq: stored.boundary.baseSeq,
      eventAt: (seq) => {
        reads.push(seq)
        return stored.events[seq]
      },
    },
    surface: stored.boundary.surface,
    boundary: stored.boundary,
  })
  ctx.provide('sessionPersistence', { prepare: () => Promise.resolve(SessionPreparation.create(session)) } as never)
  const handle = await ctx.agents.resume({ resumeSessionId: id, agentOptions: { provider: 'mock', model: 'mock' } })
  return { ctx, agent: handle.agent }
}

/** The stored sequences whose information the first request cannot do without. */
function neededSequences(stored: StoredLog): number[] {
  const prefix = stored.events.slice(0, stored.boundary.baseSeq)
  const latest = (type: string): number[] => {
    const event = prefix.findLast(candidate => candidate.type === type)
    return event === undefined ? [] : [event.seq]
  }
  return [
    ...stored.boundary.surface.nodes,
    ...latest('turn/start'),
    ...latest('request/header'),
    ...latest('request/context'),
    ...latest('llm/wire-attempt'),
  ]
}

const sequences = (reads: readonly number[]): number[] => [...new Set(reads)].sort((left, right) => left - right)

/** How many messages of one request carry the provider-drop note. */
function noteCount(request: GenerateOptions): number {
  return request.messages.filter(message => JSON.stringify(message.content).includes('The model provider has removed')).length
}

describe('an agent resumed over a windowed session', () => {
  it('reads only what the stored prefix alone knows before its first request, and nothing after', async () => {
    const id = SessionId('window-resume')
    const stored = await completedLifecycle(id, new WireAdapter([textResponse('done')]))
    const reads: number[] = []
    const adapter = new WireAdapter([textResponse('resumed'), textResponse('again')], undefined, 128_000)
    const { ctx, agent } = await resumeWindow(id, stored, adapter, reads)
    try {
      expect(agent.session.firstResidentSeq).toBe(stored.boundary.baseSeq)
      send(agent, 'continue')
      await agent.whenIdle()

      expect(sequences(reads)).toEqual(sequences(neededSequences(stored)))
      expect(adapter.requests[0]!.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user'])

      const afterFirstTurn = reads.length
      send(agent, 'once more')
      await agent.whenIdle()

      expect(reads).toHaveLength(afterFirstTurn)
      // Turn numbering continues from the stored turn the window replaced.
      expect(agent.session.eventsFrom(agent.session.firstResidentSeq)
        .filter((event): event is SessionEvent<'turn/start'> => event.type === 'turn/start')
        .map(event => event.data.turn)).toEqual([2, 3])
      expect(adapter.requests.map(noteCount)).toEqual([0, 0])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('carries a provider drop recorded before the window to its first request alone', async () => {
    const id = SessionId('window-drop-resume')
    const stored = await completedLifecycle(id, new WireAdapter([textResponse('done')], PROVIDER_DROP))
    const prefix = stored.events.slice(0, stored.boundary.baseSeq)
    const drop = prefix.findLast(event => event.type === 'llm/reasoning-drop')
    const dispatch = prefix.findLast(event => event.type === 'llm/wire-attempt')
    if (drop === undefined || dispatch?.type !== 'llm/wire-attempt' || dispatch.data.historyCutSeq === undefined) {
      throw new Error('the stored lifecycle recorded no drop after a history cut')
    }
    const cut = dispatch.data.historyCutSeq
    const reads: number[] = []
    const adapter = new WireAdapter([textResponse('resumed'), textResponse('again')])
    const { ctx, agent } = await resumeWindow(id, stored, adapter, reads)
    try {
      send(agent, 'continue')
      await agent.whenIdle()
      send(agent, 'once more')
      await agent.whenIdle()

      expect(adapter.requests.map(noteCount)).toEqual([1, 0])
      expect(adapter.requests[0]!.messages.at(-1)?.id).toBe(`reasoning-drop-note-${drop.seq}`)
      // Beyond what the prefix alone knows, only the stretch from the history cut through the drop is read.
      const untold = stored.events.filter(event => event.seq > cut && event.seq <= drop.seq).map(event => event.seq)
      expect(sequences(reads)).toEqual(sequences([...neededSequences(stored), ...untold]))
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
