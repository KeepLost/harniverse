/**
 * Model-facing whole-list replacement. Each call appends a `todo/write` snapshot to the calling
 * agent's session; replay is last-write-wins, and UIs render from session events. A non-agent
 * caller has no owning list and is rejected. Named exports preserve loader injection metadata.
 * @module @deepseek-ai/dsh-tool-todo
 */

import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { ZodType } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { TodoItem } from '@deepseek-ai/dsh-session'
// Type-only: resolves ctx.sessionProjections for the optional unit child.
import type {} from '@deepseek-ai/dsh-session-projection'
import {
  DEFAULT_MAX_REMINDER_CHARS,
  DEFAULT_REMINDER_INTERVAL_STEPS,
  hasOpenWork,
  installTodoReminder,
  MIN_REMINDER_CHARS,
  TODO_WRITE_TOOL_NAME,
  todoItemSchema,
} from './reminder.ts'
// The `todos` projection-key declaration lives in src/types.ts
// (its one home); this re-export projects the type face onto the package root AND
// keeps the module edge in the emitted index.d.ts, so aggregate programs consuming
// the declarations still receive the SessionProjectionMap merge. The reminder source
// is re-exported for the same reason: loading the package root must also load the
// `MessageSourceMap` merge that reminder.ts declares.
export type { TodoReminderSource } from './reminder.ts'
export type * from './types.ts'

export const name = 'tool-todo'
export const inject = ['tools']

/** The valid {@link TodoItem} statuses, as a runtime set for input narrowing. */
const STATUSES = ['pending', 'in_progress', 'completed', 'blocked'] as const

/** Default message queued for a list that still has open items; its source is system-injection. */
const DEFAULT_AUTO_CONTINUE_MESSAGE =
  'System reminder, not a user message: the todo list still has `pending` or `in_progress` items, '
  + 'so a continuation was injected automatically. Continue with them, or stop by updating the list '
  + 'first: mark an item `completed` once it is done and `blocked` when it cannot proceed now. The '
  + 'automatic continuation ends once no item is pending or in_progress.'

/** Process-local continuation authority for one exact Agent lifecycle. */
interface ContinuationState {
  consecutive: number
  initialized: boolean
  todos: TodoItem[] | undefined
  warned: boolean
}

/** Advisory stale-list reminder configuration. */
export interface ReminderConfig {
  /** Whether to inject stale-list update reminders on accepted steps; defaults to false. */
  enabled?: boolean
  /** Completed model steps (`assistant/message` events) between reminders; defaults to 64. */
  intervalSteps?: number
  /** Maximum characters in one complete model-visible reminder; defaults to 16384. */
  maxReminderChars?: number
}

/** Model-facing todo tool configuration. */
export interface Config {
  /**
   * Required deployment choice for whether several todos may be `in_progress` at once. True suits
   * agents that run work concurrently — subagents, background commands, workflow fan-out — and the
   * description then instructs the model to mark every actively worked task. False restores the
   * single-active discipline: the description asks for exactly one, and a call marking more is
   * rejected.
   */
  allowParallelInProgress: boolean
  /**
   * Whether to queue a system-injected continuation when a turn stops with a `pending` or
   * `in_progress` todo. A list whose every item is `completed` or `blocked` ends the continuation.
   */
  autoContinueIncomplete?: boolean
  /** The message body queued while the list has open items; its source is system-injection. */
  autoContinueMessage?: string
  /** Maximum consecutive automatic continuation turns before the plugin stops. */
  maxAutoContinueTurns?: number
  /** Optional stale-list update reminder policy; disabled by default until opted in. */
  reminder?: ReminderConfig
}

/** Schemastery configuration for the todo tool consumer. */
export const Config: z<Config> = z.object({
  allowParallelInProgress: z.boolean().required(),
  autoContinueIncomplete: z.boolean().default(false),
  autoContinueMessage: z.string().min(1).default(DEFAULT_AUTO_CONTINUE_MESSAGE),
  maxAutoContinueTurns: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(8),
  reminder: z.object({
    enabled: z.boolean().default(false),
    intervalSteps: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_REMINDER_INTERVAL_STEPS),
    maxReminderChars: z.number()
      .step(1)
      .min(MIN_REMINDER_CHARS)
      .max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_MAX_REMINDER_CHARS),
  }).default({}),
})

const DESCRIPTION_HEAD =
  'Record and update a structured task list for the current work. Send the ENTIRE '
  + 'list every call — it REPLACES the previous list (there are no partial updates, '
  + 'no per-item edits). Use it to plan multi-step work and show progress: add one '
  + 'todo per concrete step before you start. '

const DESCRIPTION_PARALLEL =
  'Mark every todo being actively worked '
  + 'on `in_progress` — several at once when work genuinely runs in parallel (e.g. '
  + 'concurrent subagents or background commands), one for sequential work; while '
  + 'work remains, at least one task should be `in_progress`. '

const DESCRIPTION_SINGLE =
  'Keep AT MOST ONE todo `in_progress` at a '
  + 'time; while work remains, exactly one active task should be `in_progress`. '

