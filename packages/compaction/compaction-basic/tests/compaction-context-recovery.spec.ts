import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as AgentInstructions from '@deepseek-ai/dsh-agent-instructions'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { ContentBlock, GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { CallId, LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as ContextNudge from '@deepseek-ai/dsh-context-nudge'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as ToolSkill from '@deepseek-ai/dsh-tool-skill'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'

/**
 * Durable context across a real compaction: the workspace instruction baseline
 * and the skill catalog ride the very next request whichever boundary
 * compacted the history, and a context-pressure notice never describes a
 * conversation that a compaction has already shrunk.
 */

const ROOT_RULE = 'ROOT_RULE_MARKER: answer every request as a haiku.'
const SKILL_RULE = 'DEMO_SKILL_MARKER for the catalog test.'
const NUDGE_SOURCE = '@deepseek-ai/dsh-context-nudge'
const WINDOW = 40_000

/** A compaction engine whose summarizer answers without a model call. */
class StubCompactionEngine extends BasicCompactionEngine {
  override async summarize(): Promise<{ summary: ContentBlock[]; provider: string; model: string }> {
    return {
      summary: [{ type: 'text', text: 'CHECKPOINT SUMMARY' }],
      provider: 'mock',
      model: 'stub',
    }
  }
}

/** One model reply, computed from the request it answers. */
type Reply = (request: GenerateOptions) => StreamChunk[]

/** Adapter that records every conversation request and answers from a script. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(
    private readonly script: Reply[],
    private readonly contextWindow: number,
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: this.contextWindow } })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    // Past the script every reply closes the turn, so an unexpected extra step
    // surfaces as a request count instead of an exhaustion error.
    const reply = this.script.shift() ?? say('done')
    for (const chunk of reply(options)) {
      if (options.signal?.aborted) throw new Error('aborted')
      yield chunk
    }
  }
}

function say(text: string): Reply {
  return () => [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function callWork(id: string): Reply {
  const argumentsJson = '{"i":1}'
  return () => [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: CallId(id), name: 'work', arguments: argumentsJson } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/** Every text a request carries, in order. */
function requestText(request: GenerateOptions | undefined): string {
  return request?.messages.flatMap(message => message.content.flatMap(block => (block.type === 'text' ? [block.text] : []))).join('\n') ?? ''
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
  agent.followup({
    id: '',
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  } as never)
}

interface World {
  ctx: Context
  adapter: ScriptedAdapter
  root: string
  home: string
}

/**
 * The shipped context plugins over the real loop: a project with one
 * instruction file, one runtime skill, the token meter, and the compaction
 * engine mounted last, the way an agent preset loads it after the base.
 */
async function world(
  script: Reply[],
  options: { compaction?: boolean; nudge?: ContextNudge.ContextNudgeConfig; resultTokens?: number } = {},
): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-context-recovery-root-'))
  const home = await mkdtemp(join(tmpdir(), 'dsh-context-recovery-home-'))
  await mkdir(join(root, '.git'))
  await writeFile(join(root, 'AGENTS.md'), `${ROOT_RULE}\n`)
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(LocalFileSystem, { cwd: root })
    await ctx.plugin(AgentInstructions, { dshHome: home, agentsHome: home, maxBytes: 65536 })
    await ctx.plugin(SkillRegistry)
    ctx.skills.register({ name: 'demo-skill', description: SKILL_RULE, source: 'runtime', content: 'demo body' })
    await ctx.plugin(ToolSkill)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(SessionProjectionRegistry)
    if (options.nudge !== undefined) {
      await ctx.plugin(ContextNudge, options.nudge)
      ctx.tools.register(defineContentToolFixture({
        name: 'context_compact',
        description: 'Compact older conversation history.',
        parameters: {},
        execute: () => Promise.resolve([{ type: 'text', text: 'ok' }]),
      }))
    }
    const padding = 'z'.repeat((options.resultTokens ?? 6_000) * 4)
    ctx.tools.register(defineContentToolFixture({
      name: 'work',
      description: 'Appends one large tool result.',
      parameters: { i: { type: 'number' } },
      execute: () => Promise.resolve([{ type: 'text', text: padding }]),
    }))
    const adapter = new ScriptedAdapter(script, WINDOW)
    ctx.llm.registerAdapter(['mock'], adapter)
    if (options.compaction !== false) {
      new StubCompactionEngine(ctx, { auto: true, thresholdRatio: 0.5, retainTokens: 50, maxTokens: 8192, compactionRetries: 1 })
    }
    return { ctx, adapter, root, home }
  } catch (error) {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
    throw error
  }
}

