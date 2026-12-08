/**
 * The PTC state-loss reminder through the real agent loop: the tools registry in `code` mode beside a
 * state-retaining runtime, a scripted model, and the Session the machine writes.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcRunRequest, PtcRunResult, PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

const REMINDER = 'This session has a fresh persistent PTC environment for `run_code`.'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

/** A state-retaining runtime that runs nothing: the registry owns the reminder, not the program. */
class RetainingRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fake'
  readonly owners: object[] = []

  override get retainsState(): boolean { return true }

  override resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: '/fake', timeoutMs: null }
  }

  override run(request: PtcRunRequest): Promise<PtcRunResult> {
    if (request.stateOwner !== undefined) this.owners.push(request.stateOwner)
    return Promise.resolve({ output: [] })
  }

  /** Report `owner`'s environment as lost, as the Node runtime does when its worker closes. */
  loseState(owner: object): void { this.reportStateLoss(owner) }
}

async function harness(adapter: MockAdapter, options: { root?: string } = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime, { mode: 'code' })
  await ctx.plugin(RetainingRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  if (options.root !== undefined) await ctx.plugin(JsonlSessionPersistence, { root: options.root })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
}

const say = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

/** How many times the model was shown the reminder in one request. */
function reminders(messages: unknown): number {
  return JSON.stringify(messages).split(REMINDER).length - 1
}

function loggedReminders(agent: Agent): Extract<SessionEvent, { type: 'user/message' }>[] {
  return [...agent.session.events].filter((event): event is Extract<SessionEvent, { type: 'user/message' }> =>
    event.type === 'user/message' && event.data.source.kind === 'ptc-mode')
}

describe('the PTC state-loss reminder through the agent loop', () => {
  it('tells the model on its next step, once, after the runtime reports losing the Agent\'s environment', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('call-1', 'run_code', { code: 'let value = 1', description: 'Keep a variable' }),
      textResponse('saved'),
      textResponse('recreated'),
    ])
    const ctx = await harness(adapter)
    const runtime = ctx.ptcRuntime as RetainingRuntime
    const agent = ctx.agentLoop.create(SessionId('lost-ptc'), { provider: 'mock', model: 'mock' })

    agent.followup(say('keep a variable'))
    await waitForIdle(ctx, agent)
    // A fresh Session is never reminded: its state owner starts empty by design.
    expect(reminders(adapter.requests[0]?.messages)).toBe(0)
    expect(runtime.owners).toEqual([agent])

    runtime.loseState(agent)
    agent.followup(say('read it back'))
    await waitForIdle(ctx, agent)
    expect(reminders(adapter.requests[2]?.messages)).toBe(1)
    expect(loggedReminders(agent)).toHaveLength(1)
    expect(loggedReminders(agent)[0]!.data.content).toEqual([{
      type: 'text',
      text: `<system-reminder>\n${REMINDER} Recreate variables and object handles before using them.`
        + ' Check files and completed external actions before repeating work.\n</system-reminder>',
    }])

    agent.followup(say('once more'))
    await waitForIdle(ctx, agent)
    // The one reminder stays in history; none is added.
    expect(reminders(adapter.requests[3]?.messages)).toBe(1)
    expect(loggedReminders(agent)).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('tells a resumed Agent on its first step, because its new state owner starts empty', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-ptc-reminder-'))
    dirs.push(root)
    const first = new MockAdapter([textResponse('earlier')])
    const ctx1 = await harness(first, { root })
    const a1 = ctx1.agentLoop.create(SessionId('resumed-ptc'), { provider: 'mock', model: 'mock' })
    a1.followup(say('first'))
    await waitForIdle(ctx1, a1)
    await ctx1.fiber.dispose()

    const second = new MockAdapter([textResponse('resumed'), textResponse('again')])
    const ctx2 = await harness(second, { root })
    const a2 = (await ctx2.agents.resume({ resumeSessionId: SessionId('resumed-ptc'), agentOptions: { provider: 'mock', model: 'mock' } })).agent
    a2.followup(say('continue'))
    await waitForIdle(ctx2, a2)
    expect(reminders(second.requests[0]?.messages)).toBe(1)
    expect(loggedReminders(a2)).toHaveLength(1)

    a2.followup(say('next'))
    await waitForIdle(ctx2, a2)
    expect(reminders(second.requests[1]?.messages)).toBe(1)
    expect(loggedReminders(a2)).toHaveLength(1)
    await ctx2.fiber.dispose()
  })
})