const DESCRIPTION_TAIL =
  'Mark a todo '
  + '`completed` the moment it is done (do not batch completions) and `blocked` when it '
  + 'cannot proceed now. Skip the list for trivial single-step tasks. Statuses: `pending` '
  + '(not started), `in_progress` (being worked on now), `completed` (finished), `blocked` '
  + '(cannot proceed now).'

/**
 * The model-facing description for one activation. The active-status clause and the
 * automatic-continuation sentence are the parts that vary: the first follows the parallel
 * policy, the second is stated only where the continuation is enabled.
 * @param allowParallel - whether several todos may be `in_progress` at once.
 * @param autoContinue - the enabled continuation's consecutive-turn cap, or `undefined` while off.
 * @returns the composed tool description.
 */
function describe(allowParallel: boolean, autoContinue: number | undefined): string {
  const continuation = autoContinue === undefined ? '' : ' Automatic continuation is on in this session: '
    + 'stopping with any item still `pending` or `in_progress` makes the system inject a '
    + `continuation message (at most ${autoContinue} in a row); it ends once every item is `
    + '`completed` or `blocked`.'
  return DESCRIPTION_HEAD
    + (allowParallel ? DESCRIPTION_PARALLEL : DESCRIPTION_SINGLE)
    + DESCRIPTION_TAIL
    + continuation
}

/**
 * Validate the value constraints the ParameterSchemaSpec can't express and build the canonical {@link
 * TodoItem}[]: trimmed non-empty unique content, and at most one `in_progress` item unless the
 * deployment allows parallel work. The registry has already enforced the status enum and rejected
 * unknown item keys (`additionalProperties: false` — the logged snapshot must equal what the model
 * believes it wrote, so a nested/extended item shape fails loud at the schema boundary instead of
 * silently flattening); the cast below records that guarantee.
 * @param raw - the model-supplied list, already schema-checked.
 * @param allowParallel - whether several items may be `in_progress` at once.
 * @returns the canonical list.
 */
function toTodoList(raw: { content: string; status: string }[], allowParallel: boolean): TodoItem[] {
  const todos: TodoItem[] = []
  const seen = new Set<string>()
  let active = 0
  for (const item of raw) {
    const content = item.content.trim()
    if (content.length === 0) {
      throw new Error('invalid todo: `content` must be a non-empty string')
    }
    if (seen.has(content)) {
      throw new Error(`invalid todos: duplicate content ${JSON.stringify(content)}`)
    }
    seen.add(content)
    if (item.status === 'in_progress') active++
    todos.push({ content, status: item.status as TodoItem['status'] })
  }
  if (!allowParallel && active > 1) {
    throw new Error(`invalid todos: at most one task may be in_progress (got ${active})`)
  }
  return todos
}

/** Wire payload schema of the `todos` projection (whole list or pre-first-write null). */
const todosProjectionSchema: ZodType<TodoItem[] | null> = zod.union([
  zod.array(todoItemSchema),
  zod.null(),
])

/**
 * Register the `todo_write` tool on `ctx.tools` and, when the session-projection seam is composed,
 * the `todos` unit and the opt-in reminder schedule.
 * @param ctx - registrant context carrying the tool registry.
 * @param config - deployment's explicit todo policy.
 */