async function teardown(world: World): Promise<void> {
  await world.ctx.fiber.dispose()
  await rm(world.root, { recursive: true, force: true })
  await rm(world.home, { recursive: true, force: true })
}

function agentOf(world: World, id: string): Agent {
  return world.ctx.agentLoop.create(SessionId(id), { provider: 'mock', model: 'mock' }, { cwd: world.root })
}

describe('durable context across a compaction', () => {
  it('carries the instruction baseline and the skill catalog in the first request of a session', async () => {
    const w = await world([say('first answer')])
    try {
      const agent = agentOf(w, 'context-session-start')
      send(agent, 'first request')
      await waitForIdle(w.ctx, agent)

      const text = requestText(w.adapter.requests[0])
      expect(text).toContain(ROOT_RULE)
      expect(text).toContain(SKILL_RULE)
    } finally {
      await teardown(w)
    }
  })

  it('keeps both in the request a request-boundary compaction dispatches', async () => {
    const w = await world([say('y'.repeat(72_000)), say('second answer')])
    try {
      const agent = agentOf(w, 'context-request-boundary')
      send(agent, 'first request')
      await waitForIdle(w.ctx, agent)
      // The first turn ends below the threshold; the next prompt crosses it,
      // so the compaction completes inside the request waterfall.
      send(agent, 'x'.repeat(20_000))
      await waitForIdle(w.ctx, agent)

      expect(agent.session.events.filter(event => event.type === 'compaction/end')).toHaveLength(1)
      expect(w.adapter.requests).toHaveLength(2)
      const text = requestText(w.adapter.requests[1])
      expect(text).toContain('CHECKPOINT SUMMARY')
      expect(text).toContain(ROOT_RULE)
      expect(text).toContain(SKILL_RULE)
    } finally {
      await teardown(w)
    }
  })

  it('keeps both in the step a between-step compaction opens', async () => {
    const w = await world([callWork('w1'), callWork('w2'), callWork('w3'), callWork('w4'), say('done')])
    try {
      const agent = agentOf(w, 'context-step-boundary')
      send(agent, 'do tool work')
      await waitForIdle(w.ctx, agent)

      expect(agent.session.events.filter(event => event.type === 'compaction/end')).toHaveLength(1)
      const after = w.adapter.requests.at(-1)
      expect(requestText(after)).toContain('CHECKPOINT SUMMARY')
      expect(requestText(after)).toContain(ROOT_RULE)
      expect(requestText(after)).toContain(SKILL_RULE)
    } finally {
      await teardown(w)
    }
  })

  it('withdraws a pressure notice that a between-step compaction made stale', async () => {
    // Four large tool results grow the conversation past the notice threshold
    // and then the compaction threshold, so the fourth notice is queued when
    // the next step boundary compacts the history it measured.
    const w = await world(
      [callWork('n1'), callWork('n2'), callWork('n3'), callWork('n4'), say('done')],
      { nudge: { thresholdTokens: 5_000, refireDeltaTokens: 1_000 } },
    )
    try {
      const agent = agentOf(w, 'context-nudge-compaction')
      send(agent, 'do tool work')
      await waitForIdle(w.ctx, agent)

      const events = [...agent.session.events]
      const compacted = events.findIndex(event => event.type === 'compaction/end')
      expect(compacted).toBeGreaterThan(0)
      // The notices the model saw before the compaction measured the history
      // they described.
      const before = events.slice(0, compacted).filter(event => event.type === 'user/message' && event.data.source.kind === 'plugin' && event.data.source.plugin === NUDGE_SOURCE)
      expect(before.length).toBeGreaterThanOrEqual(3)
      // Nothing after the compaction repeats a notice: not the stale queued
      // one, and not a fresh one for the shrunken conversation.
      const after = events.slice(compacted).filter(event => event.type === 'user/message' && event.data.source.kind === 'plugin' && event.data.source.plugin === NUDGE_SOURCE)
      expect(after).toEqual([])
      expect(requestText(w.adapter.requests.at(-1))).not.toContain('Context notice from the system')
      expect(w.adapter.requests).toHaveLength(5)
    } finally {
      await teardown(w)
    }
  })
})
