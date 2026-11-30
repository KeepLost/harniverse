// Proves `allowParallelInProgress` and the opt-in `reminder` policy are real
// configurability and not constants: each is set in a cordis.yml booted through the
// real Loader, and the behavior it controls — the model-facing description, the
// accepted input, or the pre-step reminder — follows it.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { FiberState } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import { CallId, createAssistantMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import AgentRegistry, { agentEvents, Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as ToolTodo from '@deepseek-ai/dsh-tool-todo'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

function agent(ctx: Context, followup: (message: UserMessage) => void = () => {}, session = Session.create(SessionId('todo-loader-agent'))): Agent {
  const scope = ctx.plugin(() => {})
  const value: Agent = {
    id: session.id, options: {}, session, inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle', ctx: scope.ctx,
    followup, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  ctx.agents.register(value)
  return value
}

function resultText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** Every module a test-only cordis.yml may name; a row loads only when the YAML lists it. */
const MODULES = new Map<string, unknown>([
  ['@deepseek-ai/dsh-agent', AgentRegistry],
  ['@deepseek-ai/dsh-session', SessionStore],
  ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
  ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
  ['@deepseek-ai/dsh-tools', ToolRuntime],
  ['@deepseek-ai/dsh-tool-todo', ToolTodo],
])

/**
 * Boot a cordis.yml carrying the given tool-todo config block.
 * @param configLines - YAML lines nested under the tool's `config:` key.
 * @param plugins - additional plugin rows, loaded before tool-todo.
 * @returns the booted context.
 */
async function boot(configLines: readonly string[], plugins: readonly string[] = []): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-todo-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    ...plugins.map(name => `- name: '${name}'`),
    "- name: '@deepseek-ai/dsh-tool-todo'",
    ...configLines.length > 0 ? ['  config:', ...configLines] : [],
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!MODULES.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return MODULES.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  // rc.8 contains row activation failures inside the group update; re-surface
  // them so a broken row still fails the composition load.
  for (const row of ctx.loader.entries()) {
    if (!row.disabled && row.fiber !== undefined && row.fiber.state === FiberState.FAILED) await row.fiber.await()
  }
  return ctx
}

const PARALLEL_TODOS = [
  { content: 'run subagent a', status: 'in_progress' },
  { content: 'run subagent b', status: 'in_progress' },
]

