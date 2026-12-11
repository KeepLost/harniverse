// Stale-list reminders: the opt-in `reminder` policy. The durable session log is the
// scheduling authority — a host-only `todoReminder` projection unit folds todo/write,
// assistant/message, and delivered reminders — and an accepted `agent/pre-step` appends
// one bounded reminder once the configured number of assistant messages has passed while
// an unfinished list stands. Both harnesses drive the real registry: the loop harness
// runs the real AgentLoop with a scripted model, the direct harness proposes steps by
// hand over store-owned sessions whose appends publish `session/event`.
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import SessionStore, { type Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as ToolTodo from '@deepseek-ai/dsh-tool-todo'
import {
  MockAdapter,
  textResponse,
  toolCallResponse,
} from '../../../core/agent-loop/tests/mock-adapter.ts'

const REMINDER_PREFIX = [
  '<system-reminder>',
  'A system reminder, not a user message: an open task list has remained unchanged while the '
    + 'work continued. Reconcile it with actual progress before proceeding when the list is still useful. Invoke `todo_write` with `todos` set '
    + 'to the entire replacement array: move finished work to `completed` as soon as it finishes, '
    + 'mark work currently underway `in_progress`, mark work that cannot proceed now `blocked`, '
    + 'and leave later work `pending`. Rebuild the array '
    + 'when its items no longer match the task. If tracking adds no value, clear the recorded list '
    + 'with `todos: []`. Keep this maintenance note out of the response to the user.',
  '',
  'Current todo list:',
].join('\n')
const REMINDER_SUFFIX = '</system-reminder>'
const TRUNCATION_NOTICE =
  '[todo items outside this excerpt omitted; rebuild or clear the list instead of guessing their contents]'
const reminderText = (...lines: string[]): string =>
  [REMINDER_PREFIX, ...lines, REMINDER_SUFFIX].join('\n')
const REMINDER_TEXT = reminderText(
  '1. [completed] "Inspect \\"state\\""',
  '2. [in_progress] "Apply fix"',
)
const TRUNCATED_REMINDER_TEXT = reminderText(TRUNCATION_NOTICE)

async function loopHarness(reminder?: ToolTodo.ReminderConfig): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(ToolTodo, { allowParallelInProgress: true, ...reminder ? { reminder } : {} })
  ctx.tools.register(defineTool({
    name: 'probe',
    description: 'Continue the test task.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute: () => Promise.resolve('ok'),
  }))
  return ctx
}

