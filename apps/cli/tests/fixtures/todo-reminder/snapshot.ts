import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, Inbox, type Agent } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'

const overlayPath = process.argv[2]
if (overlayPath === undefined) throw new Error('todo-reminder snapshot requires an overlay path')
const rootConfigPath = fileURLToPath(new URL('../../../../../packages/bundle/base/tests/fixtures/root.cordis.yml', import.meta.url))
const basePatchPath = fileURLToPath(new URL('../../../../../packages/bundle/base/cordis.patch.yml', import.meta.url))
const ctx = await boot('todo-reminder-snapshot', rootConfigPath, [
  ...loadOverlayPatches('todo-reminder-snapshot', basePatchPath),
  ...loadOverlayPatches('todo-reminder-snapshot', overlayPath),
])

try {
  const agentId = SessionId('todo-reminder-snapshot')
  const session = ctx.sessions.create(agentId, { meta: { cwd: process.cwd() } })
  session.append('todo/write', { todos: [
    { content: 'Reconcile the task list', status: 'completed' },
    { content: 'Ship the reminder snapshot', status: 'in_progress' },
    { content: 'Record the Chinese mirror', status: 'pending' },
  ] })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'continuing without touching the list' }],
      source: { provider: 'snapshot', model: 'snapshot' },
    }),
  }, { surfaceOp: 'append' })
  const agent: Agent = {
    ctx: new Context(),
    id: agentId,
    options: {},
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle',
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => { throw new Error('todo-reminder snapshot must receive the reminder at the step boundary') },
    cancel: () => {},
    runMaintenance: job => job(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  const decision = await agentEvents(ctx, agent).waterfall(
    'agent/pre-step',
    { messages: [], turn: 1, step: 1, signal: new AbortController().signal },
    () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
  )
  const reminder = decision.kind === 'enter'
    ? decision.messages.find(message => message.role === 'user' && message.source.kind === 'todo-reminder')
    : undefined
  const result = reminder === undefined ? null : {
    content: reminder.content,
    source: reminder.source,
  }
  process.stdout.write(`${JSON.stringify({ reminder: result })}\n`)
} finally {
  await ctx.fiber.dispose()
}
