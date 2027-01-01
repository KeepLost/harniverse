/**
 * Model-facing hook tools: `hook_add`, `hook_remove`, and `hook_list`. A hook
 * is a shell command that runs automatically at a lifecycle point and can gate,
 * enrich, or observe the agent. Hooks live at one of three scopes: `session`
 * (this conversation only, held in the session log and inherited by subagents),
 * `workspace` (shared by every session in the repository, held in the project
 * hook file), and `global` (shared by every session for this user, held in the
 * home hook file). The executor folds the session layer first and re-reads the
 * files at every event, so every change takes effect from the next matching
 * event — mid-conversation, no reload — while the model-facing surface exposes
 * neither files nor dialect: names, plain events, and a simple JSON action
 * contract. Every change requires supervised mode: in an unsupervised session
 * the system refuses, because there hooks constrain the agent instead of
 * serving it. A file the tools rewrite keeps running only when it was already
 * approved or absent, so content that reached the file by another path still
 * waits for the user's `/hooks approve`.
 *
 * @module @deepseek-ai/dsh-tool-hooks
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { JsonValue, SessionEvent } from '@deepseek-ai/dsh-session'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import {
  approveHookFile,
  homeHookAdapterPath,
  isHookFileApproved,
  type PortableHookEvent,
  projectHookDirs,
  readHookApprovals,
  sessionHooks,
  type SessionHookSpec,
} from '@deepseek-ai/dsh-hook-protocol'
import { effectiveSupervisionMode } from '@deepseek-ai/dsh-supervision'
// Pulls in the declaration-merged supervision service the tool reads opportunistically.
import type {} from '@deepseek-ai/dsh-supervision'
import { bridgeCommand, installAdapter } from './adapter.ts'
import {
  addEntry,
  CC_EVENT,
  type HookEntry,
  HOOKS_FILENAME,
  listEntries,
  openStore,
  removeEntry,
  workspaceHooksDir,
  writeStore,
} from './store.ts'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'tool-hooks'

/** Services required to register the model-facing tools: the tool registry and the hook executor that runs what they install. */
export const inject = ['tools', 'hookExecutor']

import { DEFAULT_MAX_HOOKS, MAX_TIMEOUT_SECONDS, SCOPE_VALUES } from './limits.ts'

/** Where an installed hook lives; also the removal and listing selector. */
export type HookScope = 'session' | 'workspace' | 'global'

/** Deployment-owned bounds on how many hooks each scope's store may carry. */
export interface Config {
  /** Maximum total hook groups (managed plus foreign) kept in one scope's store. Defaults to 256. */
  maxHooks?: number
}

/** Schemastery config for Loader defaults and generated configuration docs. */
export const Config: z<Config> = z.object({
  maxHooks: z.number().step(1).min(1).default(DEFAULT_MAX_HOOKS),
})

interface ResolvedConfig {
  readonly maxHooks: number
}

function resolveConfig(config: Config): ResolvedConfig {
  const maxHooks = config.maxHooks ?? DEFAULT_MAX_HOOKS
  if (!Number.isInteger(maxHooks) || maxHooks < 1) {
    throw new TypeError('tool-hooks: maxHooks must be a positive integer')
  }
  return { maxHooks }
}

/** Events whose hook a `matcher` can select by tool name or session-start source; the other events ignore it. */
const TOOL_MATCHER_EVENTS: readonly PortableHookEvent[] = ['pre_tool', 'post_tool', 'session_start']

const JSON_OUTPUT = {
  schema: { type: 'json' as const },
  render: (_args: unknown, value: JsonValue) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
}

const EVENT_VALUES = Object.keys(CC_EVENT) as PortableHookEvent[]

const SCOPE_DESCRIPTION = 'Where the hook lives: "session" follows only this conversation and is inherited by its '
  + 'subagents; "workspace" is shared by every session in this repository; "global" is shared by every session for '
  + 'this user. Defaults to "session".'