export function apply(ctx: Context, config: Config): void {
  const allowParallel = config.allowParallelInProgress
  const autoContinueIncomplete = config.autoContinueIncomplete ?? false
  const autoContinueMessage = config.autoContinueMessage ?? DEFAULT_AUTO_CONTINUE_MESSAGE
  const maxAutoContinueTurns = config.maxAutoContinueTurns ?? 8
  const continuationStates = new Map<Agent, ContinuationState>()

  function stateFor(agent: Agent): ContinuationState {
    const existing = continuationStates.get(agent)
    if (existing !== undefined) return existing
    const state: ContinuationState = { consecutive: 0, initialized: false, todos: undefined, warned: false }
    continuationStates.set(agent, state)
    return state
  }

  function updateTodos(agent: Agent, todos: TodoItem[] | undefined): void {
    const state = stateFor(agent)
    state.initialized = true
    if (isDeepStrictEqual(state.todos, todos)) return
    state.todos = todos
    state.consecutive = 0
    state.warned = false
  }

  function isContinuationMessage(message: { source: { kind: string; plugin?: string } }): boolean {
    return message.source.kind === 'plugin' && message.source.plugin === name
  }

  if (autoContinueIncomplete) {
    ctx.on('agent/session-start', ({ agent }) => {
      continuationStates.set(agent, { consecutive: 0, initialized: false, todos: undefined, warned: false })
    })
    ctx.on('agent/disposed', ({ agent }) => {
      continuationStates.delete(agent)
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.get('agents')?.get(session.id)
      if (agent === undefined || agent.session !== session) return
      if (event.type === 'todo/write') {
        updateTodos(agent, event.data.todos)
      } else if (event.type === 'user/message' && !isContinuationMessage(event.data)) {
        const state = stateFor(agent)
        state.consecutive = 0
        state.warned = false
      }
    })
    ctx.on('agent/turn-stopping', ({ agent }) => {
      // A session on a tool plan that disables todo_write cannot act on the
      // list, so an open list never restarts it; the list stays readable.
      if (ctx.tools.selection(agent) !== undefined && ctx.tools.get('todo_write', agent) === undefined) return
      const state = stateFor(agent)
      if (!state.initialized) {
        const latestTodo = agent.session.latestEvent(['todo/write'])
        updateTodos(agent, latestTodo?.type === 'todo/write' ? latestTodo.data.todos : undefined)
      }
      const { todos } = state
      if (todos === undefined || !hasOpenWork(todos)) return
      if (agent.inbox.nextTurn.length > 0) return

      if (state.consecutive >= maxAutoContinueTurns) {
        if (!state.warned) {
          state.warned = true
          ctx.logger.warn(`tool-todo: stopped automatic continuation after ${maxAutoContinueTurns} consecutive turns for agent "${agent.id}"`)
        }
        return
      }

      state.consecutive += 1
      try {
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: autoContinueMessage }],
          source: { kind: 'plugin', plugin: name, form: 'system-injection' },
        }))
      } catch (error: unknown) {
        state.consecutive -= 1
        ctx.logger.warn(`tool-todo: could not queue automatic continuation for agent "${agent.id}": ${String(error)}`)
      }
    })
  }

  // The unit child activates only when a projection registry is composed
  // (headless assemblies without the seam stay unaffected). Standing-plan fold:
  // latest whole todo/write list remains visible until a later write replaces it;
  // null before the first write; every other event returns the same state
  // reference. Keeping the list across turn boundaries lets users inspect an
  // unfinished plan after a stopped session.
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.sessionProjections.register<'todos', TodoItem[] | null>({
      key: 'todos',
      summary: false,
      schema: todosProjectionSchema,
      init: () => null,
      apply: (state, event) => {
        if (event.type === 'todo/write') return event.data.todos
        return state
      },
      view: state => state,
      stateVersion: 2,
    })
  })
  ctx.tools.register(defineTool({
    name: TODO_WRITE_TOOL_NAME,
    sdk: {
      module: 'todo', name: 'write',
      overview: 'For multi-step work, record a checklist and update item status as you go.',
      guide: 'Replaces the whole task list and returns `{ todos, counts }`. Send the complete list on every call. '
        + 'Use it for multi-step work: one item per step, `in_progress` while working on it, `completed` as soon as it is done.',
    },
    description: describe(allowParallel, autoContinueIncomplete ? maxAutoContinueTurns : undefined),
    parameters: {
      todos: {
        type: 'array',
        required: true,
        description: 'The COMPLETE task list, replacing any previous list.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            content: { type: 'string', required: true, description: 'What the task is — a short imperative line.' },
            status: {
              type: 'string',
              required: true,
              enum: [...STATUSES],
              description: 'pending (not started) | in_progress (now) | completed (done) | blocked (cannot proceed now).',
            },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          todos: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                content: { type: 'string', required: true },
                status: { type: 'string', required: true, enum: [...STATUSES] },
              },
            },
          },
          counts: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              pending: { type: 'integer', required: true },
              inProgress: { type: 'integer', required: true },
              completed: { type: 'integer', required: true },
              blocked: { type: 'integer', required: true },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Updated todo list: ${value.counts.pending} pending, ${value.counts.inProgress} in progress, ${value.counts.completed} completed, ${value.counts.blocked} blocked.`,
      }],
    },
    execute(args, exec) {
      const todos = toTodoList(args.todos, allowParallel)
      if (!exec.agent) {
        // The list is per-agent-session state; a non-agent caller (no owning
        // session) has nowhere to write it. Reject rather than silently no-op.
        throw new Error('todo_write requires an owning agent session')
      }
      exec.agent.session.append('todo/write', { todos })
      const count = (status: TodoItem['status']): number => todos.filter(t => t.status === status).length
      return Promise.resolve({
        todos: todos.map(todo => ({ content: todo.content, status: todo.status })),
        counts: {
          pending: count('pending'),
          inProgress: count('in_progress'),
          completed: count('completed'),
          blocked: count('blocked'),
        },
      })
    },
    presentCall: args => ({ card: 'generic', title: 'Update todo list', kind: 'other', rawInput: args.todos }),
  }))

  // The reminder schedule rides the same optional projection seam as the
  // `todos` unit: nothing is registered until a composition opts in AND mounts
  // the registry, so default and headless assemblies carry zero overhead.
  const reminder = config.reminder
  if (reminder?.enabled === true) {
    ctx.inject(['sessionProjections', 'tools'], (reminderCtx) => {
      installTodoReminder(reminderCtx, {
        intervalSteps: reminder.intervalSteps ?? DEFAULT_REMINDER_INTERVAL_STEPS,
        maxReminderChars: reminder.maxReminderChars ?? DEFAULT_MAX_REMINDER_CHARS,
      })
    })
  }
}