describe('tool-todo real Loader composition through cordis.yml', () => {
  it('allowParallelInProgress: false narrows the description and rejects a parallel write', async () => {
    const ctx = await boot(['    allowParallelInProgress: false'])
    const description = ctx.tools.schemas().find(s => s.name === 'todo_write')?.description ?? ''
    expect(description).toContain('Keep AT MOST ONE todo `in_progress`')
    expect(description).not.toContain('several at once')

    const owner = agent(ctx)
    const result = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('parallel'),
      name: 'todo_write',
      arguments: { todos: PARALLEL_TODOS },
      agent: owner,
    })
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('at most one task may be in_progress')
    expect(owner.session.events.some(e => e.type === 'todo/write')).toBe(false)
  }, 30_000)

  it('allowParallelInProgress: true permits a parallel write end to end', async () => {
    const ctx = await boot(['    allowParallelInProgress: true'])
    const description = ctx.tools.schemas().find(s => s.name === 'todo_write')?.description ?? ''
    expect(description).toContain('several at once when work genuinely runs in parallel')

    const owner = agent(ctx)
    const result = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('parallel-enabled'),
      name: 'todo_write',
      arguments: { todos: PARALLEL_TODOS },
      agent: owner,
    })
    expect(result.isError).toBe(false)
    expect(owner.session.events.findLast(e => e.type === 'todo/write')?.data.todos).toEqual(PARALLEL_TODOS)
  }, 30_000)

  it('autoContinueIncomplete queues the configured system-injected message through the loaded listener', async () => {
    const ctx = await boot([
      '    allowParallelInProgress: true',
      '    autoContinueIncomplete: true',
      '    autoContinueMessage: Keep going from the TODO list.',
      '    maxAutoContinueTurns: 3',
    ])
    const queued: UserMessage[] = []
    const owner = agent(ctx, message => queued.push(message))
    owner.session.append('todo/write', { todos: [{ content: 'finish it', status: 'pending' }] })

    await agentEvents(ctx, owner).serial('agent/turn-stopping', {
      turn: 1,
      signal: new AbortController().signal,
    })

    expect(queued).toHaveLength(1)
    expect(queued[0]?.source).toEqual({ kind: 'plugin', plugin: 'tool-todo', form: 'system-injection' })
    expect(queued[0]?.content).toEqual([{ type: 'text', text: 'Keep going from the TODO list.' }])
  }, 30_000)

  it.each([
    { label: 'is omitted', configLines: [], failure: '$.allowParallelInProgress missing required value' },
    { label: 'is not boolean', configLines: ['    allowParallelInProgress: "no"'], failure: '$.allowParallelInProgress expected boolean' },
  ])('fails loading when allowParallelInProgress $label', async ({ configLines, failure }) => {
    // The policy is self-contained, so misconfiguration fails at load: the
    // entry's apply rejects and boot never reaches a running tool.
    await expect(boot(configLines)).rejects.toThrow(failure)
  }, 30_000)

  // The reminder schedule folds through the session-projection registry, so the
  // composition mounts the registry and the session store (whose sessions
  // publish `session/event`); the reminder itself enters only the pre-step
  // decision, never the inbox.
  const REMINDER_PLUGINS = ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-projection']

  it('reminder.enabled injects the stale-list reminder on the next accepted step', async () => {
    const ctx = await boot([
      '    allowParallelInProgress: true',
      '    reminder:',
      '      enabled: true',
      '      intervalSteps: 1',
    ], REMINDER_PLUGINS)
    const owner = agent(ctx, () => {}, ctx.sessions.create(SessionId('todo-loader-reminder-agent')))
    owner.session.append('todo/write', { todos: [{ content: 'Follow up', status: 'in_progress' }] })
    owner.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'working' }],
        source: { provider: 'mock', model: 'mock' },
      }),
    }, { surfaceOp: 'append' })

    const decision = await agentEvents(ctx, owner).waterfall(
      'agent/pre-step',
      { messages: [], turn: 1, step: 2, signal: new AbortController().signal },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
    )
    expect(decision.kind).toBe('enter')
    if (decision.kind !== 'enter') throw new Error('expected an entered step')
    expect(decision.messages).toHaveLength(1)
    const [message] = decision.messages
    if (message === undefined) throw new Error('expected the reminder message')
    const source = message.source
    expect(source.kind).toBe('todo-reminder')
    if (source.kind !== 'todo-reminder') throw new Error('expected a todo-reminder source')
    expect(source.form).toBe('snapshot')
    const [block] = message.content
    expect(block?.type).toBe('text')
    const text = block?.type === 'text' ? block.text : ''
    expect(text).toContain('1. [in_progress] "Follow up"')
    expect(source.sections).toEqual([{ name: 'todo-reminder', text }])
    expect(owner.inbox.nextStep).toHaveLength(0)
    expect(owner.inbox.nextTurn).toHaveLength(0)
  }, 30_000)

  it('reminder.enabled leaves the shipped default untouched: omitted, nothing is registered', async () => {
    const ctx = await boot(['    allowParallelInProgress: true'], REMINDER_PLUGINS)
    const owner = agent(ctx, () => {}, ctx.sessions.create(SessionId('todo-loader-no-reminder')))
    owner.session.append('todo/write', { todos: [{ content: 'Follow up', status: 'in_progress' }] })
    owner.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'working' }],
        source: { provider: 'mock', model: 'mock' },
      }),
    }, { surfaceOp: 'append' })

    const decision = await agentEvents(ctx, owner).waterfall(
      'agent/pre-step',
      { messages: [], turn: 1, step: 2, signal: new AbortController().signal },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
    )
    expect(decision).toEqual({ kind: 'enter', messages: [] })
    expect(ctx.sessionProjections.checkpoint(owner.session)).not.toHaveProperty('todoReminder')
  }, 30_000)

  it('fails loading when reminder.intervalSteps is below one', async () => {
    await expect(boot([
      '    allowParallelInProgress: true',
      '    reminder:',
      '      enabled: true',
      '      intervalSteps: 0',
    ], REMINDER_PLUGINS)).rejects.toThrow('intervalSteps')
  }, 30_000)
})