const ADD_PARAMETERS = {
  name: {
    type: 'string',
    required: true,
    description: 'Stable identifier for this hook, unique within its scope. hook_list shows it; hook_remove uses it.',
  },
  event: {
    type: 'string',
    enum: EVENT_VALUES,
    required: true,
    description: 'When the command runs: pre_tool and post_tool surround each tool call; prompt_submit fires on every '
      + 'submitted user prompt; session_start runs once when the session opens; stop runs when the agent finishes a turn; '
      + 'subagent_start and subagent_stop run when a subagent opens or closes.',
  },
  scope: {
    type: 'string',
    enum: SCOPE_VALUES,
    description: SCOPE_DESCRIPTION,
  },
  matcher: {
    type: 'string',
    description: 'Which calls the hook applies to: the tool name (pre_tool/post_tool) or the session-start source '
      + '("startup" or "resume"). Omit to run on every call. A plain name such as bash, or bash|pwsh, matches that '
      + 'subject exactly; anything else is an unanchored regular expression, such as ^read or ^(bash|pwsh)$. '
      + 'Not valid for prompt_submit, stop, subagent_start, or subagent_stop.',
  },
  command: {
    type: 'string',
    required: true,
    description: 'Shell command, run in the session workspace with the event details as JSON on stdin: session_id, cwd, '
      + 'hook_event_name (the event name you passed, such as pre_tool), plus tool_name/tool_input/tool_use_id (tool '
      + 'events), prompt (prompt_submit), tool_response (post_tool), or source (session_start). To only observe and log, '
      + 'print nothing or plain text. To act, exit 0 and print one JSON object: {"action":"deny","reason":"why"} blocks '
      + 'the call or prompt; {"action":"ask","reason":"why"} asks the user to approve first (pre_tool only); '
      + '{"action":"allow"} permits it (pre_tool only); {"context":"text"} injects text into the conversation '
      + '(session_start, prompt_submit, post_tool). Exiting with code 2 also blocks, with stderr as the reason; any '
      + 'other non-zero exit is a non-blocking error.',
  },
  timeout_seconds: {
    type: 'number',
    description: `Kill the command after this many seconds (1 through ${MAX_TIMEOUT_SECONDS}). Defaults to ${MAX_TIMEOUT_SECONDS}.`,
  },
} as const

const REMOVE_PARAMETERS = {
  name: {
    type: 'string',
    required: true,
    description: 'The hook to remove, exactly as hook_list names it.',
  },
  scope: {
    type: 'string',
    enum: SCOPE_VALUES,
    description: 'Which scope to remove from; the name is resolved within that scope alone. Defaults to "session".',
  },
} as const

const LIST_PARAMETERS = {}

/** The model-facing view of one listed hook (no file paths, no dialect names). */
type HookView = {
  name: string
  event: PortableHookEvent
  matcher?: string
  command: string
  timeout_seconds?: number
  managed: boolean
}

function viewOf(entry: HookEntry): HookView {
  return {
    name: entry.name,
    event: entry.event,
    ...entry.matcher !== undefined ? { matcher: entry.matcher } : {},
    command: entry.command,
    ...entry.timeoutSeconds !== undefined ? { timeout_seconds: entry.timeoutSeconds } : {},
    managed: entry.managed,
  }
}

/** The model-facing view of one session-held hook. */
function viewOfSpec(spec: SessionHookSpec): HookView {
  return {
    name: spec.name,
    event: spec.event,
    ...spec.matcher !== undefined ? { matcher: spec.matcher } : {},
    command: spec.command,
    ...spec.timeoutSec !== undefined ? { timeout_seconds: spec.timeoutSec } : {},
    managed: true,
  }
}

/** The agent-backed session every scope operates on. */
function requireAgent(exec: ToolExecution): Agent {
  if (exec.agent === undefined) throw new Error('hook tools require an agent-backed session')
  return exec.agent
}

/** The session workspace the workspace scope operates on; agent-backed sessions always have one. */
function requireCwd(exec: ToolExecution): string {
  const cwd = requireAgent(exec).session.header.cwd
  if (cwd === undefined || cwd.length === 0) throw new Error('the session has no workspace directory, so workspace hooks cannot be managed')
  return cwd
}

/**
 * The session's durable supervision mode when no supervision service is
 * composed: its newest `supervision/mode` event alone, because the owned fold
 * is last-event-wins and nothing older can change its answer.
 * @param agent - the agent whose pinned mode is read.
 * @returns the one-event log the fold needs; empty before any pin.
 */
function supervisionLog(agent: Agent): readonly SessionEvent[] {
  const latest = agent.session.latestEvent(['supervision/mode'])
  return latest === undefined ? [] : [latest]
}

/** Whether the executing session may change hooks (supervised only, fail-closed). */
function sessionChangesAllowed(ctx: Context, agent: Agent): boolean {
  const service = ctx.get('supervision')
  const mode = service !== undefined
    ? service.modeOf(agent.session)
    : effectiveSupervisionMode(supervisionLog(agent)) ?? 'unsupervised'
  return mode === 'supervised'
}

/** Reject a hook change attempted outside supervised mode, naming the system rule rather than a user decision. */
function requireSupervised(ctx: Context, agent: Agent): void {
  if (!sessionChangesAllowed(ctx, agent)) {
    throw new Error('blocked by the system: hooks can be added or removed only in a supervised session, and this one '
      + 'is unsupervised. This is a system rule, not a user decision: while no user is present, hooks stay fixed so '
      + 'they can constrain the agent. If the change matters, report it to the user in your final message')
  }
}