async function directHarness(reminder?: ToolTodo.ReminderConfig): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(ToolTodo, { allowParallelInProgress: true, ...reminder ? { reminder } : {} })
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: changed, status }) => {
      if (changed === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

function reminders(agent: Agent): SessionEvent<'user/message'>[] {
  return agent.session.events.filter((event): event is SessionEvent<'user/message'> =>
    event.type === 'user/message'
    && event.data.source.kind === 'todo-reminder')
}

function requestText(request: GenerateOptions): string {
  return request.messages
    .flatMap(message => message.content)
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('\n')
}

/** A registered stand-in agent carrying a real Session; reminders must enter the decision, never the inbox. */
function sessionAgent(session: Session, id = 'todo-reminder-agent'): Agent {
  return {
    id: SessionId(id),
    options: {},
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'running',
    ctx: new Context(),
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => { throw new Error('todo reminder must enter the current pre-step decision') },
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

function appendAssistant(session: Session, step: number): void {
  session.append('assistant/message', {
    turn: 1,
    step,
    message: createAssistantMessage({
      content: [{ type: 'text', text: `assistant ${String(step)}` }],
      source: { provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
}

async function propose(
  ctx: Context,
  agent: Agent,
  signal = new AbortController().signal,
  terminal: PreStepDecision = { kind: 'enter', messages: [] },
): Promise<PreStepDecision> {
  return await agentEvents(ctx, agent).waterfall(
    'agent/pre-step',
    { messages: [], turn: 1, step: 20, signal },
    () => Promise.resolve(terminal),
  )
}

function entered(decision: PreStepDecision) {
  if (decision.kind !== 'enter') throw new Error('expected an entered step')
  return decision
}

async function run(ctx: Context, adapter: MockAdapter, id: string, prompt: string): Promise<Agent> {
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = ctx.agentLoop.create(SessionId(id), { provider: 'mock', model: 'mock' })
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: prompt }],
    source: { kind: 'user' },
  }))
  await waitForIdle(ctx, agent)
  return agent
}

describe('Todo update reminder scheduling', () => {
  it('defaults reminder to disabled and rejects invalid reminder policy at the configuration boundary', () => {
    expect(ToolTodo.Config({ allowParallelInProgress: true }).reminder).toEqual({
      enabled: false,
      intervalSteps: 64,
      maxReminderChars: 16 * 1024,
    })
    for (const intervalSteps of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => ToolTodo.Config({
        allowParallelInProgress: true,
        reminder: { enabled: true, intervalSteps },
      })).toThrow()
    }
    const minimum = TRUNCATED_REMINDER_TEXT.length
    expect(ToolTodo.Config({
      allowParallelInProgress: true,
      reminder: { enabled: true, maxReminderChars: minimum },
    }).reminder?.maxReminderChars).toBe(minimum)
    expect(() => ToolTodo.Config({
      allowParallelInProgress: true,
      reminder: { enabled: true, maxReminderChars: minimum - 1 },
    })).toThrow()
  })

  it('stays disabled by default without injecting reminders or registering todoReminder checkpoints', async () => {
    const ctx = await directHarness()
    const session = ctx.sessions.create(SessionId('disabled-default'))
    session.append('todo/write', { todos: [{ content: 'Still open', status: 'in_progress' }] })
    for (let step = 1; step <= 12; step += 1) appendAssistant(session, step)

    expect(await propose(ctx, sessionAgent(session))).toEqual({ kind: 'enter', messages: [] })
    expect(ctx.sessionProjections.checkpoint(session)).not.toHaveProperty('todoReminder')
  })

  it('apply() resolves omitted reminder fields to the defaults (schema bypass)', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SessionProjectionRegistry)
    ToolTodo.apply(ctx, { allowParallelInProgress: true, reminder: { enabled: true } })
    const session = ctx.sessions.create(SessionId('schema-bypass-defaults'))
    const agent = sessionAgent(session)
    session.append('todo/write', { todos: [{ content: 'Default cadence', status: 'pending' }] })
    for (let step = 1; step < 64; step += 1) appendAssistant(session, step)
    expect(await propose(ctx, agent)).toEqual({ kind: 'enter', messages: [] })

    appendAssistant(session, 64)

    expect(entered(await propose(ctx, agent)).messages[0]?.content).toEqual([
      { type: 'text', text: reminderText('1. [pending] "Default cadence"') },
    ])
  })

  it('injects the current list after the configured number of assistant messages', async () => {
    const ctx = await loopHarness({ enabled: true, intervalSteps: 2 })
    const adapter = new MockAdapter([
      toolCallResponse('todo', 'todo_write', { todos: [
        { content: 'Inspect "state"', status: 'completed' },
        { content: 'Apply fix', status: 'in_progress' },
      ] }),
      toolCallResponse('probe-1', 'probe', {}),
      toolCallResponse('probe-2', 'probe', {}),
      textResponse('done'),
    ])
    const agent = await run(ctx, adapter, 'threshold', 'Do the multi-step task.')

    const [event] = reminders(agent)
    expect(event?.data.content).toEqual([{ type: 'text', text: REMINDER_TEXT }])
    expect(event?.data.source).toEqual({
      kind: 'todo-reminder',
      form: 'snapshot',
      sections: [{ name: 'todo-reminder', text: REMINDER_TEXT }],
    })
    expect(adapter.requests.slice(0, 3).every(request =>
      !requestText(request).includes('open task list has remained unchanged'))).toBe(true)
    expect(requestText(adapter.requests[3] as GenerateOptions)).toContain(REMINDER_TEXT)
    expect(requestText(adapter.requests[3] as GenerateOptions)).toContain('A system reminder, not a user message')
  })

  it('uses each injected reminder as the next cadence anchor', async () => {
    const ctx = await loopHarness({ enabled: true, intervalSteps: 1 })
    const adapter = new MockAdapter([
      toolCallResponse('todo', 'todo_write', { todos: [
        { content: 'Continue work', status: 'in_progress' },
      ] }),
      toolCallResponse('probe-1', 'probe', {}),
      toolCallResponse('probe-2', 'probe', {}),
      textResponse('done'),
    ])
    const agent = await run(ctx, adapter, 'cadence', 'Continue until done.')

    expect(reminders(agent)).toHaveLength(2)
    expect(adapter.requests.slice(0, 2).every(request =>
      !requestText(request).includes('open task list has remained unchanged'))).toBe(true)
    expect(adapter.requests.slice(2).every(request =>
      requestText(request).includes('open task list has remained unchanged'))).toBe(true)
  })

  it('resets on a Todo write and stops once the replacement list is complete', async () => {
    const ctx = await loopHarness({ enabled: true, intervalSteps: 2 })
    const adapter = new MockAdapter([
      toolCallResponse('todo-open', 'todo_write', { todos: [
        { content: 'Apply fix', status: 'in_progress' },
      ] }),
      toolCallResponse('probe-1', 'probe', {}),
      toolCallResponse('todo-done', 'todo_write', { todos: [
        { content: 'Apply fix', status: 'completed' },
      ] }),
      toolCallResponse('probe-2', 'probe', {}),
      textResponse('done'),
    ])
    const agent = await run(ctx, adapter, 'write-reset', 'Update the task list as work changes.')

    expect(reminders(agent)).toEqual([])
  })

  it('stays silent once every item is completed or blocked', async () => {
    const ctx = await directHarness({ enabled: true })
    const session = ctx.sessions.create(SessionId('completed-or-blocked'))
    session.append('todo/write', { todos: [
      { content: 'Applied fix', status: 'completed' },
      { content: 'Deploy', status: 'blocked' },
    ] })
    for (let step = 1; step <= 64; step += 1) appendAssistant(session, step)

    expect(await propose(ctx, sessionAgent(session))).toEqual({ kind: 'enter', messages: [] })
  })

  it('lists a blocked item beside the work still open', async () => {
    const ctx = await directHarness({ enabled: true })
    const session = ctx.sessions.create(SessionId('blocked-among-open'))
    session.append('todo/write', { todos: [
      { content: 'Applied fix', status: 'completed' },
      { content: 'Deploy', status: 'blocked' },
      { content: 'Write report', status: 'in_progress' },
    ] })
    for (let step = 1; step <= 64; step += 1) appendAssistant(session, step)

    expect(entered(await propose(ctx, sessionAgent(session))).messages[0]?.content).toEqual([
      { type: 'text', text: reminderText(
        '1. [completed] "Applied fix"',
        '2. [blocked] "Deploy"',
        '3. [in_progress] "Write report"',
      ) },
    ])
  })

  it('reconstructs the default 64-message cadence from the durable log', async () => {
    const ctx = await directHarness({ enabled: true })
    const session = ctx.sessions.create(SessionId('resume'))
    appendAssistant(session, 0)
    session.append('todo/write', { todos: [{ content: 'Resume work', status: 'pending' }] })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'already anchored' }],
      source: { kind: 'todo-reminder', form: 'snapshot', sections: [{ name: 'todo-reminder', text: 'already anchored' }] },
    }), { surfaceOp: 'append' })
    for (let step = 1; step < 64; step += 1) appendAssistant(session, step)
    const agent = sessionAgent(session)
    expect(await propose(ctx, agent)).toMatchObject({ kind: 'enter', messages: [] })
    appendAssistant(session, 64)

    const decision = entered(await propose(ctx, agent))

    expect(decision.messages).toHaveLength(1)
    expect(decision.messages[0]?.source).toMatchObject({
      kind: 'todo-reminder',
    })
  })

  it('restores projection checkpoints and suffix without reading prefix history', async () => {
    const ctx = await directHarness({ enabled: true, intervalSteps: 2 })
    const original = ctx.sessions.create(SessionId('checkpoint-source'))
    original.append('todo/write', { todos: [{ content: 'Checkpoint work', status: 'in_progress' }] })
    appendAssistant(original, 1)
    const cut = original.seq
    const rawCheckpoint = ctx.sessionProjections.checkpoint(original)
    const checkpoint = JSON.parse(JSON.stringify(rawCheckpoint)) as typeof rawCheckpoint
    appendAssistant(original, 2)
    const suffix = original.events.slice(cut)
    const restored = ctx.sessionProjections.restore(
      checkpoint,
      suffix,
      cut,
    )
    expect(restored.checkpoint['todoReminder']).toEqual(ctx.sessionProjections.checkpoint(original)['todoReminder'])

    // A seeded Session appends its `session/end-seed` marker, so the cold log is
    // hydrated through its own end rather than the source log's suffix alone.
    const cold = ctx.sessions.create(SessionId('checkpoint-cold'), { seed: original.events })
    ctx.sessionProjections.hydrate(cold, checkpoint, cold.events.slice(cut), cut)
    const decision = entered(await propose(ctx, sessionAgent(cold)))
    expect(decision.messages).toHaveLength(1)
  })

  it('centers a bounded excerpt on the completed-to-unfinished transition', async () => {
    const boundary = [
      '3. [completed] "just finished"',
      '4. [in_progress] "working now"',
      '5. [pending] "next"',
    ]
    const expected = reminderText(...boundary, TRUNCATION_NOTICE)
    const maxReminderChars = expected.length
    const ctx = await directHarness({
      enabled: true,
      intervalSteps: 1,
      maxReminderChars,
    })
    const session = ctx.sessions.create(SessionId('exact-limit'))
    session.append('todo/write', { todos: [
      { content: 'old completed item-'.repeat(20), status: 'completed' },
      { content: 'earlier completed item', status: 'completed' },
      { content: 'just finished', status: 'completed' },
      { content: 'working now', status: 'in_progress' },
      { content: 'next', status: 'pending' },
      { content: '界'.repeat(100), status: 'pending' },
    ] })
    appendAssistant(session, 1)

    const decision = entered(await propose(ctx, sessionAgent(session)))

    expect(decision.messages[0]?.content).toEqual([{ type: 'text', text: expected }])
    expect(expected).toHaveLength(maxReminderChars)
    expect(expected).not.toContain('earlier completed item')
  })

  it('keeps unfinished work when the preceding completed item does not fit', async () => {
    const excerpt = [
      '2. [in_progress] "working now"',
      '3. [pending] "next"',
    ]
    const expected = reminderText(...excerpt, TRUNCATION_NOTICE)
    const ctx = await directHarness({
      enabled: true,
      intervalSteps: 1,
      maxReminderChars: expected.length,
    })
    const session = ctx.sessions.create(SessionId('oversized-predecessor'))
    session.append('todo/write', { todos: [
      { content: 'completed-'.repeat(100), status: 'completed' },
      { content: 'working now', status: 'in_progress' },
      { content: 'next', status: 'pending' },
    ] })
    appendAssistant(session, 1)

    const decision = entered(await propose(ctx, sessionAgent(session)))

    expect(decision.messages[0]?.content).toEqual([{ type: 'text', text: expected }])
  })

  it('keeps a first unfinished item without a completed boundary', async () => {
    const expected = reminderText('1. [in_progress] "working now"', TRUNCATION_NOTICE)
    const ctx = await directHarness({
      enabled: true,
      intervalSteps: 1,
      maxReminderChars: expected.length,
    })
    const session = ctx.sessions.create(SessionId('no-completed-boundary'))
    session.append('todo/write', { todos: [
      { content: 'working now', status: 'in_progress' },
      { content: '界'.repeat(100), status: 'pending' },
    ] })
    appendAssistant(session, 1)

    const decision = entered(await propose(ctx, sessionAgent(session)))

    expect(decision.messages[0]?.content).toEqual([{ type: 'text', text: expected }])
  })

  it('uses spare characters for earlier completed work after later work stops the excerpt', async () => {
    const excerpt = [
      '1. [completed] "earlier"',
      '2. [completed] "just finished"',
      '3. [in_progress] "working now"',
    ]
    const expected = reminderText(...excerpt, TRUNCATION_NOTICE)
    const ctx = await directHarness({
      enabled: true,
      intervalSteps: 1,
      maxReminderChars: expected.length,
    })
    const session = ctx.sessions.create(SessionId('completed-backfill'))
    session.append('todo/write', { todos: [
      { content: 'earlier', status: 'completed' },
      { content: 'just finished', status: 'completed' },
      { content: 'working now', status: 'in_progress' },
      { content: '界'.repeat(100), status: 'pending' },
    ] })
    appendAssistant(session, 1)

    const decision = entered(await propose(ctx, sessionAgent(session)))

    expect(decision.messages[0]?.content).toEqual([{ type: 'text', text: expected }])
  })

  it('omits an oversized item when only the minimum reminder fits', async () => {
    const maxReminderChars = TRUNCATED_REMINDER_TEXT.length
    const ctx = await directHarness({ enabled: true, intervalSteps: 1, maxReminderChars })
    const session = ctx.sessions.create(SessionId('minimum-limit'))
    session.append('todo/write', { todos: [
      { content: '界'.repeat(100), status: 'in_progress' },
    ] })
    appendAssistant(session, 1)

    const decision = entered(await propose(ctx, sessionAgent(session)))

    expect(decision.messages[0]?.content).toEqual([
      { type: 'text', text: TRUNCATED_REMINDER_TEXT },
    ])
    expect(TRUNCATED_REMINDER_TEXT).toHaveLength(maxReminderChars)
  })

  it('stays inert when todo_write is restricted, the step is rejected, or the signal aborted', async () => {
    const ctx = await directHarness({ enabled: true, intervalSteps: 1 })
    let dueCounter = 0
    const due = (): Session => {
      dueCounter += 1
      const session = ctx.sessions.create(SessionId(`due-${String(dueCounter)}`))
      session.append('todo/write', { todos: [{ content: 'Pending', status: 'pending' }] })
      appendAssistant(session, 1)
      return session
    }

    const loopCtx = await loopHarness({ enabled: true, intervalSteps: 1 })
    loopCtx.llm.registerAdapter(['mock'], new MockAdapter([]))
    const restrictedAgent = loopCtx.agentLoop.create(
      SessionId('restricted-tool'),
      { provider: 'mock', model: 'mock' },
    )
    restrictedAgent.session.append('todo/write', { todos: [{ content: 'Pending', status: 'pending' }] })
    appendAssistant(restrictedAgent.session, 1)
    restrictedAgent.ctx.tools.restrict({ deny: ['todo_write'] })
    expect(await propose(loopCtx, restrictedAgent)).toEqual({ kind: 'enter', messages: [] })

    expect(await propose(ctx, sessionAgent(due(), 'rejected'), undefined, { kind: 'reject' }))
      .toEqual({ kind: 'reject' })

    const controller = new AbortController()
    controller.abort()
    expect(await propose(ctx, sessionAgent(due(), 'aborted'), controller.signal))
      .toEqual({ kind: 'enter', messages: [] })
  })

  it('keeps the schedule host-only: no change-feed publication, no wire value, no summary row', async () => {
    const ctx = await directHarness({ enabled: true, intervalSteps: 1 })
    const changed: string[] = []
    ctx.sessionProjections.onChanged((_session, key) => {
      changed.push(key)
    })
    const session = ctx.sessions.create(SessionId('host-only'))
    session.append('todo/write', { todos: [{ content: 'Pending', status: 'pending' }] })
    appendAssistant(session, 1)
    expect(await propose(ctx, sessionAgent(session))).toMatchObject({ kind: 'enter' })

    expect(changed).toContain('todos')
    expect(changed).not.toContain('todoReminder')
    const values = ctx.sessionProjections.snapshot(session).values
    expect(values).not.toHaveProperty('todoReminder')
    expect(ctx.sessionProjections.summaryKeys()).not.toContain('todoReminder')
  })

  it('stays silent on an unreadable persisted schedule until the next Todo write', async () => {
    const ctx = await directHarness({ enabled: true, intervalSteps: 1 })
    const session = ctx.sessions.create(SessionId('unreadable-row'))
    session.append('todo/write', { todos: [{ content: 'Pending', status: 'pending' }] })
    appendAssistant(session, 1)
    const rows = ctx.sessionProjections.checkpoint(session)
    rows['todoReminder'] = {
      ver: 1,
      seq: session.seq - 1,
      val: { unfinishedTodos: 'corrupt', assistantMessagesSinceAnchor: 99 },
    }
    ctx.sessionProjections.hydrate(session, rows, [], session.seq)
    const agent = sessionAgent(session)
    expect(await propose(ctx, agent)).toEqual({ kind: 'enter', messages: [] })

    session.append('todo/write', { todos: [{ content: 'Pending', status: 'pending' }] })
    appendAssistant(session, 2)

    expect(entered(await propose(ctx, agent)).messages[0]?.source.kind).toBe('todo-reminder')
  })

  it('removes its reminder listeners on disposal', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SessionProjectionRegistry)
    const fiber = await ctx.plugin(ToolTodo, {
      allowParallelInProgress: true,
      reminder: { enabled: true, intervalSteps: 1 },
    })
    await fiber.dispose()
    const session = ctx.sessions.create(SessionId('disposed'))
    session.append('todo/write', { todos: [{ content: 'Pending', status: 'pending' }] })
    appendAssistant(session, 1)

    expect(await propose(ctx, sessionAgent(session))).toEqual({ kind: 'enter', messages: [] })
  })
})
