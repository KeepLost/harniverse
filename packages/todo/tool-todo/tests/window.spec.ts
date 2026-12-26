import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionStore,
  type Session,
  type SessionHistorySource,
  type SessionTurnBoundary,
  type TodoItem,
} from '@deepseek-ai/dsh-session'
import * as ToolTodo from '@deepseek-ai/dsh-tool-todo'

const OPEN: TodoItem[] = [{ content: 'task', status: 'in_progress' }]
const LATER: TodoItem[] = [{ content: 'task', status: 'pending' }]

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(ToolTodo, { allowParallelInProgress: true, autoContinueIncomplete: true })
  return ctx
}

/** A registered stand-in agent carrying a real session and a recorded continuation queue. */
function agentFor(ctx: Context, session: Session) {
  const followup = vi.fn()
  const agent = { id: session.id, session, inbox: { nextTurn: [] }, followup } as unknown as Agent
  ctx.agents.register(agent)
  return { agent, followup }
}

/** A continuation as the queue and the log see it: its payload, not its identity. */
function payload(message: UserMessage) {
  return { content: message.content, source: message.source }
}

function stopTurn(ctx: Context, agent: Agent): void {
  ctx.emit('agent/turn-stopping', { agent, turn: 2, signal: new AbortController().signal })
}

/** A session whose only todo list was written before its last completed turn. */
function sourceWithList(ctx: Context, todos: TodoItem[]): { source: Session; boundary: SessionTurnBoundary } {
  const source = ctx.sessions.create(SessionId('todo-source'))
  source.append('turn/start', { turn: 1 })
  source.append('todo/write', { todos })
  source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return { source, boundary: source.turnBoundaryState() as SessionTurnBoundary }
}

/** A resolver over `source` that serves `allowed` alone, records every request, and refuses anything else. */
function resolver(source: Session, boundary: SessionTurnBoundary, allowed: readonly number[], reads: number[]): SessionHistorySource {
  return {
    firstSeq: boundary.baseSeq,
    eventAt: (seq) => {
      reads.push(seq)
      if (!allowed.includes(seq)) throw new Error(`stored read of event ${String(seq)}`)
      return source.eventAt(seq)
    },
  }
}

/** Restore the window that opens at `boundary` and enter it unpublished. */
function restoreWindow(ctx: Context, id: string, boundary: SessionTurnBoundary, history: SessionHistorySource): Session {
  const sessionId = SessionId(id)
  const window = ctx.sessions.prepare(sessionId, {
    seed: [],
    meta: { id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: 1 },
    seedSource: 'persistence',
    history,
    surface: boundary.surface,
    boundary,
  })
  ctx.sessions.enter(window)
  return window
}

/** A non-windowed twin holding the complete log of `source`. */
function twinOf(ctx: Context, id: string, source: Session): Session {
  return ctx.sessions.create(SessionId(id), { seed: structuredClone(source.events) })
}

describe('automatic continuation on a windowed session', () => {
  it('continues from the latest stored list with one read of that event alone', async () => {
    const ctx = await setup()
    const { source, boundary } = sourceWithList(ctx, OPEN)
    const reads: number[] = []
    const window = restoreWindow(ctx, 'todo-window', boundary, resolver(source, boundary, [1], reads))
    const twin = twinOf(ctx, 'todo-twin', source)
    const windowAgent = agentFor(ctx, window)
    const twinAgent = agentFor(ctx, twin)

    stopTurn(ctx, windowAgent.agent)
    stopTurn(ctx, twinAgent.agent)

    expect(windowAgent.followup).toHaveBeenCalledTimes(1)
    expect(payload(windowAgent.followup.mock.calls[0]![0] as UserMessage))
      .toEqual(payload(twinAgent.followup.mock.calls[0]![0] as UserMessage))
    expect(reads).toEqual([1])
    expect(window.historicalReadCount).toBe(1)

    // The list is initialised now: the next stop reads nothing more.
    stopTurn(ctx, windowAgent.agent)
    expect(windowAgent.followup).toHaveBeenCalledTimes(2)
    expect(reads).toEqual([1])
  })

  it('reads nothing when the window already holds the latest list', async () => {
    const ctx = await setup()
    const { source, boundary } = sourceWithList(ctx, OPEN)
    const reads: number[] = []
    const window = restoreWindow(ctx, 'todo-resident', boundary, resolver(source, boundary, [], reads))
    const twin = twinOf(ctx, 'todo-resident-twin', source)
    window.append('todo/write', { todos: LATER })
    twin.append('todo/write', { todos: LATER })
    const windowAgent = agentFor(ctx, window)
    const twinAgent = agentFor(ctx, twin)

    stopTurn(ctx, windowAgent.agent)
    stopTurn(ctx, twinAgent.agent)

    expect(payload(windowAgent.followup.mock.calls[0]![0] as UserMessage))
      .toEqual(payload(twinAgent.followup.mock.calls[0]![0] as UserMessage))
    expect(reads).toEqual([])
    expect(window.historicalReadCount).toBe(0)
  })
})