/**
 * The directory of the workspace hook file the tools address: the nearest existing file from the
 * session directory up to the repository root, else the session directory's own.
 * @param cwd - the session workspace directory.
 * @returns the hooks directory the workspace scope reads and writes.
 */
function workspaceHooksDirOf(cwd: string): string {
  const existing = projectHookDirs(cwd)
    .map(dir => join(workspaceHooksDir(dir), HOOKS_FILENAME))
    .find(path => existsSync(path))
  return existing === undefined ? workspaceHooksDir(cwd) : dirname(existing)
}

/**
 * Whether a hook file may keep running after the tools rewrite it: it is approved, or nothing existed to approve.
 * @param path - absolute path of the hook file.
 * @returns whether the file is approved or absent.
 */
function fileTrusted(path: string): boolean {
  let bytes: Uint8Array
  try {
    bytes = readFileSync(path)
  } catch {
    // Absent: the tools create the file, so nothing reached it by another path.
    return true
  }
  return isHookFileApproved(readHookApprovals(dshHomePath()), path, bytes)
}

const UNAPPROVED_NOTE = 'this hook file had changed since the user approved it, so none of its hooks run until the user approves the file with /hooks approve'

/**
 * Report whether a file-scope change left its file running; an untrusted file waits for the user.
 * @param value - the tool's own result document.
 * @param approved - whether the file keeps running.
 * @returns the document with its approval state, and a note when it is unapproved.
 */
function withApproval<T extends object>(value: T, approved: boolean): T & { readonly approved: boolean; readonly note?: string } {
  return { ...value, approved, ...approved ? {} : { note: UNAPPROVED_NOTE } }
}

/** Approve a hook file the tools just rewrote, when it was trusted before the write. */
function keepApproved(trusted: boolean, path: string): boolean {
  if (trusted) approveHookFile(dshHomePath(), path, readFileSync(path))
  return trusted
}

/** Validate one add call against the scope's existing entries before anything is written. */
function validateAdd(input: {
  name: string
  event: PortableHookEvent
  matcher?: string
  timeoutSeconds?: number
}, names: readonly string[]): void {
  if (input.name.trim().length === 0) throw new Error('name must be a non-empty string')
  if (input.timeoutSeconds !== undefined
    && (!Number.isInteger(input.timeoutSeconds) || input.timeoutSeconds < 1 || input.timeoutSeconds > MAX_TIMEOUT_SECONDS)) {
    throw new Error(`timeout_seconds must be a whole number from 1 through ${MAX_TIMEOUT_SECONDS}`)
  }
  if (input.matcher !== undefined) {
    if (!TOOL_MATCHER_EVENTS.includes(input.event)) {
      throw new Error(`matcher applies only to ${TOOL_MATCHER_EVENTS.join(', ')} — ${input.event} is selected neither by tool name `
        + 'nor by session source')
    }
    try {
      void new RegExp(input.matcher)
    } catch {
      throw new Error(`matcher is not a valid regular expression: ${input.matcher}`)
    }
  }
  if (names.includes(input.name)) {
    throw new Error(`a hook named "${input.name}" already exists in this scope; remove it first with hook_remove`)
  }
}

