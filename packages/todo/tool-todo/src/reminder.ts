/**
 * Advisory reminders for unfinished session todo lists that remain unchanged across model steps.
 * Activated by `dsh-tool-todo` when `config.reminder.enabled` is true.
 *
 * @module @deepseek-ai/dsh-tool-todo/reminder
 */

import type { Context } from '@deepseek-ai/cordis'
import { z as zod } from 'zod'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextSnapshotSection } from '@deepseek-ai/dsh-llm'
import type { TodoItem } from '@deepseek-ai/dsh-session'

/** Model-facing name of the Todo replacement tool. */
export const TODO_WRITE_TOOL_NAME = 'todo_write'
/** Default completed assistant messages required between Todo writes or reminders. */
export const DEFAULT_REMINDER_INTERVAL_STEPS = 64
/** Default maximum character length for one complete model-visible reminder. */
export const DEFAULT_MAX_REMINDER_CHARS = 16 * 1024

const REMINDER_SOURCE_NAME = 'todo-reminder'

const REMINDER_GUIDANCE =
  'A system reminder, not a user message: an open task list has remained unchanged while the '
  + 'work continued. Reconcile it with actual '
  + 'progress before proceeding when the list is still useful. Invoke `'
  + TODO_WRITE_TOOL_NAME
  + '` with `todos` set '
  + 'to the entire replacement array: move finished work to `completed` as soon as it finishes, '
  + 'mark work currently underway `in_progress`, mark work that cannot proceed now `blocked`, '
  + 'and leave later work `pending`. Rebuild the array '
  + 'when its items no longer match the task. If tracking adds no value, clear the recorded list '
  + 'with `todos: []`. Keep this maintenance note out of the response to the user.'

const REMINDER_PREFIX = [
  '<system-reminder>',
  REMINDER_GUIDANCE,
  '',
  'Current todo list:',
].join('\n')
const REMINDER_SUFFIX = '</system-reminder>'
const TRUNCATION_NOTICE =
  '[todo items outside this excerpt omitted; rebuild or clear the list instead of guessing their contents]'

/** Minimum character cap required to retain fixed guidance and truncation marker. */
export const MIN_REMINDER_CHARS = [
  REMINDER_PREFIX,
  TRUNCATION_NOTICE,
  REMINDER_SUFFIX,
].join('\n').length

/** Runtime zod schema for one {@link TodoItem} projection entry. */
export const todoItemSchema = zod.object({
  content: zod.string(),
  status: zod.union([
    zod.literal('pending'),
    zod.literal('in_progress'),
    zod.literal('completed'),
    zod.literal('blocked'),
  ]),
})

/** Whether one item still asks for work: it is neither finished nor declared blocked. */
function isOpen(todo: TodoItem): boolean {
  return todo.status === 'pending' || todo.status === 'in_progress'
}

/**
 * Whether a list still holds open work. Every automatic message about the list — the turn
 * continuation and the stale-list reminder — fires only while it does.
 * @param todos - the latest whole-list snapshot.
 * @returns `true` when at least one item is `pending` or `in_progress`.
 */
export function hasOpenWork(todos: readonly TodoItem[]): boolean {
  return todos.some(isOpen)
}

/**
 * Durable source of one delivered reminder: a `snapshot`-form context whose single
 * named section mirrors the model-visible text.
 */
export interface TodoReminderSource {
  readonly kind: 'todo-reminder'
  readonly form: 'snapshot'
  readonly sections: readonly ContextSnapshotSection[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'todo-reminder': TodoReminderSource
  }
}

/** One session's reminder schedule: the latest writer-authored unfinished list and the assistant messages counted since the last anchor. */
interface TodoReminderState {
  /** The latest `todo/write` list while it holds unfinished work; `null` once none does. */
  unfinishedTodos: TodoItem[] | null
  /** `assistant/message` events since the last unfinished `todo/write` or delivered reminder. */
  assistantMessagesSinceAnchor: number
}

/** Shape a live or persisted schedule must have to drive a reminder; a non-empty list always holds the unfinished work. */
const todoReminderStateSchema = zod.object({
  unfinishedTodos: zod.array(todoItemSchema).min(1).nullable(),
  assistantMessagesSinceAnchor: zod.number().int().nonnegative(),
})