/** Register the hook tools. */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveConfig(config)

  ctx.tools.register(defineTool({
    name: 'hook_add',
    sdk: {
      module: 'hooks', name: 'add',
      parameters: { name: 'Stable hook name unique within its scope.' },
      guide: 'Install a shell command for future matching events. Defaults to this session (including child agents); workspace and global scopes affect other sessions. Requires supervision.',
      overview: 'To react automatically to prompts, tool calls or stops, install a shell command at a lifecycle event and choose its scope.',
    },
    description: 'Install a hook: a shell command that runs automatically at a lifecycle point and can gate, enrich, or '
      + 'observe the agent — for example, ask the user before every bash call, or log each web fetch. Scope selects where '
      + 'it lives: session (this conversation, inherited by subagents), workspace (every session in this repository), or '
      + 'global (every session for this user); the default is session. Takes effect from the next matching event. Runs at '
      + 'pre_tool, post_tool, prompt_submit, and stop are recorded in the session log. Hooks can be changed only while the '
      + 'session is supervised: in an unsupervised session the system refuses, because there the hooks constrain the agent. '
      + 'List with hook_list, remove with hook_remove.',
    parameters: ADD_PARAMETERS,
    output: JSON_OUTPUT,
    execute: (args, exec) => Promise.resolve().then(() => {
      const scope: HookScope = args.scope ?? 'session'
      const entry = {
        name: args.name,
        event: args.event,
        ...args.matcher !== undefined ? { matcher: args.matcher } : {},
        command: args.command,
        ...args.timeout_seconds !== undefined ? { timeoutSeconds: args.timeout_seconds } : {},
      }
      if (scope === 'session') {
        const agent = requireAgent(exec)
        requireSupervised(ctx, agent)
        const specs = sessionHooks(agent.session)
        validateAdd(entry, specs.map(spec => spec.name))
        if (specs.length >= resolved.maxHooks) {
          throw new Error(`this session already carries ${specs.length} hooks (limit ${resolved.maxHooks}); remove some first`)
        }
        const spec: SessionHookSpec = {
          name: entry.name,
          event: entry.event,
          ...entry.matcher !== undefined ? { matcher: entry.matcher } : {},
          command: entry.command,
          ...entry.timeoutSeconds !== undefined ? { timeoutSec: entry.timeoutSeconds } : {},
        }
        installAdapter(homeHookAdapterPath())
        agent.session.append('hook/config', { hooks: [...specs, spec] })
        return {
          scope,
          added: viewOfSpec(spec),
          effect: 'runs from the next matching event; an in-flight invocation is unaffected',
        }
      }
      requireSupervised(ctx, requireAgent(exec))
      const store = openStore(scope === 'workspace' ? workspaceHooksDirOf(requireCwd(exec)) : dshHomePath('hooks'))
      const entries = listEntries(store)
      validateAdd(entry, entries.map(candidate => candidate.name))
      if (entries.length >= resolved.maxHooks) {
        throw new Error(`this ${scope} already carries ${entries.length} hooks (limit ${resolved.maxHooks}); remove some first`)
      }
      const adapterPath = homeHookAdapterPath()
      installAdapter(adapterPath)
      addEntry(store, entry, bridgeCommand(adapterPath, store.configPath, entry.name))
      const trusted = fileTrusted(store.configPath)
      writeStore(store)
      return withApproval({
        scope,
        added: viewOf({ ...entry, managed: true }),
        effect: 'runs from the next matching event; an in-flight invocation is unaffected',
      }, keepApproved(trusted, store.configPath))
    }),
  }))

  ctx.tools.register(defineTool({
    name: 'hook_remove',
    sdk: {
      module: 'hooks', name: 'remove', parameters: { name: 'Exact hook name within the selected scope.' },
      guide: 'Remove a hook for future events. Defaults to this session. Requires supervision.',
    },
    description: 'Remove one hook by the name hook_list shows, within one scope (default session). Takes effect from the '
      + 'next matching event; an already-running invocation is unaffected. Hooks can be removed only while the session is '
      + 'supervised.',
    parameters: REMOVE_PARAMETERS,
    output: JSON_OUTPUT,
    execute: (args, exec) => Promise.resolve().then(() => {
      const scope: HookScope = args.scope ?? 'session'
      if (scope === 'session') {
        const agent = requireAgent(exec)
        requireSupervised(ctx, agent)
        const specs = sessionHooks(agent.session)
        const removed = specs.find(spec => spec.name === args.name)
        if (removed === undefined) {
          throw new Error(`no session hook named "${args.name}"; call hook_list for every scope's current names`)
        }
        agent.session.append('hook/config', { hooks: specs.filter(spec => spec.name !== args.name) })
        return { scope, removed: viewOfSpec(removed) }
      }
      requireSupervised(ctx, requireAgent(exec))
      const store = openStore(scope === 'workspace' ? workspaceHooksDirOf(requireCwd(exec)) : dshHomePath('hooks'))
      const removed = removeEntry(store, args.name)
      if (removed === undefined) {
        throw new Error(`no ${scope} hook named "${args.name}"; call hook_list for every scope's current names`)
      }
      const trusted = fileTrusted(store.configPath)
      writeStore(store)
      return withApproval({ scope, removed: viewOf(removed) }, keepApproved(trusted, store.configPath))
    }),
  }))

  ctx.tools.register(defineTool({
    name: 'hook_list',
    sdk: { module: 'hooks', name: 'list' },
    description: "List every hook by scope — session (this conversation; 'changeable' reports whether the session is "
      + "supervised), workspace, and global. Names shaped like 'pre_tool#1' are hand-written file entries the tools did "
      + "not install. A workspace scope whose 'approved' is false does not run until the user approves it with /hooks approve.",
    parameters: LIST_PARAMETERS,
    output: JSON_OUTPUT,
    isConcurrencySafe: () => true,
    execute: (_args, exec) => Promise.resolve().then(() => {
      const agent = requireAgent(exec)
      const workspaceStore = openStore(workspaceHooksDirOf(requireCwd(exec)))
      const globalStore = openStore(dshHomePath('hooks'))
      return {
        session: {
          hooks: sessionHooks(agent.session).map(viewOfSpec),
          changeable: sessionChangesAllowed(ctx, agent),
        },
        workspace: { hooks: listEntries(workspaceStore).map(viewOf), approved: fileTrusted(workspaceStore.configPath) },
        global: { hooks: listEntries(globalStore).map(viewOf) },
      }
    }),
  }))
}