/** Resolved reminder configuration consumed when reminders are enabled. */
interface ResolvedReminderConfig {
  intervalSteps: number
  maxReminderChars: number
}

function renderReminder(todos: readonly TodoItem[], maxChars: number): string {
  const lines = todos.map(
    (todo, index) => `${index + 1}. [${todo.status}] ${JSON.stringify(todo.content)}`,
  )
  const complete = [REMINDER_PREFIX, ...lines, REMINDER_SUFFIX].join('\n')
  if (complete.length <= maxChars) return complete

  const firstUnfinished = todos.findIndex(isOpen)
  const before = lines.slice(0, firstUnfinished)
  const [anchor, ...after] = lines.slice(firstUnfinished) as [string, ...string[]]
  const kept: string[] = []
  let chars = MIN_REMINDER_CHARS
  const take = (line: string, prepend = false): boolean => {
    const lineChars = `\n${line}`.length
    if (chars + lineChars > maxChars) return false
    if (prepend) kept.unshift(line)
    else kept.push(line)
    chars += lineChars
    return true
  }
  if (take(anchor)) {
    const adjacent = before.at(-1)
    if (adjacent !== undefined) {
      if (take(adjacent, true)) before.pop()
      else before.length = 0
    }
    for (const line of after) {
      if (!take(line)) break
    }
    for (const line of before.reverse()) {
      if (!take(line, true)) break
    }
  }
  return [REMINDER_PREFIX, ...kept, TRUNCATION_NOTICE, REMINDER_SUFFIX].join('\n')
}

/**
 * Register the host-only `todoReminder` projection unit and the pre-step reminder listener.
 * Both ride `ctx`: the unit folds every committed session event through the registry and
 * never reaches a client, and the listener reads the folded schedule back through the
 * unit's read face, so an unreadable (persisted) schedule disarms reminders until the next
 * `todo/write` replaces it.
 * @param ctx - context injecting `sessionProjections` and `tools`.
 * @param config - resolved interval and character-limit settings.
 */
export function installTodoReminder(ctx: Context, config: ResolvedReminderConfig): void {
  const { intervalSteps: interval, maxReminderChars } = config

  const schedule = ctx.sessionProjections.registerHost<TodoReminderState>({
    key: 'todoReminder',
    init: () => ({
      unfinishedTodos: null,
      assistantMessagesSinceAnchor: 0,
    }),
    apply: (state, event) => {
      if (event.type === 'todo/write') {
        const todos = event.data.todos
        const unfinishedTodos = hasOpenWork(todos) ? todos : null
        return {
          unfinishedTodos,
          assistantMessagesSinceAnchor: 0,
        }
      }
      if (event.type === 'user/message' && event.data.source.kind === REMINDER_SOURCE_NAME) {
        return state.assistantMessagesSinceAnchor === 0
          ? state
          : { ...state, assistantMessagesSinceAnchor: 0 }
      }
      if (event.type === 'assistant/message' && state.unfinishedTodos !== null) {
        return {
          ...state,
          assistantMessagesSinceAnchor: state.assistantMessagesSinceAnchor + 1,
        }
      }
      return state
    },
    stateVersion: 1,
  })

  // The outermost listener appends this snapshot after downstream pre-step context.
  ctx.on('agent/pre-step', async (
    { agent, signal },
    next,
  ): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject'
      || signal.aborted
      || ctx.tools.get(TODO_WRITE_TOOL_NAME, agent) === undefined) return decision

    const folded = todoReminderStateSchema.safeParse(schedule.stateOf(agent.session))
    if (!folded.success) return decision
    const { unfinishedTodos, assistantMessagesSinceAnchor } = folded.data
    if (unfinishedTodos === null || assistantMessagesSinceAnchor < interval) return decision

    const text = renderReminder(unfinishedTodos, maxReminderChars)
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text }],
          source: {
            kind: REMINDER_SOURCE_NAME,
            form: 'snapshot',
            sections: [{ name: REMINDER_SOURCE_NAME, text }],
          },
        }),
      ],
    }
  }, { prepend: true })
}
